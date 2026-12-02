import { db } from "./db";
import {
  socialAccounts,
  socialAccountHistory,
  socialFollows,
  type SocialAccountHistory,
} from "@shared/schema";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import crypto from "crypto";
import { applyBigAccountRule, applyMeRule } from "./tracking";
import type { ProfileImageOutcome } from "./profile-image";
import type { SocialAccount } from "@shared/schema";
import type { Op } from "@centrifuge/protocol";
import { centrifugeEnabled } from "./centrifuge/config";
import type { DbExec } from "./centrifuge/db-exec";
import { enqueueAccountChanges, enqueueFollowBatch } from "./centrifuge/account-commits";
import { checkedOps, commitSource, imageMediaOp } from "./centrifuge/commit-builder";
import { isBannedImport } from "./centrifuge/bans-guard";
import { recordProfileChangeEvents } from "./events";

/**
 * Which directions a scrape actually captured.
 *
 * This is the whole safety mechanism behind authoritative deletion: an edge is
 * only ever removed from a direction the scrape genuinely looked at. A
 * profile-only refresh carries no follower list, and without this it would read
 * as an unfollow of every account at once.
 */
export type CaptureScope = "both" | "followers" | "following" | "profile" | "posts" | "none";

export type ChangeSource =
  | "extension"
  | "xml-import"
  | "csv-import"
  | "manual"
  | "prm-stories"
  | "image-pipeline"
  | "centrifuge"
  | "centrifuge-backfill";

/**
 * Centrifuge options every choke-point function takes (sub-plan 19).
 * - `origin: "remote"`: the change came from Centrifuge (pull worker); journal it, never push it back.
 * - `tx`: run inside the caller's transaction instead of opening one.
 * - `skipCommit`: the change was already pushed (an edit via pushEditNow); journal it only.
 */
export interface ChokeOptions {
  origin?: "local" | "remote";
  tx?: DbExec;
  skipCommit?: boolean;
}

function buildsCommit(o: ChokeOptions): boolean {
  return centrifugeEnabled() && (o.origin ?? "local") === "local" && !o.skipCommit;
}

/** Runs `fn` in the caller's transaction, or in a new one. */
function inTx<T>(tx: DbExec | undefined, fn: (t: DbExec) => Promise<T>): Promise<T> {
  return tx ? fn(tx) : db.transaction((t) => fn(t));
}

/** The media op for a picture whose original was uploaded to Centrifuge; null when it wasn't. */
export function imageOpFor(image: ProfileImageOutcome | null | undefined, previousSha: string | null | undefined): Op | null {
  if (!image?.sha256 || !image.mediaKey || !image.mime || !image.widthPx || !image.heightPx) return null;
  return imageMediaOp({
    sha256: image.sha256,
    key: image.mediaKey,
    mime: image.mime,
    width: image.widthPx,
    height: image.heightPx,
    quality: image.isHqImage ? "hq" : "lq",
    replaces: image.imageChange === "improved" && previousSha && previousSha !== image.sha256 ? previousSha : undefined,
  });
}

function imageShaColumns(image: ProfileImageOutcome | null | undefined) {
  return image?.sha256 ? { imageSha256: image.sha256, imageQuality: image.isHqImage ? "hq" : "lq" } : {};
}

export interface IngestSnapshot {
  socialAccountId: string;
  scope: CaptureScope;
  /** Resolved account ids. Read only for the directions named by `scope`. */
  followerIds?: string[];
  followingIds?: string[];
  profile?: {
    nickname?: string | null;
    bio?: string | null;
    location?: string | null;
    accountUrl?: string | null;
    /**
     * What the picture became, from applyProfileImageVerdict. Pass only when the
     * classifier said to replace; the entry then carries both previous urls and
     * the change kind.
     */
    image?: ProfileImageOutcome;
    externalImageUrl?: string | null;
    reportedFollowersCount?: number | null;
    reportedFollowingCount?: number | null;
    /** From Instagram's About dialog; a fact, so no previous value is kept. */
    joinedAt?: Date | null;
  };
  source: ChangeSource;
  pendingImportId?: string | null;
}

