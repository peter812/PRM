import { eq, sql } from "drizzle-orm";
import type { AccountSnapshot, MergeResponse, StoredCommit } from "@centrifuge/protocol";
import {
  accountMerges,
  instagramHighlights,
  socialAccountPosts,
  socialAccounts,
} from "@shared/schema";
import { mergeSocialAccounts, unmergeSocialAccounts } from "../account-merge";
import { applySnapshot } from "./apply-snapshot";
import { raiseBannedMergedEvent, raiseUnmergeEvent } from "./cf-events";
import type { DbExec } from "./db-exec";
import { localHighlightId, localPostId } from "./ids";
import { matchAccount, resolveReference } from "./match";

export async function applyRemoteMerge(
  tx: DbExec,
  c: StoredCommit,
  /** Fetched by the pull worker before `tx` opened, when `into` had no local row (no HTTP inside a transaction). */
  prefetchedIntoSnapshot?: AccountSnapshot | null,
): Promise<void> {
  const mergeOp = c.ops.find((o) => o.op === "merge");
  if (!mergeOp || mergeOp.op !== "merge") return;

  const { from, into } = mergeOp;
  const localA = await matchAccount(tx, from);
  let localB = await matchAccount(tx, into);

  if (!localA && !localB) return;
  if (!localA && localB) return;
  if (!localA) return;

  const [rowA] = await tx
    .select({ bannedAt: socialAccounts.bannedAt })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localA))
    .limit(1);

  if (rowA?.bannedAt) {
    await raiseBannedMergedEvent({
      bannedAccountId: localA,
      survivorAccountId: localB ?? into,
    });
    return;
  }

  if (!localB) {
    if (!prefetchedIntoSnapshot) throw new Error(`no prefetched snapshot for merge target ${into}`);
    localB = await applySnapshot(tx, prefetchedIntoSnapshot);
    await tx
      .update(socialAccounts)
      .set({ centrifugeSubscribed: true })
      .where(eq(socialAccounts.id, localB));
  }

  await mergeSocialAccounts(localB, localA, { remote: { mergeHash: c.hash }, tx });
}

export interface PrefetchedUnmergeData {
  mergeRes: MergeResponse;
  snapA: AccountSnapshot | null;
  snapB: AccountSnapshot | null;
}

export async function applyRemoteUnmerge(
  tx: DbExec,
  c: StoredCommit,
  toSubscribe: string[] | undefined,
  /** Merge manifest and both snapshots, fetched by the pull worker before `tx` opened. */
  prefetched: PrefetchedUnmergeData,
): Promise<void> {
  const unmergeOp = c.ops.find((o) => o.op === "unmerge");
  if (!unmergeOp || unmergeOp.op !== "unmerge") return;

  const { mergeHash } = unmergeOp;
  const { mergeRes } = prefetched;

  const adminUsername = mergeRes.merge.undoneByAdmin ?? "admin";
  const intoCfId = mergeRes.merge.intoId;

  const [existingMerge] = await tx
    .select({ id: accountMerges.id, duplicateId: accountMerges.duplicateId, survivorId: accountMerges.survivorId })
    .from(accountMerges)
    .where(eq(accountMerges.mergeCommitHash, mergeHash))
    .limit(1);

  let localA: string;
  let localB: string | null;

  if (existingMerge) {
    await unmergeSocialAccounts(existingMerge.id, c, adminUsername, tx);
    localA = existingMerge.duplicateId;
    localB = existingMerge.survivorId;
  } else {
    const { manifest } = mergeRes;
    localA = await applySnapshot(
      tx,
      {
        account: manifest.fromSnapshot,
        headHash: manifest.fromHeadHash,
        images: [],
        analysis: [],
        followersCount: manifest.edges.followers.length,
        followingCount: manifest.edges.following.length,
      },
      { force: true },
    );
    localB = await matchAccount(tx, intoCfId);

    for (const postCfId of manifest.postIds) {
      const pId = await localPostId(postCfId, tx);
      if (pId) {
        await tx
          .update(socialAccountPosts)
          .set({ socialAccountId: localA })
          .where(eq(socialAccountPosts.id, pId));
      }
    }

    for (const hlCfId of manifest.highlightIds) {
      const hId = await localHighlightId(hlCfId, tx);
      if (hId) {
        await tx
          .update(instagramHighlights)
          .set({ socialAccountId: localA })
          .where(eq(instagramHighlights.id, hId));
      }
    }

    if (localB) {
      if (manifest.edges.followers.length > 0) {
        const followerLocalIds: string[] = [];
        for (const fCfId of manifest.edges.followers) {
          followerLocalIds.push(await resolveReference(tx, fCfId));
        }
        const idList = sql.join(followerLocalIds.map((id) => sql`${id}`), sql`, `);
        await tx.execute(
          sql`DELETE FROM social_follows sf WHERE sf.followed_id = ${localB} AND sf.follower_id IN (${idList}) AND EXISTS (SELECT 1 FROM social_follows existing WHERE existing.follower_id = sf.follower_id AND existing.followed_id = ${localA})`,
        );
        await tx.execute(
          sql`UPDATE social_follows SET followed_id = ${localA} WHERE followed_id = ${localB} AND follower_id IN (${idList})`,
        );
      }
      if (manifest.edges.following.length > 0) {
        const followingLocalIds: string[] = [];
        for (const fCfId of manifest.edges.following) {
          followingLocalIds.push(await resolveReference(tx, fCfId));
        }
        const idList = sql.join(followingLocalIds.map((id) => sql`${id}`), sql`, `);
        await tx.execute(
          sql`DELETE FROM social_follows sf WHERE sf.follower_id = ${localB} AND sf.followed_id IN (${idList}) AND EXISTS (SELECT 1 FROM social_follows existing WHERE existing.follower_id = ${localA} AND existing.followed_id = sf.followed_id)`,
        );
        await tx.execute(
          sql`UPDATE social_follows SET follower_id = ${localA} WHERE follower_id = ${localB} AND followed_id IN (${idList})`,
        );
      }
      // When A is in its own edge list, the moves above leave an (A, A) self-follow.
      await tx.execute(sql`DELETE FROM social_follows WHERE follower_id = ${localA} AND followed_id = ${localA}`);
    }
  }

  // Refresh both accounts from Centrifuge so both match Centrifuge.
  if (prefetched.snapA) await applySnapshot(tx, prefetched.snapA, { force: true });
  if (prefetched.snapB) await applySnapshot(tx, prefetched.snapB, { force: true });

  await raiseUnmergeEvent({
    accountIds: [localA, localB ?? intoCfId],
    adminUsername,
    mergeHash,
  });

  const [rowA] = await tx
    .select({ centrifugeSubscribed: socialAccounts.centrifugeSubscribed })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localA))
    .limit(1);
  if (rowA && !rowA.centrifugeSubscribed && toSubscribe) {
    toSubscribe.push(localA);
  }
}

