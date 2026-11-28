// Bootstrap steps 1 and 2 (sub-plan 26): load the accounts PRM already holds into Centrifuge.
import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import {
  centrifugeOutbox,
  instagramHighlights,
  photos,
  socialAccountHistory,
  socialAccountPosts,
  socialAccounts,
  type SocialAccount,
} from "@shared/schema";
import { db } from "../../db";
import { fetchImageBuffer, getRecentUploadedRef, isStoredImageUrl, keyFromLocation } from "../../prm-s3";
import { getImageDimensions, tierOf } from "../../profile-image";
import { enqueueAccountChanges, enqueueFullAccount, ensureAccountCreated } from "../account-commits";
import { migrateAccountTypes } from "../account-types";
import { isBlocked } from "../blocklist";
import { type BootstrapStats, startBootstrapStats } from "../bootstrap-stats";
import { imageMediaOp } from "../commit-builder";
import type { DbExec } from "../db-exec";
import { createLimiter, type Limiter } from "../limit";
import { adoptFoundAccount, findOnCentrifuge } from "../link-account";
import { uploadOriginal, type UploadSource } from "../media-upload";
import { outboxSize } from "../outbox";
import type { PostMedia } from "../post-builder";
import { enqueueFullHighlight, enqueueFullPost, prepareFullPostMedia } from "../post-commits";
import { pushNow } from "../push-worker";
import { mayPushAccount } from "../share";
import { STATE_KEYS, getState, setState } from "../state";
import { subscribeAccounts } from "../subscriptions";
import { BOOTSTRAP_KEYS, type StepContext, type StepResult } from "./types";

const SOURCE = "bootstrap";
const PAGE = 100;
const OUTBOX_HIGH_WATER = 500;
const DRAIN_POLL_MS = 5_000;
const DRAIN_MAX_WAIT_MS = 10 * 60 * 1000;
/**
 * Accounts whose uploads run ahead of the one being committed (that one included). Transfers are
 * mostly waiting on round trips, not bandwidth, so overlapping them is where the speed comes from.
 */
const ACCOUNTS_AHEAD = 32;
/** Images (profile pictures and post slides) moving at once across the whole step. */
const TRANSFER_CONCURRENCY = 64;
/** Posts of one account whose rows are read at once while preparing their slides. */
const POST_READS = 16;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Step 1: the account-type migration already runs on startup; this re-checks it. */
export async function runTypeMigration(ctx: StepContext): Promise<StepResult> {
  const { remapped, parked } = await migrateAccountTypes();
  await setState(BOOTSTRAP_KEYS.step1Done, new Date().toISOString());
  ctx.log(`[bootstrap] step 1: ${remapped} remapped, ${parked} parked`);
  return {
    step: 1,
    done: remapped,
    skipped: 0,
    failed: 0,
    notes: [`remapped ${remapped}`, `parked ${parked}`],
  };
}

/** When PRM last saw this account as it is now. There is no updatedAt column, so the last scrape stands in. */
function observedAtOf(row: SocialAccount): Date {
  return row.lastScrapedAt ?? row.createdAt;
}

interface Picture {
  url: string;
  observedAt: Date;
  /** The local row's current picture (its sha is recorded on the row). */
  current: boolean;
}

/**
 * Every picture PRM has kept for the account, oldest first, the current one last. An old picture's
 * observedAt is when PRM first saw it: the change before it, or the account's creation for the first.
 */
async function picturesOf(tx: DbExec, row: SocialAccount): Promise<Picture[]> {
  const changes = await tx
    .select({
      previousImageUrl: socialAccountHistory.previousImageUrl,
      detectedAt: socialAccountHistory.detectedAt,
    })
    .from(socialAccountHistory)
    .where(
      and(
        eq(socialAccountHistory.socialAccountId, row.id),
        sql`'image' = ANY(${socialAccountHistory.profileFieldsChanged})`,
        // DECISION: only pictures this PRM saw itself. Pulled and backfilled rows are Centrifuge's own
        // history, and re-pushing them stamped with local times could make an old picture look newer.
        ne(socialAccountHistory.origin, "remote"),
      ),
    )
    .orderBy(asc(socialAccountHistory.detectedAt));

  const out: Picture[] = [];
  let firstSeen = row.createdAt;
  for (const c of changes) {
    if (c.previousImageUrl && isStoredImageUrl(c.previousImageUrl) && !out.some((p) => p.url === c.previousImageUrl)) {
      out.push({
        url: c.previousImageUrl,
        observedAt: firstSeen,
        current: false,
      });
    }
    firstSeen = c.detectedAt;
  }
  if (row.imageUrl && isStoredImageUrl(row.imageUrl)) {
    const old = out.findIndex((p) => p.url === row.imageUrl);
    if (old >= 0) out.splice(old, 1);
    out.push({ url: row.imageUrl, observedAt: firstSeen, current: true });
  }
  return out;
}