/**
 * Records a profile-image replacement detected outside a scrape.
 *
 * The image pipeline is asynchronous: a scrape queues the download and finishes long
 * before the bytes arrive, so an image change cannot ride along on the scrape's own
 * entry. It gets its own — which is also the more honest record, since that is when
 * the change was actually established.
 *
 * Callers pass the url they compared against, so this never has to guess whether the
 * replacement was real.
 */
export async function recordProfileImageChange(
  socialAccountId: string,
  image: ProfileImageOutcome,
  source: ChangeSource = "image-pipeline",
  opts: ChokeOptions = {},
): Promise<void> {
  await inTx(opts.tx, async (tx) => {
    const [account] = await tx
      .select({
        followers: socialAccounts.followersCount,
        following: socialAccounts.followingCount,
        imageUrl: socialAccounts.imageUrl,
        isHqImage: socialAccounts.isHqImage,
        imageSha256: socialAccounts.imageSha256,
      })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, socialAccountId));
    if (!account) return;
    if (account.imageUrl === image.imageUrl && account.isHqImage === image.isHqImage) return;

    await tx
      .update(socialAccounts)
      .set({ imageUrl: image.imageUrl, isHqImage: image.isHqImage, ...imageShaColumns(image) })
      .where(eq(socialAccounts.id, socialAccountId));

    const batchId = crypto.randomUUID();
    const [entry] = await tx
      .insert(socialAccountHistory)
      .values({
        socialAccountId,
        batchId,
        entryKind: "direct",
        changeSource: source,
        captureScope: "profile",
        followersAfter: account.followers,
        followingAfter: account.following,
        profileFieldsChanged: ["image"],
        previousImageUrl: account.imageUrl,
        imageChange: image.imageChange,
        origin: opts.origin ?? "local",
      })
      .returning({ id: socialAccountHistory.id, detectedAt: socialAccountHistory.detectedAt });

    await recordProfileChangeEvents(tx, socialAccountId, {
      historyId: entry.id,
      image: { previousUrl: account.imageUrl, nextUrl: image.imageUrl, imageChange: image.imageChange },
    });

    if (buildsCommit(opts)) {
      // No media op when the outcome has no sha256 (the original wasn't uploaded); the profile check still goes.
      const op = imageOpFor(image, account.imageSha256);
      await enqueueAccountChanges(tx, {
        localId: socialAccountId,
        before: {},
        after: {},
        extraOps: [...checkedOps("profile"), ...(op ? [op] : [])],
        source: commitSource(source),
        observedAt: entry.detectedAt,
        batchId,
        historyId: entry.id,
      });
    }
  });
}

/**
 * Records what a posts check did: the posts it imported and the ones it marked
 * deleted. Posts live in their own table and never move a follower count, so this
 * is a plain journal entry — the counts ride along unchanged so the timeline's
 * follower columns stay continuous.
 */
