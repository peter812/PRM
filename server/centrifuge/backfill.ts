// Pulls the history Centrifuge already holds for an account PRM is following: every post and story, the
// highlights, and the account's whole history: every capture other instances made of its profile, followers,
// following and posts. Pull-side only: nothing here writes the outbox, so a backfill never
// pushes another instance's history back to Centrifuge.
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import {
  accountCommitsResponseSchema,
  highlightsResponseSchema,
  postsPageResponseSchema,
  type AccountCommitsResponse,
  type HighlightsResponse,
  type PostsPageResponse,
  type StoredCommit,
} from "@centrifuge/protocol";
import { socialAccountHistory, socialAccountPosts, socialAccounts, type SocialAccountHistoryDelta } from "@shared/schema";
import { db } from "../db";
import { getCentrifugeConfig } from "./config";
import type { DbExec } from "./db-exec";
import {
  accountPatch,
  batchKey,
  combinePatch,
  followPatch,
  mergeHistoryRow,
  observedTime,
  postPatch,
  type HistoryPatch,
  type Known,
} from "./history-rows";
import { queueMediaCopy } from "./media-jobs";
import { applyHighlightSnapshots, applyPostSnapshots } from "./posts-apply";
import { cfRequest } from "./transport";

const COMMITS_PAGE = 500;

export interface BackfillResult {
  postPages: number;
  highlights: number;
  historyRows: number;
}