interface UploadedPicture {
  picture: Picture;
  op: ReturnType<typeof imageMediaOp>;
  sha256: string;
  quality: "lq" | "hq";
}

function mimeFromLocation(location: string, ogMetadata?: unknown): string {
  const og = ogMetadata as { contentType?: unknown; mimeType?: unknown } | null;
  if (typeof og?.contentType === "string" && og.contentType.startsWith("image/")) return og.contentType;
  if (typeof og?.mimeType === "string" && og.mimeType.startsWith("image/")) return og.mimeType;
  const lower = location.split("?")[0].toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

/**
 * Uploads each picture's original, every one through `run` (the step's shared transfer limiter).
 * Uses content refs without reading bytes from PRM-S3 when the `photos` row already has dimensions
 * and a PRM-S3 key; falls back to `fetchImageBuffer` otherwise. One that can't be read or uploaded
 * is logged and left out. `uploaded` keeps the pictures' order.
 */
async function uploadPictures(
  accountId: string,
  pictures: Picture[],
  ctx: StepContext,
  run: Limiter,
  stats: BootstrapStats,
): Promise<{ uploaded: UploadedPicture[]; failed: number }> {
  const photoByUrl = new Map<
    string,
    { widthPx: number | null; heightPx: number | null; perceptualHash: string | null; ogMetadata: unknown }
  >();
  const urls = pictures.map((p) => p.url);
  if (urls.length > 0) {
    const rows = await db
      .select({
        location: photos.location,
        widthPx: photos.widthPx,
        heightPx: photos.heightPx,
        perceptualHash: photos.perceptualHash,
        ogMetadata: photos.ogMetadata,
      })
      .from(photos)
      .where(inArray(photos.location, urls));
    for (const r of rows) {
      if (!photoByUrl.has(r.location)) photoByUrl.set(r.location, r);
    }
  }

  const results = await Promise.all(
    pictures.map((picture) =>
      run(async (): Promise<UploadedPicture | "failed" | null> => {
        try {
          const photo = photoByUrl.get(picture.url);
          const key = keyFromLocation(picture.url);
          const hasDims =
            photo?.widthPx != null && photo.widthPx > 0 && photo?.heightPx != null && photo.heightPx > 0;
          const phash = photo?.perceptualHash ?? undefined;

          let dims: { width: number; height: number };
          let mime: string;
          let source: UploadSource;

          if (key && hasDims) {
            dims = { width: photo.widthPx!, height: photo.heightPx! };
            mime = mimeFromLocation(picture.url, photo.ogMetadata);
            source = { kind: "stored", key, ref: getRecentUploadedRef(key) };
          } else {
            const { buffer, mimeType } = await stats.time("s3Read", () => fetchImageBuffer(picture.url));
            stats.imageRead(buffer.length);
            const measured = getImageDimensions(buffer);
            if (!measured) throw new Error("unreadable image");
            dims = measured;
            mime = mimeType.startsWith("image/") ? mimeType : "image/jpeg";
            source = { kind: "buffer", buffer };
          }

          const quality = tierOf(dims);
          const up = await uploadOriginal(
            { source, mime, width: dims.width, height: dims.height, quality, phash },
            stats.uploaded,
          );
          if (!up) return null;
          return {
            picture,
            sha256: up.sha256,
            quality,
            op: imageMediaOp({
              sha256: up.sha256,
              key: up.key,
              mime: up.mime,
              width: dims.width,
              height: dims.height,
              quality,
            }),
          };
        } catch (err) {
          stats.imageFailed();
          ctx.log(`[bootstrap] account ${accountId}: picture ${picture.url} not uploaded: ${errMessage(err)}`);
          return "failed";
        }
      }),
    ),
  );
  const uploaded = results.filter((r): r is UploadedPicture => r !== null && r !== "failed");
  return { uploaded, failed: results.filter((r) => r === "failed").length };
}

async function hasQueuedCreate(tx: DbExec, localId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: centrifugeOutbox.id })
    .from(centrifugeOutbox)
    .where(
      and(
        eq(centrifugeOutbox.localEntityId, localId),
        sql`${centrifugeOutbox.commit}->>'entityType' = 'social_account'`,
        sql`${centrifugeOutbox.commit}->>'isCreate' = 'true'`,
        sql`${centrifugeOutbox.status} <> 'failed'`,
      ),
    )
    .limit(1);
  return !!row;
}