export async function recordPostsCapture(
  socialAccountId: string,
  posts: { added: string[]; deleted: string[] },
  source: ChangeSource,
  opts: Pick<ChokeOptions, "origin" | "tx" | "skipCommit"> & {
    /** A pulled commit: stamped on the journal row (sub-plan 22). */
    commitHash?: string;
    authorInstance?: string;
    authorNickname?: string | null;
  } = {},
): Promise<void> {
  // Post commits are built by the writers (centrifuge/post-commits.ts), one per post. This row only adds the
  // account's "checked posts" commit.
  const pushes = buildsCommit(opts);
  const write = async (exec: DbExec) => {
    const [account] = await exec
      .select({ followers: socialAccounts.followersCount, following: socialAccounts.followingCount })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, socialAccountId));
    if (!account) return;

    const batchId = crypto.randomUUID();
    const [entry] = await exec.insert(socialAccountHistory).values({
      socialAccountId,
      batchId,
      entryKind: "direct",
      changeSource: source,
      captureScope: "posts",
      origin: opts.origin ?? "local",
      followersAfter: account.followers,
      followingAfter: account.following,
      postsAdded: posts.added.length,
      postsDeleted: posts.deleted.length,
      delta: { postsAdded: posts.added, postsDeleted: posts.deleted },
      ...(opts.commitHash ? { commitHash: opts.commitHash } : {}),
      ...(opts.authorInstance ? { authorInstance: opts.authorInstance } : {}),
      ...(opts.authorNickname ? { authorNickname: opts.authorNickname } : {}),
    }).returning({ id: socialAccountHistory.id, detectedAt: socialAccountHistory.detectedAt });

    if (pushes) {
      await enqueueAccountChanges(exec, {
        localId: socialAccountId,
        before: {},
        after: {},
        extraOps: checkedOps("posts"),
        source: commitSource(source),
        observedAt: entry.detectedAt,
        batchId,
        historyId: entry.id,
      });
    }
  };

  if (opts.tx) await write(opts.tx);
  else if (pushes) await db.transaction((tx) => write(tx));
  else await write(db);
}

export const capturesFollowers = (s: CaptureScope) => s === "both" || s === "followers";
export const capturesFollowing = (s: CaptureScope) => s === "both" || s === "following";

/** Postgres caps a statement at 65535 bound parameters; stay well clear of it. */
const CHUNK = 500;

async function chunked<T>(items: T[], run: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += CHUNK) {
    await run(items.slice(i, i + CHUNK));
  }
}

/**
 * Profile fields the journal tracks, paired with where the previous value is
 * stored. `joined` has no previous column: the date is only ever filled in.
 */
const TRACKED_FIELDS = [
  { field: "username", column: "previousUsername" },
  { field: "nickname", column: "previousNickname" },
  { field: "bio", column: "previousBio" },
  { field: "location", column: "previousLocation" },
  { field: "image", column: "previousImageUrl" },
  { field: "joined", column: null },
  // The totals the profile page lists. The entry's reported*After columns hold the new value.
  { field: "listedFollowers", column: null },
  { field: "listedFollowing", column: null },
] as const;

/**
 * Applies a scrape to the database and journals what changed.
 *
 * The scrape is authoritative: any follow edge in a captured direction that is
 * absent from the snapshot is deleted, whatever its original source — including
 * edges entered by hand or restored from an XML backup. Every removal is written
 * to the journal, so overwritten data stays recoverable rather than silently lost.
 *
 * This is deliberately the only place in the codebase that writes social_follows,
 * social_accounts.followers_count/following_count, or social_account_history. That
 * single-writer rule is what makes the deletion above safe: there is no path that
 * removes an edge without recording it.
 */