/** Posts (every kind, stories included) and highlights. applyPostSnapshots diffs, so a re-run is cheap. */
export async function backfillPostsAndHighlights(
  centrifugeId: string,
  localId: string,
): Promise<{ postPages: number; highlights: number }> {
  let postPages = 0;
  let cursor: string | undefined;
  do {
    const page = await cfRequest<PostsPageResponse>(
      "GET",
      `/v1/accounts/${encodeURIComponent(centrifugeId)}/posts`,
      {
        query: cursor ? { cursor } : undefined,
        schema: postsPageResponseSchema as unknown as z.ZodType<PostsPageResponse>,
      },
    );
    await db.transaction((tx) => applyPostSnapshots(tx, page, localId));
    postPages++;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  const highlights = await cfRequest<HighlightsResponse>(
    "GET",
    `/v1/accounts/${encodeURIComponent(centrifugeId)}/highlights`,
    { schema: highlightsResponseSchema as unknown as z.ZodType<HighlightsResponse> },
  );
  await db.transaction((tx) => applyHighlightSnapshots(tx, highlights, localId));

  return { postPages, highlights: highlights.highlights.length };
}

/** Commit kinds that make history rows. */
const HISTORY_TYPES = new Set(["social_account", "follow_batch", "post"]);

async function fetchAccountCommits(centrifugeId: string): Promise<StoredCommit[]> {
  const out: StoredCommit[] = [];
  let cursor: string | undefined;
  do {
    const page = await cfRequest<AccountCommitsResponse>(
      "GET",
      `/v1/accounts/${encodeURIComponent(centrifugeId)}/commits`,
      {
        query: { limit: COMMITS_PAGE, includeAnalysis: false, ...(cursor ? { cursor } : {}) },
        schema: accountCommitsResponseSchema as unknown as z.ZodType<AccountCommitsResponse>,
      },
    );
    for (const c of page.items) if (HISTORY_TYPES.has(c.entityType)) out.push(c);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

/** Local ids for Centrifuge ids, in bulk; ids PRM doesn't hold stay out. */
async function localIds(
  tx: DbExec,
  table: typeof socialAccounts | typeof socialAccountPosts,
  cfIds: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(cfIds)];
  for (let i = 0; i < unique.length; i += 500) {
    const rows = await tx
      .select({ id: table.id, cf: table.centrifugeId })
      .from(table)
      .where(inArray(table.centrifugeId, unique.slice(i, i + 500)));
    for (const r of rows) if (r.cf) out.set(r.cf, r.id);
  }
  return out;
}

const ENTITY_ORDER: Record<string, number> = { social_account: 0, follow_batch: 1, post: 2 };

/** Commits grouped by batch, oldest batch first; the account commit leads its batch. */
function groupBatches(commits: StoredCommit[]): StoredCommit[][] {
  const sorted = [...commits].sort((a, b) => observedTime(a).getTime() - observedTime(b).getTime() || a.seq - b.seq);
  const batches = new Map<string, StoredCommit[]>();
  for (const c of sorted) {
    const key = batchKey(c);
    const list = batches.get(key);
    if (list) list.push(c);
    else batches.set(key, [c]);
  }
  return [...batches.values()].map((b) =>
    b.sort((x, y) => ENTITY_ORDER[x.entityType] - ENTITY_ORDER[y.entityType] || x.seq - y.seq),
  );
}

const setsField = (c: StoredCommit, field: string) => c.ops.some((o) => o.op === "set" && o.field === field);
const asCount = (v: unknown) => (typeof v === "number" ? v : 0);

/** Moves a count by a follow batch's adds and removes. */
const moved = (n: unknown, added: string[] | undefined, lost: string[] | undefined) =>
  asCount(n) + (added?.length ?? 0) - (lost?.length ?? 0);

/**
 * Neighbour rows for a replayed follow batch, as applySnapshot writes them for a live one: each local
 * account it added or removed gets a row under the batch's id. Counts are today's; the moves are the batch's.
 */
async function writeNeighbourRows(
  tx: DbExec,
  ownerId: string,
  p: HistoryPatch,
  local: Set<string>,
): Promise<void> {
  const move = new Map<string, { followers: number; following: number }>();
  const bump = (ids: string[] | undefined, k: "followers" | "following", by: number) => {
    for (const id of ids ?? []) {
      if (!local.has(id)) continue;
      const m = move.get(id) ?? { followers: 0, following: 0 };
      m[k] += by;
      move.set(id, m);
    }
  };
  // Gaining a follower means that follower gained a following, and vice versa.
  bump(p.delta.followersAdded, "following", 1);
  bump(p.delta.followersLost, "following", -1);
  bump(p.delta.followingAdded, "followers", 1);
  bump(p.delta.followingLost, "followers", -1);
  const ids = [...move.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const counts = await tx
      .select({ id: socialAccounts.id, followers: socialAccounts.followersCount, following: socialAccounts.followingCount })
      .from(socialAccounts)
      .where(inArray(socialAccounts.id, ids.slice(i, i + 500)));
    if (!counts.length) continue;
    await tx.insert(socialAccountHistory).values(
      counts.map((n) => {
        const m = move.get(n.id)!;
        return {
          socialAccountId: n.id,
          batchId: p.key,
          entryKind: "neighbour",
          origin: "remote",
          changeSource: p.lead.source,
          captureScope: "none",
          observedViaAccountId: ownerId,
          detectedAt: p.detectedAt,
          followersAfter: n.followers,
          followersAdded: Math.max(m.followers, 0),
          followersLost: Math.max(-m.followers, 0),
          followingAfter: n.following,
          followingAdded: Math.max(m.following, 0),
          followingLost: Math.max(-m.following, 0),
        };
      }),
    );
  }
}

/**
 * Replays every commit Centrifuge holds for the account into history rows, one per batch: the same rows the
 * live pull writes (history-rows.ts). Batches this PRM authored are already its own local rows, and batches
 * that already have a pulled row are left alone, so a re-run writes only what is missing. Both still advance
 * the replayed state, so later batches see the right previous values. Rows the first backfill invented (a
 * closing row with no commit behind it) are deleted. Returns the rows written.
 */
export async function backfillHistory(centrifugeId: string, localId: string): Promise<number> {
  const commits = await fetchAccountCommits(centrifugeId);
  const myUuid = getCentrifugeConfig().instanceUuid;
  const toCopy: Array<{ sha256: string; historyId: string }> = [];

  const written = await db.transaction(async (tx) => {
    await tx
      .delete(socialAccountHistory)
      .where(
        and(
          eq(socialAccountHistory.socialAccountId, localId),
          eq(socialAccountHistory.changeSource, "centrifuge-backfill"),
          isNull(socialAccountHistory.commitHash),
        ),
      );

    const presentRows = await tx
      .select({ batchId: socialAccountHistory.batchId })
      .from(socialAccountHistory)
      .where(
        and(
          eq(socialAccountHistory.socialAccountId, localId),
          eq(socialAccountHistory.origin, "remote"),
          ne(socialAccountHistory.entryKind, "neighbour"),
        ),
      );
    const present = new Set(presentRows.map((r) => r.batchId));

    const followCfIds = commits.flatMap((c) =>
      c.entityType === "follow_batch" ? c.ops.flatMap((o) => (o.op === "add" || o.op === "remove" ? o.ids : [])) : [],
    );
    const accountIds = await localIds(tx, socialAccounts, followCfIds);
    const postCfIds = commits.filter((c) => c.entityType === "post").map((c) => c.entityId);
    const postIds = await localIds(tx, socialAccountPosts, postCfIds);
    const localAccounts = new Set(accountIds.values());

    const known: Known = {};
    let count = 0;
    for (const batch of groupBatches(commits)) {
      let patch: HistoryPatch | null = null;
      const add = (p: HistoryPatch) => {
        patch = patch ? combinePatch(patch, p) : p;
      };
      // The batch's account commit carries the counts after it; older batches only have the follow moves.
      const countsSet = { followers: false, following: false };
      for (const c of batch) {
        if (c.entityType === "social_account") {
          countsSet.followers ||= setsField(c, "followers_count");
          countsSet.following ||= setsField(c, "following_count");
          add(accountPatch(c, known));
        } else if (c.entityType === "follow_batch") {
          const delta: Required<Pick<SocialAccountHistoryDelta, "followersAdded" | "followersLost" | "followingAdded" | "followingLost">> = {
            followersAdded: [],
            followersLost: [],
            followingAdded: [],
            followingLost: [],
          };
          for (const op of c.ops) {
            if ((op.op !== "add" && op.op !== "remove") || (op.field !== "followers" && op.field !== "following")) continue;
            const k = `${op.field}${op.op === "add" ? "Added" : "Lost"}` as keyof typeof delta;
            // An account PRM doesn't hold keeps its Centrifuge id, so the counts stay right.
            delta[k].push(...op.ids.map((id) => accountIds.get(id) ?? id));
          }
          if (!countsSet.followers) known.followers_count = moved(known.followers_count, delta.followersAdded, delta.followersLost);
          if (!countsSet.following) known.following_count = moved(known.following_count, delta.followingAdded, delta.followingLost);
          add(followPatch(c, delta, { followers: asCount(known.followers_count), following: asCount(known.following_count) }));
        } else {
          const id = postIds.get(c.entityId) ?? c.entityId;
          const deleted = c.ops.some((o) => o.op === "set" && o.field === "is_deleted" && o.to === true);
          const posts = { added: c.parentHash === null ? [id] : [], deleted: deleted ? [id] : [] };
          add(postPatch(c, posts, { followers: asCount(known.followers_count), following: asCount(known.following_count) }));
        }
      }
      const p = patch as HistoryPatch | null;
      if (!p || present.has(p.key) || batch.every((c) => c.authorInstance === myUuid)) continue;

      const row = await mergeHistoryRow(tx, localId, p);
      if (!row) continue;
      present.add(p.key);
      count++;
      if (row.imageCopy) toCopy.push(row.imageCopy);
      // A row folded from an older pull keeps the neighbour rows that pull wrote.
      if (!row.folded && row.entryKind === "direct" && !row.isInitialCapture) {
        await writeNeighbourRows(tx, localId, p, localAccounts);
      }
    }
    return count;
  });

  for (const { sha256, historyId } of toCopy) {
    await queueMediaCopy({ sha256, target: { kind: "account_image", accountId: localId, isCurrent: false, historyId } });
  }
  return written;
}

/** Everything Centrifuge holds for the account: posts, highlights and the whole history. */
export async function backfillAccount(centrifugeId: string, localId: string): Promise<BackfillResult> {
  const { postPages, highlights } = await backfillPostsAndHighlights(centrifugeId, localId);
  const historyRows = await backfillHistory(centrifugeId, localId);
  return { postPages, highlights, historyRows };
}

/** Accounts a backfill step walks: followed in Centrifuge, ordered by local id so a cursor can resume. */
export async function backfillCandidates(
  afterId: string | null,
  limit: number,
): Promise<Array<{ id: string; centrifugeId: string }>> {
  const rows = await db
    .select({ id: socialAccounts.id, centrifugeId: socialAccounts.centrifugeId })
    .from(socialAccounts)
    .where(
      and(
        eq(socialAccounts.centrifugeSubscribed, true),
        isNotNull(socialAccounts.centrifugeId),
        afterId ? gt(socialAccounts.id, afterId) : undefined,
      ),
    )
    .orderBy(asc(socialAccounts.id))
    .limit(limit);
  return rows.filter((r): r is { id: string; centrifugeId: string } => r.centrifugeId !== null);
}