async function postIdsOf(tx: DbExec, accountId: string): Promise<string[]> {
  const posts = await tx
    .select({ id: socialAccountPosts.id })
    .from(socialAccountPosts)
    .where(eq(socialAccountPosts.socialAccountId, accountId))
    .orderBy(asc(socialAccountPosts.id));
  return posts.map((p) => p.id);
}

/**
 * Uploads the slides of every post enqueueFullPost will send, before the transaction. Posts are read
 * POST_READS at a time; their slides go through `run`. Keyed by post id; a post enqueueFullPost
 * won't send is left out.
 */
async function preparePostMedia(
  accountId: string,
  run: Limiter,
  stats: BootstrapStats,
): Promise<Map<string, PostMedia[]>> {
  const reads = createLimiter(POST_READS);
  const ids = await stats.time("postRows", () => postIdsOf(db, accountId));
  const media = await Promise.all(ids.map((id) => reads(() => prepareFullPostMedia(db, id, run, stats))));
  const out = new Map<string, PostMedia[]>();
  ids.forEach((id, i) => {
    const m = media[i];
    if (m) out.set(id, m);
  });
  return out;
}

/**
 * `postMedia` is what preparePostMedia uploaded. A post missing from it (one that became sendable
 * after the uploads) has its slides uploaded inside the transaction, the slow way.
 */
async function enqueuePostsAndHighlights(
  tx: DbExec,
  accountId: string,
  postMedia: Map<string, PostMedia[]>,
): Promise<void> {
  for (const id of await postIdsOf(tx, accountId)) await enqueueFullPost(tx, id, SOURCE, postMedia.get(id));

  const highlights = await tx
    .select({ id: instagramHighlights.id })
    .from(instagramHighlights)
    .where(eq(instagramHighlights.socialAccountId, accountId))
    .orderBy(asc(instagramHighlights.id));
  for (const h of highlights) await enqueueFullHighlight(tx, h.id, SOURCE);
}

type Outcome = "created" | "observed" | "skipped";

type Prepared =
  | { kind: "skip" }
  | {
      kind: "send";
      found: boolean;
      adopted: Awaited<ReturnType<typeof findOnCentrifuge>>;
      uploaded: UploadedPicture[];
      mediaFailed: number;
      postMedia: Map<string, PostMedia[]>;
    };

/**
 * Everything for one account that talks to the network and writes nothing local: the skip checks,
 * the Centrifuge lookup, and every picture and post slide uploaded. Runs ahead of commitAccount, a
 * few accounts at once. Uploads are safe to repeat (the media store keys by sha), so an account
 * prepared but never committed (a stop or a crash) costs only the transfer.
 */
async function prepareAccount(
  row: SocialAccount,
  ctx: StepContext,
  run: Limiter,
  stats: BootstrapStats,
): Promise<Prepared> {
  if (row.bannedAt || row.mergedInto || row.pendingTypeName) return { kind: "skip" };
  const checks = await stats.time("accountChecks", async () => {
    if (row.centrifugeId && (await isBlocked(row.centrifugeId))) return null;
    if (!(await mayPushAccount(row.id))) return null;
    // Already on Centrifuge (or queued) → an observation.
    return {
      queued: !!row.centrifugeId || (await hasQueuedCreate(db, row.id)),
    };
  });
  if (!checks) return { kind: "skip" };

  // Not found yet: look it up before creating a duplicate.
  let found = checks.queued;
  let adopted: Awaited<ReturnType<typeof findOnCentrifuge>> = null;
  if (!found) {
    adopted = await stats.time("centrifugeLookup", () => findOnCentrifuge(row));
    found = adopted !== null;
  }

  // A found account only gets its current picture: Centrifuge already has its history.
  const allPictures = await stats.time("accountChecks", () => picturesOf(db, row));
  const pictures = found ? allPictures.filter((p) => p.current) : allPictures;
  const [{ uploaded, failed: mediaFailed }, postMedia] = await Promise.all([
    uploadPictures(row.id, pictures, ctx, run, stats),
    preparePostMedia(row.id, run, stats),
  ]);
  return { kind: "send", found, adopted, uploaded, mediaFailed, postMedia };
}