export async function applySnapshot(snap: IngestSnapshot & ChokeOptions): Promise<SocialAccountHistory> {
  const batchId = crypto.randomUUID();

  // Banned imports (sub-plan 24 fills isBannedImport). This is the one place the check goes,
  // so every importer is covered.
  {
    const [acct] = await (snap.tx ?? db)
      .select({ typeId: socialAccounts.typeId, instagramUserId: socialAccounts.instagramUserId, username: socialAccounts.username })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, snap.socialAccountId))
      .limit(1);
    if (acct) {
      const verdict = await isBannedImport({
        typeId: acct.typeId,
        platformUserId: acct.instagramUserId ?? null,
        username: ((snap as any).username ?? acct.username) || null,
      });
      if (verdict.banned) return unchangedEntry(snap, batchId);
    }
  }

  const written = await inTx(snap.tx, async (tx) => {
    // A stuck ingest holds row locks on every account it touches, and the pool has no
    // statement timeout of its own. Bound it here rather than discovering the ceiling
    // in production.
    await tx.execute(sql`SET LOCAL statement_timeout = '120s'`);
    await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);

    const [before] = await tx
      .select()
      .from(socialAccounts)
      .where(eq(socialAccounts.id, snap.socialAccountId))
      .for("update");

    if (!before) {
      throw new Error(`Social account ${snap.socialAccountId} not found`);
    }

    // An account is on its first real capture when it has never been scraped directly.
    // Only 'direct' entries count: a 'neighbour' row means someone else's scrape
    // mentioned this account, and a 'baseline' row is the migration's synthetic
    // starting point — neither is a capture of this account. Counting them (as this
    // once did, excluding only baselines) made the flag false for almost everyone,
    // since accounts enter the system as neighbours of the first import that names
    // them, which put a fabricated spike at the head of nearly every history.
    // A posts check never looks at the graph either, so it doesn't count.
    const [{ count: priorCaptures }] = await tx
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(socialAccountHistory)
      .where(
        and(
          eq(socialAccountHistory.socialAccountId, snap.socialAccountId),
          eq(socialAccountHistory.entryKind, "direct"),
          ne(socialAccountHistory.captureScope, "posts"),
        ),
      );
    const isInitialCapture = priorCaptures === 0;

    // ── Edge diff, one direction at a time ────────────────────────────────────
    // `neighbourDelta` accumulates the per-account count moves this run causes on
    // everyone else, so their own history entries and denormalized counts can be
    // written in one pass at the end.
    const neighbourDelta = new Map<string, { followers: number; following: number }>();
    const bump = (id: string, key: "followers" | "following", by: number) => {
      const row = neighbourDelta.get(id) ?? { followers: 0, following: 0 };
      row[key] += by;
      neighbourDelta.set(id, row);
    };

    const diffDirection = async (direction: "followers" | "following") => {
      const isFollowers = direction === "followers";
      const scraped = isFollowers ? snap.followerIds : snap.followingIds;
      if (!scraped) return { added: [] as string[], lost: [] as string[] };

      // An account cannot follow itself, and a duplicate row in the CSV must not
      // read as two separate follows.
      const target = new Set(scraped.filter((id) => id && id !== snap.socialAccountId));

      const selfColumn = isFollowers ? socialFollows.followedId : socialFollows.followerId;
      const otherColumn = isFollowers ? socialFollows.followerId : socialFollows.followedId;

      const existingRows = await tx
        .select({ id: otherColumn })
        .from(socialFollows)
        .where(eq(selfColumn, snap.socialAccountId));
      const existing = new Set(existingRows.map((r) => r.id));

      const added = [...target].filter((id) => !existing.has(id));
      const lost = [...existing].filter((id) => !target.has(id));

      if (added.length) {
        await chunked(added, (batch) =>
          tx
            .insert(socialFollows)
            .values(
              batch.map((id) => ({
                followerId: isFollowers ? id : snap.socialAccountId,
                followedId: isFollowers ? snap.socialAccountId : id,
                source: snap.source,
              })),
            )
            .onConflictDoNothing(),
        );
      }

      if (lost.length) {
        await chunked(lost, (batch) =>
          tx
            .delete(socialFollows)
            .where(and(eq(selfColumn, snap.socialAccountId), inArray(otherColumn, batch))),
        );
      }

      // Gaining a follower means that follower gained a *following*, and vice versa.
      const neighbourKey = isFollowers ? "following" : "followers";
      for (const id of added) bump(id, neighbourKey, 1);
      for (const id of lost) bump(id, neighbourKey, -1);

      return { added, lost };
    };

    const followers = capturesFollowers(snap.scope)
      ? await diffDirection("followers")
      : { added: [], lost: [] };
    const following = capturesFollowing(snap.scope)
      ? await diffDirection("following")
      : { added: [], lost: [] };

    // ── Profile diff ──────────────────────────────────────────────────────────
    // Only fields the snapshot actually carries are considered. `undefined` means
    // the scrape said nothing about that field; an explicit null means it is now
    // empty, and that is a real change worth recording.
    const p = snap.profile ?? {};
    const candidates: Record<string, { next: unknown; prev: unknown }> = {
      username: { next: (snap as any).username ?? (p as any).username, prev: before.username },
      nickname: { next: p.nickname, prev: before.nickname },
      bio: { next: p.bio, prev: before.bio },
      location: { next: p.location, prev: before.location },
      image: { next: p.image?.imageUrl, prev: before.imageUrl },
      joined: { next: p.joinedAt?.getTime(), prev: before.joinedAt?.getTime() },
      listedFollowers: { next: p.reportedFollowersCount, prev: before.reportedFollowersCount },
      listedFollowing: { next: p.reportedFollowingCount, prev: before.reportedFollowingCount },
    };

    const profileFieldsChanged: string[] = [];
    const previousValues: Record<string, string | null> = {};
    for (const { field, column } of TRACKED_FIELDS) {
      const { next, prev } = candidates[field];
      if (next === undefined) continue;
      if ((next ?? null) === (prev ?? null)) continue;
      profileFieldsChanged.push(field);
      if (column) previousValues[column] = (prev ?? null) as string | null;
    }
    if (p.image) {
      // "improved" keeps the url (the 1080 replaced the 150 under the same key),
      // so the diff above misses it; journal it as a change from the same url.
      if (p.image.imageChange === "improved" && !profileFieldsChanged.includes("image")) {
        profileFieldsChanged.push("image");
        previousValues.previousImageUrl = before.imageUrl;
      }
      previousValues.imageChange = p.image.imageChange;
    }

    const followersAfter = before.followersCount + followers.added.length - followers.lost.length;
    const followingAfter = before.followingCount + following.added.length - following.lost.length;

    // ── Current state ─────────────────────────────────────────────────────────
    await tx
      .update(socialAccounts)
      .set({
        ...(p.nickname !== undefined ? { nickname: p.nickname } : {}),
        ...(p.bio !== undefined ? { bio: p.bio } : {}),
        ...(p.location !== undefined ? { location: p.location } : {}),
        ...(p.accountUrl !== undefined ? { accountUrl: p.accountUrl } : {}),
        ...(p.image ? { imageUrl: p.image.imageUrl, isHqImage: p.image.isHqImage, ...imageShaColumns(p.image) } : {}),
        ...(p.externalImageUrl !== undefined ? { externalImageUrl: p.externalImageUrl } : {}),
        ...(p.joinedAt !== undefined ? { joinedAt: p.joinedAt } : {}),
        ...(p.reportedFollowersCount !== undefined
          ? { reportedFollowersCount: p.reportedFollowersCount }
          : {}),
        ...(p.reportedFollowingCount !== undefined
          ? { reportedFollowingCount: p.reportedFollowingCount }
          : {}),
        followersCount: followersAfter,
        followingCount: followingAfter,
        lastScrapedAt: new Date(),
        isSimple: false,
      })
      .where(eq(socialAccounts.id, snap.socialAccountId));

    // ── The direct entry ──────────────────────────────────────────────────────
    const [entry] = await tx
      .insert(socialAccountHistory)
      .values({
        socialAccountId: snap.socialAccountId,
        batchId,
        entryKind: "direct",
        changeSource: snap.source,
        captureScope: snap.scope,
        isInitialCapture,
        pendingImportId: snap.pendingImportId ?? null,
        followersAfter,
        followersAdded: followers.added.length,
        followersLost: followers.lost.length,
        followingAfter,
        followingAdded: following.added.length,
        followingLost: following.lost.length,
        reportedFollowersAfter: p.reportedFollowersCount ?? before.reportedFollowersCount,
        reportedFollowingAfter: p.reportedFollowingCount ?? before.reportedFollowingCount,
        origin: snap.origin ?? "local",
        profileFieldsChanged,
        ...previousValues,
        delta: {
          followersAdded: followers.added,
          followersLost: followers.lost,
          followingAdded: following.added,
          followingLost: following.lost,
        },
      })
      .returning();

    // A first capture is first sight of the profile, not a change to it.
    if (!isInitialCapture) {
      await recordProfileChangeEvents(tx, snap.socialAccountId, {
        historyId: entry.id,
        bio: profileFieldsChanged.includes("bio") ? { previous: before.bio, next: p.bio ?? null } : undefined,
        image: profileFieldsChanged.includes("image")
          ? { previousUrl: before.imageUrl, nextUrl: p.image?.imageUrl ?? null, imageChange: p.image?.imageChange }
          : undefined,
      });
    }

    // ── Neighbour counts and entries ──────────────────────────────────────────
    // Every account touched by this run has its counts moved here, and — outside an
    // initial capture — gets its own entry too, so a change is visible from both
    // sides even though only one of them was scraped. Those entries carry no
    // `delta`: observedViaAccountId plus the count columns already tell the whole
    // story.
    if (neighbourDelta.size) {
      // Sorted by id so that concurrent runs take these row locks in the same order.
      // The task worker is single-threaded, but the image worker is a separate loop
      // writing the same rows, and unordered updates across the two can deadlock.
      const neighbours = [...neighbourDelta.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );

      // Counts move by a delta rather than being written as an absolute. An absolute
      // computed from a value read earlier in the transaction silently discards any
      // increment another writer made in between.
      await chunked(neighbours, (batch) =>
        tx.execute(sql`
          UPDATE ${socialAccounts} AS sa
          SET followers_count = sa.followers_count + v.d_followers,
              following_count = sa.following_count + v.d_following
          FROM (VALUES ${sql.join(
            batch.map(([id, move]) => sql`(${id}, ${move.followers}::int, ${move.following}::int)`),
            sql`, `,
          )}) AS v(id, d_followers, d_following)
          WHERE sa.id = v.id
        `),
      );

      // Neighbour entries are skipped on an initial capture. That is the one run that
      // produces an entry per account in the entire captured graph — ten thousand rows
      // for a ten-thousand-follower pull — and it adds nothing: the direct entry's
      // `delta` already names every account involved, under the same batchId. A
      // steady-state rescrape moves a handful of edges, which is where a per-account
      // entry is worth writing.
      if (!isInitialCapture) {
        // Read after the update, so this is the true post-move count rather than an
        // arithmetic guess. Ids that no longer exist simply do not come back.
        const counts = new Map<string, { followers: number; following: number }>();
        await chunked(neighbours, async (batch) => {
          const rows = await tx
            .select({
              id: socialAccounts.id,
              followers: socialAccounts.followersCount,
              following: socialAccounts.followingCount,
            })
            .from(socialAccounts)
            .where(inArray(socialAccounts.id, batch.map(([id]) => id)));
          for (const r of rows) counts.set(r.id, { followers: r.followers, following: r.following });
        });

        const entries = neighbours.filter(([id]) => counts.has(id));

        await chunked(entries, (batch) =>
          tx.insert(socialAccountHistory).values(
            batch.map(([id, move]) => ({
              socialAccountId: id,
              batchId,
              entryKind: "neighbour",
              changeSource: snap.source,
              captureScope: "none" as const,
              observedViaAccountId: snap.socialAccountId,
              followersAfter: counts.get(id)!.followers,
              followersAdded: Math.max(move.followers, 0),
              followersLost: Math.max(-move.followers, 0),
              followingAfter: counts.get(id)!.following,
              followingAdded: Math.max(move.following, 0),
              followingLost: Math.max(-move.following, 0),
            })),
          ),
        );
      }
    }

    // -- Centrifuge commits (sub-plan 19) --
    // One account commit for the profile and counts, then one follow batch. The batch only
    // names directions this scope captured, because diffDirection skipped the others.
    // Every capture sends its `checked` ops, so an unchanged capture still makes a (checks-only) commit.
    if (buildsCommit(snap)) {
      const observedAt = entry.detectedAt;
      const source = commitSource(snap.source);
      const snapUsername = (snap as any).username ?? (p as any).username;
      const after: Partial<SocialAccount> = {
        ...(snapUsername !== undefined ? { username: snapUsername } : {}),
        ...(p.nickname !== undefined ? { nickname: p.nickname } : {}),
        ...(p.bio !== undefined ? { bio: p.bio } : {}),
        ...(p.location !== undefined ? { location: p.location } : {}),
        ...(p.accountUrl !== undefined ? { accountUrl: p.accountUrl } : {}),
        ...(p.joinedAt !== undefined ? { joinedAt: p.joinedAt } : {}),
        ...(p.reportedFollowersCount !== undefined ? { reportedFollowersCount: p.reportedFollowersCount } : {}),
        ...(p.reportedFollowingCount !== undefined ? { reportedFollowingCount: p.reportedFollowingCount } : {}),
        followersCount: followersAfter,
        followingCount: followingAfter,
        isSimple: false,
      };
      const imageOp = imageOpFor(p.image, before.imageSha256);
      await enqueueAccountChanges(tx, {
        localId: snap.socialAccountId,
        before,
        after,
        extraOps: [...checkedOps(snap.scope), ...(imageOp ? [imageOp] : [])],
        source,
        observedAt,
        batchId,
        historyId: entry.id,
      });
      await enqueueFollowBatch(tx, {
        localId: snap.socialAccountId,
        followerIdsAdded: followers.added,
        followerIdsRemoved: followers.lost,
        followingIdsAdded: following.added,
        followingIdsRemoved: following.lost,
        source,
        observedAt,
        batchId,
      });
    }

    return entry;
  });

  // A caller that passed its own transaction has not committed yet. These rules read and write
  // the same rows on another connection, so that caller runs applySnapshotRules after its commit.
  if (!snap.tx) await applySnapshotRules(snap, written);
  return written;
}

