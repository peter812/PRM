// One-time sweep: tells Centrifuge the pHash of pictures this PRM already pushed. Older pushes sent none,
// so Centrifuge's media rows have a null phash and other instances can't hash-match them. An upload intent
// that carries a phash fills a null one in (Centrifuge's fillMissingPhash); no bytes are sent here.
//
// Only shas Centrifuge reports as stored and verified (/v1/media/urls non-null) get an intent: an intent for
// an unknown sha would create a new media row. Only post, profile and highlight photos are considered, the
// kinds PRM pushes, so private photos' hashes never leave PRM. Resumable: the cursor is the last photo id done.
// Paced well under Centrifuge's per-instance rate limit; a 429 is waited out, and a page is only marked done
// once nothing in it was turned away for rate.
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { and, asc, gt, isNotNull, or, like } from "drizzle-orm";
import type { z } from "zod";
import {
  mediaUrlsResponseSchema,
  uploadIntentResponseSchema,
  type MediaUrlsResponse,
  type UploadIntentRequest,
  type UploadIntentResponse,
} from "@centrifuge/protocol";
import { photos } from "@shared/schema";
import { db } from "../db";
import { getPrmS3Client, normalizePrmS3Key } from "../prm-s3";
import { bucketForKey } from "../prm-s3-buckets";
import { tierOf } from "../profile-image";
import { log } from "../vite";
import { getSendPolicy } from "./policies";
import { isRateLimited, pacer, withRateLimitRetry } from "./rate-wait";
import { getState, setState } from "./state";
import { cfRequest } from "./transport";

// v2: the first run advanced past pages whose intents were rate-limited, so it starts over. Intents are
// idempotent (Centrifuge only fills a null phash), so re-sending the ones that got through is harmless.
export const PHASH_BACKFILL_KEYS = {
  cursor: "phash_backfill_v2_cursor",
  doneAt: "phash_backfill_v2_done_at",
} as const;

const PAGE = 200;
const CONCURRENCY = 2;
/** Calls a second: 300 a minute, a quarter of Centrifuge's default per-instance budget. */
const PER_SECOND = 5;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PHASH_RE = /^[0-9a-f]{16}$/;
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

let running = false;
let stopRequested = false;

export interface PhashBackfillResult {
  scanned: number;
  sent: number;
  notInCentrifuge: number;
  skipped: number;
  failed: number;
  stopped: boolean;
}

/** Starts the sweep in the background unless it already finished or is running; `then` runs after it, even on error. */
export function startPhashBackfill(then?: () => void): void {
  if (running) return;
  stopRequested = false;
  void runPhashBackfill()
    .catch((err) => {
      log(`[Centrifuge phash] sweep error: ${err instanceof Error ? err.message : String(err)}`);
    })
    .then((r) => {
      if (then && !r?.stopped && !stopRequested) then();
    });
}