/**
 * One account, in one transaction that also moves the cursor past it, so a re-run never enqueues it
 * twice. Called in id order, one at a time, with what prepareAccount uploaded; the transaction only
 * writes rows, so it is short.
 */
async function commitAccount(
  row: SocialAccount,
  prepared: Prepared,
  ctx: StepContext,
): Promise<{ outcome: Outcome; mediaUp: number; mediaFailed: number }> {
  if (prepared.kind === "skip") {
    await setState(BOOTSTRAP_KEYS.step2Cursor, row.id);
    return { outcome: "skipped", mediaUp: 0, mediaFailed: 0 };
  }
  const { found, adopted, uploaded, mediaFailed, postMedia } = prepared;

  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    if (adopted && !(await adoptFoundAccount(tx, row.id, adopted))) {
      // Another local row already holds that Centrifuge id: this one is a duplicate of it. Leave it alone.
      await setState(BOOTSTRAP_KEYS.step2Cursor, row.id, tx);
      return "skipped";
    }

    if (found) {
      await enqueueFullAccount(tx, row.id, SOURCE, observedAtOf(row));
    } else if (!(await ensureAccountCreated(tx, row.id, SOURCE, observedAtOf(row)))) {
      // No protocol type or no identity: the create rule can't be met.
      await setState(BOOTSTRAP_KEYS.step2Cursor, row.id, tx);
      return "skipped";
    }

    for (const u of uploaded) {
      await enqueueAccountChanges(tx, {
        localId: row.id,
        before: {},
        after: {},
        extraOps: [u.op],
        source: SOURCE,
        observedAt: u.picture.observedAt,
      });
      if (u.picture.current) {
        await tx
          .update(socialAccounts)
          .set({ imageSha256: u.sha256, imageQuality: u.quality })
          .where(eq(socialAccounts.id, row.id));
      }
    }

    await enqueuePostsAndHighlights(tx, row.id, postMedia);
    await setState(BOOTSTRAP_KEYS.step2Cursor, row.id, tx);
    return found ? "observed" : "created";
  });

  if (adopted && outcome !== "skipped") {
    // Its local id was subscribed before it was found; follow the Centrifuge id it now has.
    try {
      await subscribeAccounts([row.id]);
    } catch (err) {
      ctx.log(`[bootstrap] account ${row.id}: subscribe after link failed: ${errMessage(err)}`);
    }
  }

  let slides = 0;
  for (const m of postMedia.values()) slides += m.length;
  return {
    outcome,
    mediaUp: outcome === "skipped" ? 0 : uploaded.length + slides,
    mediaFailed,
  };
}

/**
 * Sends what is queued, then waits until the outbox is under the high-water mark. Throws if it stops draining.
 * Returns early when the run is asked to stop: what is queued stays queued, and the push worker sends it.
 */
async function drainOutbox(shouldStop: () => boolean): Promise<void> {
  const deadline = Date.now() + DRAIN_MAX_WAIT_MS;
  for (;;) {
    await pushNow();
    const { pending } = await outboxSize();
    if (pending < OUTBOX_HIGH_WATER || shouldStop()) return;
    if (Date.now() > deadline) {
      const lastError = await getState(STATE_KEYS.lastPushError);
      throw new Error(
        `outbox is not draining (${pending} pending)${lastError ? `: ${lastError}` : ""}. Fix the push error and re-run; the bootstrap resumes where it stopped.`,
      );
    }
    await sleep(DRAIN_POLL_MS);
  }
}

