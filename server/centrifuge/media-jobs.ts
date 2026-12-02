import { createHash } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { CreateBucketCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
import {
  contentRefPrefix,
  mediaRefsResponseSchema,
  mediaUrlsResponseSchema,
  type MediaRefsResponse,
  type MediaUrlsResponse,
} from "@centrifuge/protocol";
import {
  centrifugeMediaJobs,
  instagramHighlights,
  photos,
  socialAccountHistory,
  socialAccountPosts,
  socialAccounts,
} from "@shared/schema";
import { db } from "../db";
import {
  getPrmS3Client,
  getPrmS3Config,
  getPrmS3ObjectBuffer,
  prmS3RefsInfo,
  redeemContentRef,
  RefError,
  refsEnabledFor,
  uploadMedia,
  uploadPostImage,
  uploadProfileImage,
  type PrmS3Config,
} from "../prm-s3";
import { hasValidMagicBytes } from "../upload-names";
import { bucketForKey, defaultBucket } from "../prm-s3-buckets";
import { getImageDimensions, perceptualHash, tierOf } from "../profile-image";
import { log } from "../vite";
import { onPulledImageLocal } from "./analysis/apply";
import { centrifugeEnabled } from "./config";
import { attachPulledHighlightCover, attachPulledPostMedia } from "./posts-apply";
import { CentrifugeHttpError, cfRequest, guardedFetch } from "./transport";

export type MediaTarget =
  /** historyId: a backfilled history row whose previousImageUrl waits on this copy. */
  | { kind: "account_image"; accountId: string; isCurrent: boolean; historyId?: string }
  | { kind: "post_media"; postId: string; index: number }
  | { kind: "highlight_cover"; highlightId: string };

type MediaJobRow = typeof centrifugeMediaJobs.$inferSelect;
type MediaRefsEntry = NonNullable<MediaRefsResponse["refs"][string]>;
type AcquiredMedia = {
  location: string;
  widthPx: number | null;
  heightPx: number | null;
  perceptualHash: string | null;
};

const LOOP_INTERVAL_MS = 10_000;
/** Jobs taken per run. */
const BATCH_SIZE = 100;
/** Jobs copied at once within a run (jobs sharing a sha run one after another). */
const CONCURRENCY = 6;
/** A tick keeps taking full batches back to back for at most this long, so a backlog drains fast. */
const DRAIN_BUDGET_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 8;
const POST_DEFER_MS = 5 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let runningPromise: Promise<void> | null = null;
let generation = 0;
/** How many jobs the last runMediaJobsOnce picked up; a full batch means more are waiting. */
let lastBatchSize = 0;

async function drainMediaJobs(gen: number): Promise<void> {
  const until = Date.now() + DRAIN_BUDGET_MS;
  do {
    await runMediaJobsOnce(BATCH_SIZE);
  } while (lastBatchSize >= BATCH_SIZE && timer && gen === generation && Date.now() < until);
}

export function startMediaJobs(): void {
  if (!centrifugeEnabled() || timer) return;
  const gen = generation;
  timer = setInterval(() => {
    if (running || gen !== generation) return;
    running = true;
    runningPromise = drainMediaJobs(gen)
      .catch((err) => {
        log(`[Centrifuge media] worker error: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (gen === generation) {
          running = false;
          runningPromise = null;
        }
      });
  }, LOOP_INTERVAL_MS);
  timer.unref?.();
}

/** Stops the copy loop (settings page save, remove, or turn off). */
export function stopMediaJobs(): Promise<void> {
  generation += 1;
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  const inFlight = runningPromise;
  runningPromise = null;
  return inFlight ? inFlight.then(() => undefined, () => undefined) : Promise.resolve();
}

export function resetMediaJobsForTests(): void {
  void stopMediaJobs();
  refsUnsupportedUntil = 0;
  ensuredBuckets.clear();
}

export async function queueMediaCopy(p: { sha256: string; target: MediaTarget }): Promise<void> {
  await db
    .insert(centrifugeMediaJobs)
    .values({
      sha256: p.sha256,
      target: p.target,
      status: "pending",
    })
    .onConflictDoNothing({
      target: [centrifugeMediaJobs.sha256, centrifugeMediaJobs.target],
    });
}

function extFromContentType(contentType: string): string {
  if (contentType.includes("png")) return "png";
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("gif")) return "gif";
  if (contentType.includes("mp4")) return "mp4";
  return "jpg";
}

/**
 * The type to store a downloaded file under: the response header without parameters, or, when that
 * is missing or generic (application/octet-stream, binary/octet-stream), what the bytes say.
 */
function downloadedContentType(header: string | null, buf: Buffer): string {
  const base = (header ?? "").split(";")[0].trim().toLowerCase();
  if (base.startsWith("image/") || base.startsWith("video/") || base.startsWith("audio/")) {
    return base === "image/jpg" ? "image/jpeg" : base;
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf.subarray(1, 4).toString("ascii") === "PNG") return "image/png";
  if (buf.length >= 6 && buf.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (hasValidMagicBytes("image", buf)) return buf[0] === 0xff ? "image/jpeg" : "image/heic";
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video/webm";
  if (hasValidMagicBytes("media", buf) && buf.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  return "image/jpeg";
}

function keyPrefixForTarget(target: MediaTarget): "profiles/" | "media/" {
  return target.kind === "account_image" ? "profiles/" : "media/";
}

function mediaKeyForTarget(target: MediaTarget, sha256: string, contentType: string): string {
  const ext = extFromContentType(contentType);
  return `${keyPrefixForTarget(target)}centrifuge_${sha256}.${ext}`;
}

function prmLocationForTarget(target: MediaTarget): string {
  switch (target.kind) {
    case "account_image":
      return `profile_image:${target.accountId}`;
    case "post_media":
      return `post:${target.postId}`;
    case "highlight_cover":
      return `highlight:${target.highlightId}`;
  }
}

async function markFailedOrRetry(jobId: number, currentAttempts: number, message: string): Promise<void> {
  log(`[Centrifuge media] job ${jobId} failed (attempt ${currentAttempts + 1}): ${message}`);
  const attempts = currentAttempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await db
      .update(centrifugeMediaJobs)
      .set({ status: "failed", attempts, lastError: message })
      .where(eq(centrifugeMediaJobs.id, jobId));
  } else {
    const backoffMinutes = Math.pow(2, attempts);
    const nextAttemptAt = new Date(Date.now() + backoffMinutes * 60_000);
    await db
      .update(centrifugeMediaJobs)
      .set({ attempts, nextAttemptAt, lastError: message })
      .where(eq(centrifugeMediaJobs.id, jobId));
  }
}

const REFS_BATCH = 100;
const REDEEM_CONCURRENCY = 8;
/** A ref with less life than this is not worth a redeem; the byte path takes it. */
const REF_MIN_LIFE_MS = 10_000;
/** How long to stop asking an older Centrifuge (no /v1/media/refs) for refs. */
const REFS_UNSUPPORTED_BACKOFF_MS = 10 * 60 * 1000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PHASH_RE = /^[0-9a-f]{16}$/;
const MAX_DIMENSION_PX = 100_000;
/** Content types a ref may be redeemed as. Anything else (e.g. text/html) takes the byte path. */
const REDEEMABLE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4"]);

let refsUnsupportedUntil = 0;
const ensuredBuckets = new Set<string>();

/** Width/height from Centrifuge, kept only when they are a plausible pixel count. */
function sanitizeDimension(n: number | null | undefined): number | null {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= MAX_DIMENSION_PX ? n : null;
}

/** pHash from Centrifuge, kept only in PRM's own format (16 hex chars, see perceptualHash). */
function sanitizePhash(p: string | null | undefined): string | null {
  if (typeof p !== "string") return null;
  const lower = p.trim().toLowerCase();
  return PHASH_RE.test(lower) ? lower : null;
}

function normalizeMime(mime: string): string | null {
  const base = mime.split(";")[0].trim().toLowerCase();
  return REDEEMABLE_MIMES.has(base) ? base : null;
}

/**
 * pHash of an object PRM just linked into its own bucket. Reads PRM's copy, not Centrifuge's.
 * Null when the read or the hash fails; the row is kept and a later pass can fill it in.
 */
async function phashOfStoredCopy(location: string, refLabel: string): Promise<string | null> {
  try {
    const { buffer } = await getPrmS3ObjectBuffer(location);
    return await perceptualHash(buffer);
  } catch (err) {
    log(
      `[Centrifuge media] pHash of redeemed ${refLabel} failed, stored without one: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * A redeem is a PUT like any other, so the bucket must exist first. Mirrors
 * prm-s3's bucketForWrite: only the unprefixed default bucket is PRM's to
 * make; the rest are set up on PRM-S3. Checked once per bucket per process.
 */
async function ensureRedeemBucket(cfg: PrmS3Config, bucket: string): Promise<void> {
  if (ensuredBuckets.has(bucket)) return;
  if (cfg.bucketPrefix || bucket !== defaultBucket(cfg)) {
    ensuredBuckets.add(bucket);
    return;
  }
  try {
    const { client } = await getPrmS3Client();
    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
    } catch {
      await client.send(new CreateBucketCommand({ Bucket: bucket })).catch(() => {
        // Made concurrently, or not ours to make: the redeem will say.
      });
    }
    ensuredBuckets.add(bucket);
  } catch {
    // No client: the redeem fails and the byte path takes over.
  }
}

/** Asks Centrifuge for refs to one batch of sha256s, all destined for `bucket`. Null when the call fails. */
async function fetchMediaRefs(shas: string[], bucket: string): Promise<MediaRefsResponse["refs"] | null> {
  try {
    const res = await cfRequest<MediaRefsResponse>("POST", "/v1/media/refs", {
      body: { sha256s: shas, aud: bucket },
      schema: mediaRefsResponseSchema as unknown as z.ZodType<MediaRefsResponse>,
    });
    return res.refs;
  } catch (err) {
    if (err instanceof CentrifugeHttpError && (err.status === 404 || err.status === 405)) {
      refsUnsupportedUntil = Date.now() + REFS_UNSUPPORTED_BACKOFF_MS;
    }
    log(
      `[Centrifuge media] /v1/media/refs failed for bucket ${bucket}, falling back to /v1/media/urls: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/**
 * Links what it can of `missingShas` into PRM-S3 by content ref, adding each
 * linked sha to `existingBySha`. Whatever it can't link (null entry, refs off,
 * failed call or redeem) is left out, so the byte path picks up exactly those.
 * Each sha is linked once, into the key of the first job that wants it: the
 * byte path also stores each sha once and reuses it for later jobs.
 */
async function tryRedeemMissingRefs(
  jobs: MediaJobRow[],
  missingShas: Set<string>,
  existingBySha: Map<string, AcquiredMedia>,
  cfg: PrmS3Config,
): Promise<{ linkedCount: number; bytesSaved: number }> {
  let linkedCount = 0;
  let bytesSaved = 0;
  if (Date.now() < refsUnsupportedUntil) return { linkedCount, bytesSaved };

  const info = await prmS3RefsInfo();
  if (!info) return { linkedCount, bytesSaved };

  const targetBySha = new Map<string, MediaTarget>();
  for (const job of jobs) {
    if (!missingShas.has(job.sha256) || targetBySha.has(job.sha256)) continue;
    if (!SHA256_HEX_RE.test(job.sha256)) continue;
    targetBySha.set(job.sha256, job.target as MediaTarget);
  }

  // The bucket depends only on the key's folder, so the mime used here doesn't matter.
  const shasByBucket = new Map<string, string[]>();
  for (const [sha, target] of Array.from(targetBySha.entries())) {
    const bucket = bucketForKey(cfg, mediaKeyForTarget(target, sha, "image/jpeg"));
    if (!refsEnabledFor(info, bucket)) continue;
    const list = shasByBucket.get(bucket) ?? [];
    list.push(sha);
    shasByBucket.set(bucket, list);
  }

  const redeemOne = async (sha: string, bucket: string, entry: MediaRefsEntry): Promise<void> => {
    const refLabel = `${contentRefPrefix(entry.ref)}...`;
    const mime = normalizeMime(entry.mime);
    if (!mime) {
      log(`[Centrifuge media] ref ${refLabel} has unsupported type, falling back to download`);
      return;
    }
    const expiresAt = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt - Date.now() < REF_MIN_LIFE_MS) {
      log(`[Centrifuge media] ref ${refLabel} expired before use, falling back to download`);
      return;
    }
    // Centrifuge only knows a pHash when the uploader sent one. Without it the ref is still
    // redeemed, and the pHash is computed from PRM's own new copy below (plan §6).
    const centrifugePhash = sanitizePhash(entry.phash);
    const target = targetBySha.get(sha)!;
    if (target.kind === "account_image" && !mime.startsWith("image/")) {
      log(`[Centrifuge media] ref ${refLabel} is not an image, falling back to download`);
      return;
    }
    const key = mediaKeyForTarget(target, sha, mime);
    if (bucketForKey(cfg, key) !== bucket) return;
    try {
      const location = await redeemContentRef({ ref: entry.ref, key, sha256: sha, contentType: mime });
      const phash = centrifugePhash ?? (mime.startsWith("image/") ? await phashOfStoredCopy(location, refLabel) : null);
      existingBySha.set(sha, {
        location,
        widthPx: sanitizeDimension(entry.width),
        heightPx: sanitizeDimension(entry.height),
        perceptualHash: phash,
      });
      linkedCount += 1;
      bytesSaved += entry.size;
    } catch (err) {
      const code = err instanceof RefError ? err.code : err instanceof Error ? err.message : String(err);
      log(`[Centrifuge media] redeem of ${refLabel} failed (${code}), falling back to download`);
    }
  };

  for (const [bucket, shas] of Array.from(shasByBucket.entries())) {
    for (let i = 0; i < shas.length; i += REFS_BATCH) {
      const batch = shas.slice(i, i + REFS_BATCH);
      const refs = await fetchMediaRefs(batch, bucket);
      if (!refs) {
        if (Date.now() < refsUnsupportedUntil) return { linkedCount, bytesSaved };
        continue;
      }
      // Redeem right after each batch's call, so refs are fresh when used.
      const usable = batch.flatMap((sha) => {
        const entry = refs[sha];
        return entry ? [{ sha, entry }] : [];
      });
      if (usable.length > 0) await ensureRedeemBucket(cfg, bucket);
      await mapLimit(usable, REDEEM_CONCURRENCY, ({ sha, entry }) => redeemOne(sha, bucket, entry));
    }
  }

  return { linkedCount, bytesSaved };
}

async function fetchDownloadUrls(shaList: string[]): Promise<Record<string, string | null>> {
  let urls: Record<string, string | null> = {};
  for (let i = 0; i < shaList.length; i += 100) {
    const batch = shaList.slice(i, i + 100);
    const res = await cfRequest<MediaUrlsResponse>("POST", "/v1/media/urls", {
      body: { sha256s: batch, endpoint: "public" },
      schema: mediaUrlsResponseSchema as unknown as z.ZodType<MediaUrlsResponse>,
    });
    urls = { ...urls, ...res.urls };
  }
  return urls;
}

/** Largest media file the copy loop downloads (matches the upload cap; covers post videos). */
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

/** Reads a response body, aborting once it passes `maxBytes` (declared or streamed). */
async function readCappedBody(resp: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await resp.body?.cancel().catch(() => undefined);
    throw new Error(`Download too large: ${declared} bytes exceeds cap of ${maxBytes}`);
  }
  if (!resp.body) return Buffer.alloc(0);
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Download too large: exceeded cap of ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function acquireMediaForJob(
  job: MediaJobRow,
  target: MediaTarget,
  existingBySha: Map<string, AcquiredMedia>,
  urls: Record<string, string | null>,
): Promise<{ media: AcquiredMedia; downloaded: boolean } | null> {
  const reused = existingBySha.get(job.sha256);
  if (reused) {
    return { media: reused, downloaded: false };
  }

  const downloadUrl = urls[job.sha256];
  if (!downloadUrl) {
    await markFailedOrRetry(job.id, job.attempts, "Media URL not available on Centrifuge");
    return null;
  }

  const resp = await guardedFetch(downloadUrl, { signal: AbortSignal.timeout(30_000) }, (err) => err as Error);
  if (!resp.ok) {
    await markFailedOrRetry(job.id, job.attempts, `Download failed: HTTP ${resp.status}`);
    return null;
  }
  let buf: Buffer;
  try {
    buf = await readCappedBody(resp, MAX_DOWNLOAD_BYTES);
  } catch (err) {
    await db
      .update(centrifugeMediaJobs)
      .set({ status: "failed", attempts: job.attempts + 1, lastError: err instanceof Error ? err.message : String(err) })
      .where(eq(centrifugeMediaJobs.id, job.id));
    return null;
  }
  const actualSha = createHash("sha256").update(buf).digest("hex");
  if (actualSha !== job.sha256) {
    await db
      .update(centrifugeMediaJobs)
      .set({ status: "failed", attempts: job.attempts + 1, lastError: "sha256 mismatch" })
      .where(eq(centrifugeMediaJobs.id, job.id));
    return null;
  }

  const contentType = downloadedContentType(resp.headers.get("content-type"), buf);
  const ext = extFromContentType(contentType);
  const dims = getImageDimensions(buf);
  const widthPx = dims?.width ?? null;
  const heightPx = dims?.height ?? null;
  let pHash: string | null = null;
  try {
    pHash = await perceptualHash(buf);
  } catch {
    pHash = null;
  }

  const cdnUrl =
    target.kind === "account_image"
      ? await uploadProfileImage(buf, `centrifuge_${job.sha256}.${ext}`, contentType)
      : contentType.startsWith("image/")
        ? // Post slides and highlight covers that are photos: uploadMedia only takes video/audio.
          await uploadPostImage(buf, `centrifuge_${job.sha256}.${ext}`, contentType)
        : await uploadMedia(buf, `centrifuge_${job.sha256}.${ext}`, contentType);

  const media: AcquiredMedia = { location: cdnUrl, widthPx, heightPx, perceptualHash: pHash };
  existingBySha.set(job.sha256, media);
  return { media, downloaded: true };
}

async function deferJob(jobId: number): Promise<void> {
  await db
    .update(centrifugeMediaJobs)
    .set({ nextAttemptAt: new Date(Date.now() + POST_DEFER_MS) })
    .where(eq(centrifugeMediaJobs.id, jobId));
}

async function persistAndAttachMedia(
  job: MediaJobRow,
  target: MediaTarget,
  media: AcquiredMedia,
): Promise<boolean> {
  const { location: cdnUrl, widthPx, heightPx, perceptualHash: pHash } = media;

  // The post or highlight may not have been pulled yet: wait for it rather than leave an orphan `photos` row.
  if (target.kind === "post_media" || target.kind === "highlight_cover") {
    const [exists] =
      target.kind === "post_media"
        ? await db.select({ id: socialAccountPosts.id }).from(socialAccountPosts).where(eq(socialAccountPosts.id, target.postId)).limit(1)
        : await db
            .select({ id: instagramHighlights.id })
            .from(instagramHighlights)
            .where(eq(instagramHighlights.id, target.highlightId))
            .limit(1);
    if (!exists) {
      await deferJob(job.id);
      return false;
    }
  }

  const [photo] = await db
    .insert(photos)
    .values({
      location: cdnUrl,
      prmLocation: prmLocationForTarget(target),
      isSubImage: false,
      fileHash: job.sha256,
      widthPx,
      heightPx,
      perceptualHash: pHash,
      ogMetadata: { source: "centrifuge", sha256: job.sha256 },
    })
    .returning({ id: photos.id });

  if (target.kind === "account_image") {
    if (target.isCurrent) {
      const tier = tierOf(widthPx ? { width: widthPx } : null);
      await db
        .update(socialAccounts)
        .set({
          imageUrl: cdnUrl,
          imageSha256: job.sha256,
          imageQuality: tier,
          isHqImage: tier === "hq",
        })
        .where(eq(socialAccounts.id, target.accountId));
    }
    if (target.historyId) {
      await db
        .update(socialAccountHistory)
        .set({ previousImageUrl: cdnUrl })
        .where(and(eq(socialAccountHistory.id, target.historyId), isNull(socialAccountHistory.previousImageUrl)));
    }
  } else if (target.kind === "post_media") {
    const attached = await attachPulledPostMedia({
      postId: target.postId,
      index: target.index,
      sha256: job.sha256,
      s3Url: cdnUrl,
      photoId: photo.id,
    });
    if (!attached) {
      await deferJob(job.id);
      return false;
    }
  } else if (target.kind === "highlight_cover") {
    const attached = await attachPulledHighlightCover({
      highlightId: target.highlightId,
      sha256: job.sha256,
      s3Url: cdnUrl,
      photoId: photo.id,
    });
    if (!attached) {
      await deferJob(job.id);
      return false;
    }
  }

  await onPulledImageLocal(photo.id);
  await db
    .update(centrifugeMediaJobs)
    .set({ status: "done", lastError: null })
    .where(eq(centrifugeMediaJobs.id, job.id));
  return true;
}

export async function runMediaJobsOnce(limit = 100): Promise<number> {
  if (!centrifugeEnabled()) return 0;

  const jobs = await db
    .select()
    .from(centrifugeMediaJobs)
    .where(and(eq(centrifugeMediaJobs.status, "pending"), sql`${centrifugeMediaJobs.nextAttemptAt} <= now()`))
    .orderBy(asc(centrifugeMediaJobs.id))
    .limit(limit);

  lastBatchSize = jobs.length;
  if (jobs.length === 0) return 0;

  // Check which sha256s already exist locally in `photos`.
  const existingBySha = new Map<string, AcquiredMedia>();
  const missingShas = new Set<string>();

  for (const job of jobs) {
    if (existingBySha.has(job.sha256) || missingShas.has(job.sha256)) continue;
    const [existing] = await db
      .select({
        location: photos.location,
        widthPx: photos.widthPx,
        heightPx: photos.heightPx,
        perceptualHash: photos.perceptualHash,
      })
      .from(photos)
      .where(eq(photos.fileHash, job.sha256))
      .limit(1);
    if (existing) {
      existingBySha.set(job.sha256, existing);
    } else {
      missingShas.add(job.sha256);
    }
  }

  let linkedCount = 0;
  let downloadedCount = 0;
  let bytesSaved = 0;
  let urls: Record<string, string | null> = {};

  if (missingShas.size > 0) {
    const cfg = await getPrmS3Config().catch(() => null);
    if (cfg && cfg.isConfigured) {
      try {
        const redeemed = await tryRedeemMissingRefs(jobs, missingShas, existingBySha, cfg);
        linkedCount = redeemed.linkedCount;
        bytesSaved = redeemed.bytesSaved;
      } catch (err) {
        // Refs are an optimisation: anything unexpected sends every sha down the byte path.
        log(`[Centrifuge media] content refs skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const stillMissingShas = Array.from(missingShas).filter((sha) => !existingBySha.has(sha));
    if (stillMissingShas.length > 0) {
      urls = await fetchDownloadUrls(stillMissingShas);
    }
  }

  let completed = 0;

  // Jobs for the same sha go one after another, so the first download is reused by the rest.
  const groups = new Map<string, MediaJobRow[]>();
  for (const job of jobs) {
    const group = groups.get(job.sha256);
    if (group) group.push(job);
    else groups.set(job.sha256, [job]);
  }

  await mapLimit(Array.from(groups.values()), CONCURRENCY, async (group) => {
    for (const job of group) {
      const target = job.target as MediaTarget;
      try {
        const acquired = await acquireMediaForJob(job, target, existingBySha, urls);
        if (!acquired) continue;
        if (acquired.downloaded) {
          downloadedCount += 1;
        }

        const persisted = await persistAndAttachMedia(job, target, acquired.media);
        if (persisted) {
          completed += 1;
        }
      } catch (err) {
        await markFailedOrRetry(
          job.id,
          job.attempts,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  });

  if (missingShas.size > 0 || linkedCount + downloadedCount > 0) {
    log(`[Centrifuge media] linked ${linkedCount}, downloaded ${downloadedCount}, bytes saved ${bytesSaved}`);
  }

  return completed;
}