export function stopPhashBackfill(): void {
  stopRequested = true;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

/** Size and type of PRM's stored copy. Null when it is gone or not an image. */
async function headStored(location: string): Promise<{ size: number; mime: string } | null> {
  try {
    const { client, cfg } = await getPrmS3Client();
    const key = normalizePrmS3Key(location);
    const res = await client.send(new HeadObjectCommand({ Bucket: bucketForKey(cfg, key), Key: key }));
    const size = res.ContentLength ?? 0;
    const mime = (res.ContentType ?? "").split(";")[0].trim().toLowerCase();
    if (size <= 0 || size > MAX_UPLOAD_BYTES || !mime.startsWith("image/")) return null;
    return { size, mime: mime === "image/jpg" ? "image/jpeg" : mime };
  } catch {
    return null;
  }
}

/** Verified shas Centrifuge holds, out of `shas` (at most 500). Throws when the call fails. */
async function knownToCentrifuge(shas: string[], pace: () => Promise<void>): Promise<Set<string>> {
  const res = await withRateLimitRetry(async () => {
    await pace();
    return cfRequest<MediaUrlsResponse>("POST", "/v1/media/urls", {
      body: { sha256s: shas, endpoint: "internal" },
      schema: mediaUrlsResponseSchema as unknown as z.ZodType<MediaUrlsResponse>,
    });
  });
  return new Set(Object.entries(res.urls).filter(([, url]) => url !== null).map(([sha]) => sha));
}

export async function runPhashBackfill(): Promise<PhashBackfillResult> {
  const result: PhashBackfillResult = { scanned: 0, sent: 0, notInCentrifuge: 0, skipped: 0, failed: 0, stopped: false };
  if (running) return result;
  running = true;
  try {
    if (await getState(PHASH_BACKFILL_KEYS.doneAt)) return result;
    if ((await getSendPolicy()) === "none") return result;

    let cursor = (await getState(PHASH_BACKFILL_KEYS.cursor)) ?? "";
    log(`[Centrifuge phash] sweep starting${cursor ? " (resuming)" : ""}`);
    const sentShas = new Set<string>();
    const pace = pacer(PER_SECOND);

    for (;;) {
      if (stopRequested) {
        result.stopped = true;
        break;
      }
      const rows = await db
        .select({
          id: photos.id,
          location: photos.location,
          fileHash: photos.fileHash,
          perceptualHash: photos.perceptualHash,
          widthPx: photos.widthPx,
          heightPx: photos.heightPx,
        })
        .from(photos)
        .where(
          and(
            gt(photos.id, cursor),
            isNotNull(photos.fileHash),
            isNotNull(photos.perceptualHash),
            or(
              like(photos.prmLocation, "post:%"),
              like(photos.prmLocation, "profile_image:%"),
              like(photos.prmLocation, "highlight:%"),
            ),
          ),
        )
        .orderBy(asc(photos.id))
        .limit(PAGE);
      if (rows.length === 0) {
        await setState(PHASH_BACKFILL_KEYS.cursor, null);
        await setState(PHASH_BACKFILL_KEYS.doneAt, new Date().toISOString());
        break;
      }
      result.scanned += rows.length;

      // One intent per sha: the same picture is often stored under several posts.
      const bySha = new Map<string, (typeof rows)[number]>();
      for (const r of rows) {
        const sha = r.fileHash!.trim().toLowerCase();
        const phash = r.perceptualHash!.trim().toLowerCase();
        if (!SHA256_RE.test(sha) || !PHASH_RE.test(phash) || sentShas.has(sha) || bySha.has(sha)) {
          result.skipped++;
          continue;
        }
        bySha.set(sha, { ...r, fileHash: sha, perceptualHash: phash });
      }

      // A failed lookup throws: the cursor stays put and the next start retries this page.
      const known = bySha.size > 0 ? await knownToCentrifuge(Array.from(bySha.keys()), pace) : new Set<string>();
      result.notInCentrifuge += bySha.size - known.size;

      let rateLimited = false;
      await mapLimit(Array.from(known), CONCURRENCY, async (sha) => {
        if (rateLimited || stopRequested) return;
        const r = bySha.get(sha)!;
        const stored = await headStored(r.location);
        if (!stored) {
          result.skipped++;
          return;
        }
        const width = r.widthPx && r.widthPx > 0 ? r.widthPx : 0;
        const height = r.heightPx && r.heightPx > 0 ? r.heightPx : 0;
        const body: UploadIntentRequest = {
          sha256: sha,
          size: stored.size,
          mime: stored.mime,
          width,
          height,
          quality: tierOf(width ? { width } : null),
          phash: r.perceptualHash!,
        };
        try {
          await withRateLimitRetry(async () => {
            await pace();
            return cfRequest<UploadIntentResponse>("POST", "/v1/media/upload-intent", {
              body,
              schema: uploadIntentResponseSchema as unknown as z.ZodType<UploadIntentResponse>,
            });
          });
          // Whatever the status, the phash is filled in; an "upload" answer is left unused (no PUT follows).
          sentShas.add(sha);
          result.sent++;
        } catch (err) {
          if (isRateLimited(err)) {
            rateLimited = true;
            return;
          }
          result.failed++;
          log(`[Centrifuge phash] intent for ${sha.slice(0, 12)} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });

      // Still turned away after waiting, or asked to stop mid-page: keep the cursor so the next start redoes this page.
      if (rateLimited) throw new Error("still rate-limited after waiting; will resume on next start");
      if (stopRequested) {
        result.stopped = true;
        break;
      }

      cursor = rows[rows.length - 1].id;
      await setState(PHASH_BACKFILL_KEYS.cursor, cursor);
    }

    log(
      `[Centrifuge phash] sweep ${result.stopped ? "stopped" : "done"}: ${result.scanned} photos, ${result.sent} sent, ` +
        `${result.notInCentrifuge} not in Centrifuge, ${result.skipped} skipped, ${result.failed} failed`,
    );
    return result;
  } finally {
    running = false;
  }
}