/** Step 2: every account, 100 at a time by id, resuming after the saved cursor. */
export async function runAccountStep(ctx: StepContext): Promise<StepResult> {
  const result: StepResult = {
    step: 2,
    done: 0,
    skipped: 0,
    failed: 0,
    notes: [],
  };
  const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(socialAccounts);
  let cursor = (await getState(BOOTSTRAP_KEYS.step2Cursor)) ?? "";
  let seen = 0;
  if (cursor) {
    [{ seen }] = await db
      .select({ seen: sql<number>`count(*)::int` })
      .from(socialAccounts)
      .where(sql`${socialAccounts.id} <= ${cursor}`);
    result.notes.push(`resumed after ${seen} accounts`);
  }
  await ctx.onProgress(seen, total);
  let created = 0;
  let observed = 0;
  let mediaUp = 0;
  let mediaFailed = 0;
  const shouldStop = ctx.shouldStop ?? (() => false);
  const stats = startBootstrapStats(TRANSFER_CONCURRENCY, ACCOUNTS_AHEAD);
  const transfers = stats.limit(createLimiter(TRANSFER_CONCURRENCY));

  try {
    while (!result.stopped) {
      const page = await stats.timeLoop("readingPages", () =>
        db
          .select()
          .from(socialAccounts)
          .where(cursor ? gt(socialAccounts.id, cursor) : undefined)
          .orderBy(asc(socialAccounts.id))
          .limit(PAGE),
      );
      if (page.length === 0) break;

      // Up to ACCOUNTS_AHEAD accounts are being prepared (uploads) while the oldest is committed;
      // commits stay in id order, so the saved cursor still means "everything up to here is done".
      const prepared: Array<Promise<Prepared>> = [];
      let launched = 0;
      try {
        for (let i = 0; i < page.length; i++) {
          // Checked between accounts: each account's transaction saves the cursor, so the next run starts after the last one done.
          if (shouldStop()) {
            result.stopped = true;
            break;
          }
          while (launched < page.length && launched < i + ACCOUNTS_AHEAD) {
            const p = prepareAccount(page[launched], ctx, transfers, stats);
            p.catch(() => {}); // awaited in order below; this only stops an early rejection being reported as unhandled
            stats.preparing(p);
            prepared.push(p);
            launched += 1;
          }
          const row = page[i];
          try {
            const prep = await stats.timeLoop("waitingForUploads", () => prepared[i]);
            const r = await stats.timeLoop("committing", () => commitAccount(row, prep, ctx));
            if (r.outcome !== "skipped") stats.accountDone();
            mediaUp += r.mediaUp;
            mediaFailed += r.mediaFailed;
            if (r.outcome === "skipped") result.skipped += 1;
            else {
              result.done += 1;
              if (r.outcome === "created") created += 1;
              else observed += 1;
            }
          } catch (err) {
            result.failed += 1;
            ctx.log(`[bootstrap] account ${row.id} failed: ${errMessage(err)}`);
            // Move past it: a failed account is reported, not retried forever.
            await setState(BOOTSTRAP_KEYS.step2Cursor, row.id);
          }
          seen += 1;
          // Accounts with many pictures are slow, so progress moves more often than once a page.
          if (seen % 10 === 0) await ctx.onProgress(seen, total);
        }
      } finally {
        // However the page ends (a stop, or an error that ends the run), the accounts prepared ahead
        // finish their uploads before the step returns, so nothing keeps transferring after the run
        // reports it has stopped. They were not committed; the next run prepares them again, and the
        // uploads are no-ops then.
        await Promise.allSettled(prepared);
      }
      if (result.stopped) {
        await ctx.onProgress(seen, total);
        break;
      }
      cursor = page[page.length - 1].id;

      await stats.timeLoop("drainingOutbox", () => drainOutbox(shouldStop));
      await ctx.onProgress(seen, total);
      ctx.log(
        `[bootstrap] step 2: ${seen}/${total} accounts, ${created} created, ${observed} observed, ${result.skipped} skipped, ${mediaUp} media uploaded, ${result.failed + mediaFailed} failed`,
      );
      ctx.log(stats.summaryLine());
    }
  } finally {
    stats.finish();
  }
  ctx.log(stats.summaryLine());

  const { linked, bytesSaved } = stats.refStats;
  result.notes.push(
    `${created} created`,
    `${observed} observed`,
    `${mediaUp} media uploaded`,
    `${mediaFailed} media failed`,
    `${linked} linked by ref`,
    `${bytesSaved} bytes saved`,
  );
  if (result.stopped) {
    result.notes.push(`stopped after ${seen}/${total} accounts`);
    ctx.log(`[bootstrap] step 2: stopped after ${seen}/${total} accounts; the next run resumes from here`);
  }
  return result;
}
