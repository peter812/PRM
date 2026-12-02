// Recurring sweep for post slides that didn't reach Centrifuge. A slide upload that fails when the post
// is captured (Centrifuge down, a network error) is left out, and nothing else retries it:
//  - a post already on Centrifuge has slots with no sha256 (a blank slide on other instances). Each
//    resend is a media-only commit for the missing slots, read from PRM's stored photo.
//  - an Instagram post whose create had no slides at all is held back (enqueuePostChanges), since
//    Centrifuge rejects it. It is sent whole here once its slides upload.
import { and, asc, gt, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { INSTAGRAM_TYPE_ID } from "@shared/constants";
import { socialAccountPosts, socialAccounts } from "@shared/schema";
import { db } from "../db";
import { log } from "../vite";
import { getSendPolicy } from "./policies";
import { enqueueFullPost, enqueueMissingSlides, prepareFullPostMedia, uploadMissingSlides } from "./post-commits";

const INTERVAL_MS = 15 * 60_000;
const PAGE = 100;
const CONCURRENCY = 8;
const SOURCE = "bootstrap";

let running = false;
let stopRequested = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let sweep: Promise<void> = Promise.resolve();

export interface SlideBackfillResult {
  posts: number;
  sent: number;
  created: number;
  failed: number;
  stopped: boolean;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Runs a sweep now and then every INTERVAL_MS until stopped. */
export function startSlideBackfill(): void {
  if (timer || running) return;
  stopRequested = false;
  const tick = () => {
    timer = null;
    sweep = runSlideBackfill().then(
      () => undefined,
      (err) => log(`[Centrifuge slides] sweep error: ${errMessage(err)}`),
    );
    void sweep.then(() => {
      if (!stopRequested) timer = setTimeout(tick, INTERVAL_MS);
    });
  };
  tick();
}

/** Resolves once the running sweep has returned; no further sweeps start. */
export function stopSlideBackfill(): Promise<void> {
  stopRequested = true;
  if (timer) clearTimeout(timer);
  timer = null;
  return sweep;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

/** Pages through post ids matching `where`, by id, until none are left or a stop is requested. */
async function forEachPost(
  where: SQL,
  result: SlideBackfillResult,
  fn: (id: string) => Promise<void>,
): Promise<void> {
  let cursor = "";
  for (;;) {
    if (stopRequested) {
      result.stopped = true;
      return;
    }
    const rows = await db
      .select({ id: socialAccountPosts.id })
      .from(socialAccountPosts)
      .where(and(gt(socialAccountPosts.id, cursor), where))
      .orderBy(asc(socialAccountPosts.id))
      .limit(PAGE);
    if (rows.length === 0) return;
    await mapLimit(rows, CONCURRENCY, async ({ id }) => {
      try {
        await fn(id);
      } catch (err) {
        result.failed++;
        log(`[Centrifuge slides] post ${id} failed: ${errMessage(err)}`);
      }
    });
    cursor = rows[rows.length - 1].id;
  }
}

/** Photos stored for the post (one per slide, as storedSlidesOf reads them). */
const storedPhotoCount = sql`(select count(*) from photos p where p.prm_location = 'post:' || ${socialAccountPosts.id})`;

export async function runSlideBackfill(): Promise<SlideBackfillResult> {
  const result: SlideBackfillResult = { posts: 0, sent: 0, created: 0, failed: 0, stopped: false };
  if (running) return result;
  running = true;
  try {
    if ((await getSendPolicy()) === "none") return result;

    // Posts on Centrifuge with a slot that has no sha256: an empty one, or fewer shas than stored photos.
    // uploadMissingSlides decides exactly which slides are missing.
    await forEachPost(
      and(
        isNotNull(socialAccountPosts.centrifugeId),
        sql`(exists (select 1 from jsonb_array_elements_text(${socialAccountPosts.mediaSha256s}) e where e = '')
          or jsonb_array_length(${socialAccountPosts.mediaSha256s}) < ${storedPhotoCount})`,
      )!,
      result,
      async (id) => {
        // Uploads happen outside the transaction, as in bootstrap, so no row lock is held over the network.
        // A redo re-sends slides that already went through; Centrifuge answers those "exists".
        const up = await uploadMissingSlides(db, id);
        if (!up) return;
        result.posts++;
        result.failed += up.failed;
        if (up.media.length === 0) return;
        await db.transaction((tx) => enqueueMissingSlides(tx, id, SOURCE, up.media));
        result.sent += up.media.length;
      },
    );

    // Held-back creates: Instagram posts not on Centrifuge whose account is, with stored photos.
    // prepareFullPostMedia skips those already queued or not shareable.
    await forEachPost(
      and(
        isNull(socialAccountPosts.centrifugeId),
        sql`exists (select 1 from ${socialAccounts} a where a.id = ${socialAccountPosts.socialAccountId}
          and a.type_id = ${INSTAGRAM_TYPE_ID} and a.centrifuge_id is not null)`,
        sql`${storedPhotoCount} > 0`,
      )!,
      result,
      async (id) => {
        const media = await prepareFullPostMedia(db, id);
        if (!media?.length) return;
        await db.transaction((tx) => enqueueFullPost(tx, id, SOURCE, media));
        result.created++;
      },
    );

    if (result.posts || result.created || result.failed) {
      log(
        `[Centrifuge slides] sweep ${result.stopped ? "stopped" : "done"}: ${result.posts} posts, ` +
          `${result.sent} slides sent, ${result.created} held posts sent, ${result.failed} failed`,
      );
    }
    return result;
  } finally {
    running = false;
  }
}
