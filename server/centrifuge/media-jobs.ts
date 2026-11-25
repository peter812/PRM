import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { mediaUrlsResponseSchema, type MediaUrlsResponse } from "@centrifuge/protocol";
import { centrifugeMediaJobs, photos, socialAccounts } from "@shared/schema";
import { db } from "../db";
import { uploadMedia, uploadProfileImage } from "../prm-s3";
import { getImageDimensions, perceptualHash, tierOf } from "../profile-image";
import { log } from "../vite";
import { onPulledImageLocal } from "./analysis/apply";
import { centrifugeEnabled } from "./config";
import { attachPulledHighlightCover, attachPulledPostMedia } from "./posts-apply";
import { cfRequest } from "./transport";

export type MediaTarget =
  | { kind: "account_image"; accountId: string; isCurrent: boolean }
  | { kind: "post_media"; postId: string; index: number }
  | { kind: "highlight_cover"; highlightId: string };

const LOOP_INTERVAL_MS = 10_000;
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 8;
const POST_DEFER_MS = 5 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function startMediaJobs(): void {
  if (!centrifugeEnabled() || timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void runMediaJobsOnce(CONCURRENCY)
      .catch((err) => {
        log(`[Centrifuge media] worker error: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        running = false;
      });
  }, LOOP_INTERVAL_MS);
  timer.unref?.();
}

export function resetMediaJobsForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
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
  if (contentType.includes("mp4")) return "mp4";
  return "jpg";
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

export async function runMediaJobsOnce(limit = 100): Promise<number> {
  if (!centrifugeEnabled()) return 0;

  const jobs = await db
    .select()
    .from(centrifugeMediaJobs)
    .where(and(eq(centrifugeMediaJobs.status, "pending"), sql`${centrifugeMediaJobs.nextAttemptAt} <= now()`))
    .orderBy(asc(centrifugeMediaJobs.id))
    .limit(limit);

  if (jobs.length === 0) return 0;

  // Check which sha256s already exist locally in `photos`.
  const existingBySha = new Map<
    string,
    { location: string; widthPx: number | null; heightPx: number | null; perceptualHash: string | null }
  >();
  const missingShas = new Set<string>();

  for (const job of jobs) {
    if (existingBySha.has(job.sha256)) continue;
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

  let urls: Record<string, string | null> = {};
  if (missingShas.size > 0) {
    const shaList = [...missingShas];
    for (let i = 0; i < shaList.length; i += 100) {
      const batch = shaList.slice(i, i + 100);
      const res = await cfRequest<MediaUrlsResponse>("POST", "/v1/media/urls", {
        body: { sha256s: batch, endpoint: "public" },
        schema: mediaUrlsResponseSchema as unknown as z.ZodType<MediaUrlsResponse>,
      });
      urls = { ...urls, ...res.urls };
    }
  }

  let completed = 0;

  for (const job of jobs) {
    const target = job.target as MediaTarget;
    try {
      let cdnUrl: string;
      let widthPx: number | null = null;
      let heightPx: number | null = null;
      let pHash: string | null = null;

      const reused = existingBySha.get(job.sha256);
      if (reused) {
        cdnUrl = reused.location;
        widthPx = reused.widthPx;
        heightPx = reused.heightPx;
        pHash = reused.perceptualHash;
      } else {
        const downloadUrl = urls[job.sha256];
        if (!downloadUrl) {
          await markFailedOrRetry(job.id, job.attempts, "Media URL not available on Centrifuge");
          continue;
        }

        const resp = await fetch(downloadUrl, { signal: AbortSignal.timeout(30_000) });
        if (!resp.ok) {
          await markFailedOrRetry(job.id, job.attempts, `Download failed: HTTP ${resp.status}`);
          continue;
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        const actualSha = createHash("sha256").update(buf).digest("hex");
        if (actualSha !== job.sha256) {
          await db
            .update(centrifugeMediaJobs)
            .set({ status: "failed", attempts: job.attempts + 1, lastError: "sha256 mismatch" })
            .where(eq(centrifugeMediaJobs.id, job.id));
          continue;
        }

        const contentType = resp.headers.get("content-type") || "image/jpeg";
        const ext = extFromContentType(contentType);
        const dims = getImageDimensions(buf);
        widthPx = dims?.width ?? null;
        heightPx = dims?.height ?? null;
        try {
          pHash = await perceptualHash(buf);
        } catch {
          pHash = null;
        }

        cdnUrl =
          target.kind === "account_image"
            ? await uploadProfileImage(buf, `centrifuge_${job.sha256}.${ext}`, contentType)
            : await uploadMedia(buf, `centrifuge_${job.sha256}.${ext}`, contentType);

        existingBySha.set(job.sha256, { location: cdnUrl, widthPx, heightPx, perceptualHash: pHash });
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
      } else if (target.kind === "post_media") {
        const attached = await attachPulledPostMedia({
          postId: target.postId,
          index: target.index,
          sha256: job.sha256,
          s3Url: cdnUrl,
          photoId: photo.id,
        });
        if (!attached) {
          await db
            .update(centrifugeMediaJobs)
            .set({ nextAttemptAt: new Date(Date.now() + POST_DEFER_MS) })
            .where(eq(centrifugeMediaJobs.id, job.id));
          continue;
        }
      } else if (target.kind === "highlight_cover") {
        const attached = await attachPulledHighlightCover({
          highlightId: target.highlightId,
          sha256: job.sha256,
          s3Url: cdnUrl,
          photoId: photo.id,
        });
        if (!attached) {
          await db
            .update(centrifugeMediaJobs)
            .set({ nextAttemptAt: new Date(Date.now() + POST_DEFER_MS) })
            .where(eq(centrifugeMediaJobs.id, job.id));
          continue;
        }
      }

      await onPulledImageLocal(photo.id);
      await db
        .update(centrifugeMediaJobs)
        .set({ status: "done", lastError: null })
        .where(eq(centrifugeMediaJobs.id, job.id));
      completed += 1;
    } catch (err) {
      await markFailedOrRetry(
        job.id,
        job.attempts,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return completed;
}