/** The "me" and big-account rules applySnapshot runs once its edges are committed. */
export async function applySnapshotRules(
  snap: Pick<IngestSnapshot, "socialAccountId" | "profile">,
  entry: SocialAccountHistory,
): Promise<void> {
  const delta = (entry.delta ?? {}) as { followersAdded?: string[]; followingAdded?: string[] };
  await applyMeRule([snap.socialAccountId, ...(delta.followersAdded ?? []), ...(delta.followingAdded ?? [])]);
  if (snap.profile?.reportedFollowersCount != null) await applyBigAccountRule([snap.socialAccountId]);
}

/**
 * What applySnapshot returns for a banned import: an unsaved entry that says nothing changed.
 * DECISION: callers read the counts and delta off the result, so a zero entry keeps them working
 * without a history row being written.
 */
function unchangedEntry(snap: IngestSnapshot, batchId: string): SocialAccountHistory {
  return {
    id: "",
    socialAccountId: snap.socialAccountId,
    batchId,
    entryKind: "direct",
    changeSource: snap.source,
    captureScope: "none",
    followersAdded: 0,
    followersLost: 0,
    followingAdded: 0,
    followingLost: 0,
    profileFieldsChanged: [],
    delta: { followersAdded: [], followersLost: [], followingAdded: [], followingLost: [] },
  } as unknown as SocialAccountHistory;
}

