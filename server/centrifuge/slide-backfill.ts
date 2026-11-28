// One-time sweep: re-sends slides of pushed posts whose upload failed when the post was captured. Those
// slots were pushed with no sha256 and nothing retries them (bootstrap skips posts already on Centrifuge),
// so other instances show the post with blank slides. Each resend is a media-only post commit for the
// missing slots, read from PRM's stored photo. Resumable: the cursor is the last post id done.
import { and, asc, gt, isNotNull, sql } from "drizzle-orm";
import { socialAccountPosts } from "@shared/schema";
import { db } from "../db";
import { log } from "../vite";
import { getSendPolicy } from "./policies";
import { enqueueMissingSlides, uploadMissingSlides } from "./post-commits";
import { getState, setState } from "./state";

export const SLIDE_BACKFILL_KEYS = {
  cursor: "slide_backfill_cursor",
  doneAt: "slide_backfill_done_at",
} as const;

const PAGE = 100;
const CONCURRENCY = 3;
const SOURCE = "bootstrap";

let running = false;
let stopRequested = false;

export interface SlideBackfillResult {
  posts: number;
  sent: number;
  failed: number;
  stopped: boolean;
}

/** Starts the sweep in the background unless it already finished or is running. */
export function startSlideBackfill(): void {
  if (running) return;
  stopRequested = false;
  void runSlideBackfill().catch((err) => {
    log(`[Centrifuge slides] sweep error: ${err instanceof Error ? err.message : String(err)}`);
  });
}

export function stopSlideBackfill(): void {
  stopRequested = true;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

export async function runSlideBackfill(): Promise<SlideBackfillResult> {
  const result: SlideBackfillResult = { posts: 0, sent: 0, failed: 0, stopped: false };
  if (running) return result;
  running = true;
  try {
    if (await getState(SLIDE_BACKFILL_KEYS.doneAt)) return result;
    if ((await getSendPolicy()) === "none") return result;

    let cursor = (await getState(SLIDE_BACKFILL_KEYS.cursor)) ?? "";
    log(`[Centrifuge slides] sweep starting${cursor ? " (resuming)" : ""}`);

    for (;;) {
      if (stopRequested) {
        result.stopped = true;
        break;
      }
      const rows = await db
        .select({ id: socialAccountPosts.id })
        .from(socialAccountPosts)
        .where(
          and(
            gt(socialAccountPosts.id, cursor),
            isNotNull(socialAccountPosts.centrifugeId),
            sql`exists (select 1 from jsonb_array_elements_text(coalesce(${socialAccountPosts.mediaSha256s}, '[]'::jsonb)) e where e = '')`,
          ),
        )
        .orderBy(asc(socialAccountPosts.id))
        .limit(PAGE);
      if (rows.length === 0) {
        await setState(SLIDE_BACKFILL_KEYS.cursor, null);
        await setState(SLIDE_BACKFILL_KEYS.doneAt, new Date().toISOString());
        break;
      }

      await mapLimit(rows, CONCURRENCY, async ({ id }) => {
        try {
          // Uploads happen outside the transaction, as in bootstrap, so no row lock is held over the network.
          const up = await uploadMissingSlides(db, id);
          if (!up) return;
          result.posts++;
          result.failed += up.failed;
          if (up.media.length === 0) return;
          await db.transaction((tx) => enqueueMissingSlides(tx, id, SOURCE, up.media));
          result.sent += up.media.length;
        } catch (err) {
          result.failed++;
          log(`[Centrifuge slides] post ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });

      cursor = rows[rows.length - 1].id;
      await setState(SLIDE_BACKFILL_KEYS.cursor, cursor);
    }

    log(
      `[Centrifuge slides] sweep ${result.stopped ? "stopped" : "done"}: ${result.posts} posts, ` +
        `${result.sent} slides sent, ${result.failed} failed`,
    );
    return result;
  } finally {
    running = false;
  }
}