/**
 * Records profile changes (such as username, display name, bio, etc.)
 * made directly or via manual edit into social_account_history.
 */
export async function recordAccountProfileChanges(
  socialAccountId: string,
  changes: {
    username?: string;
    nickname?: string | null;
    bio?: string | null;
    /** Null clears the picture; an outcome replaces it (applyProfileImageVerdict). */
    image?: ProfileImageOutcome | null;
    location?: string | null;
  },
  existing: {
    username: string;
    nickname?: string | null;
    bio?: string | null;
    imageUrl?: string | null;
    location?: string | null;
    followersCount?: number | null;
    followingCount?: number | null;
  },
  source: ChangeSource = "manual",
  opts: ChokeOptions = {},
): Promise<void> {
  const exec = opts.tx ?? db;
  const [acct] = await exec
    .select({
      typeId: socialAccounts.typeId,
      instagramUserId: socialAccounts.instagramUserId,
      imageSha256: socialAccounts.imageSha256,
    })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, socialAccountId))
    .limit(1);
  if (acct) {
    const verdict = await isBannedImport({
      typeId: acct.typeId,
      platformUserId: acct.instagramUserId ?? null,
      username: (changes.username ?? existing.username) || null,
    });
    if (verdict.banned) return;
  }

  const profileFieldsChanged: string[] = [];
  const previousValues: Record<string, string | null> = {};

  if (changes.username !== undefined && changes.username !== existing.username) {
    profileFieldsChanged.push("username");
    previousValues.previousUsername = existing.username;
  }
  if (changes.nickname !== undefined && (changes.nickname ?? null) !== (existing.nickname ?? null)) {
    profileFieldsChanged.push("nickname");
    previousValues.previousNickname = existing.nickname ?? null;
  }
  if (changes.bio !== undefined && (changes.bio ?? null) !== (existing.bio ?? null)) {
    profileFieldsChanged.push("bio");
    previousValues.previousBio = existing.bio ?? null;
  }
  // "improved" keeps the url (same key, better bytes), so it is a change even though the urls match.
  if (
    changes.image !== undefined &&
    ((changes.image?.imageUrl ?? null) !== (existing.imageUrl ?? null) || changes.image?.imageChange === "improved")
  ) {
    profileFieldsChanged.push("image");
    previousValues.previousImageUrl = existing.imageUrl ?? null;
    previousValues.imageChange = changes.image?.imageChange ?? null;
  }
  if (changes.location !== undefined && (changes.location ?? null) !== (existing.location ?? null)) {
    profileFieldsChanged.push("location");
    previousValues.previousLocation = existing.location ?? null;
  }

  if (profileFieldsChanged.length === 0) return;

  const pushes = buildsCommit(opts);
  const write = async (tx: DbExec) => {
    const batchId = crypto.randomUUID();
    const [entry] = await tx
      .insert(socialAccountHistory)
      .values({
        socialAccountId,
        batchId,
        entryKind: "direct",
        changeSource: source,
        captureScope: "profile",
        followersAfter: existing.followersCount ?? 0,
        followingAfter: existing.followingCount ?? 0,
        origin: opts.origin ?? "local",
        profileFieldsChanged,
        ...previousValues,
      })
      .returning({ id: socialAccountHistory.id, detectedAt: socialAccountHistory.detectedAt });

    // A hand edit is the user's own change; nothing to tell them about.
    if (source !== "manual") {
      await recordProfileChangeEvents(tx, socialAccountId, {
        historyId: entry.id,
        bio: profileFieldsChanged.includes("bio") ? { previous: existing.bio ?? null, next: changes.bio ?? null } : undefined,
        image: profileFieldsChanged.includes("image")
          ? { previousUrl: existing.imageUrl ?? null, nextUrl: changes.image?.imageUrl ?? null, imageChange: changes.image?.imageChange }
          : undefined,
      });
    }

    if (changes.image?.sha256) {
      await tx.update(socialAccounts).set(imageShaColumns(changes.image)).where(eq(socialAccounts.id, socialAccountId));
    }
    if (!pushes) return;

    // Callers pass the fields they wrote (some pass more than the typed four, such as
    // accountUrl or isSimple); accountSetDraft only reads the shared ones.
    const { image, ...fields } = changes as typeof changes & Record<string, unknown>;
    const imageOp = imageOpFor(image, acct?.imageSha256);
    await enqueueAccountChanges(tx, {
      localId: socialAccountId,
      before: existing as Partial<SocialAccount>,
      after: fields as Partial<SocialAccount>,
      extraOps: [...checkedOps("profile"), ...(imageOp ? [imageOp] : [])],
      source: commitSource(source),
      observedAt: entry.detectedAt,
      batchId,
      historyId: entry.id,
    });
  };

  // With Centrifuge off this stays the single insert it always was. With it on, the journal row
  // and its outbox row commit together.
  if (opts.tx) await write(opts.tx);
  else if (pushes) await db.transaction((tx) => write(tx));
  else await write(db);
}
