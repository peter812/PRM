// Folding a duplicate account row into the one that has the history
// (account-merge-plan.md). The survivor keeps its id; the other row is
// treated as one more import into it and then deleted (or tombstoned when Centrifuge is enabled).
//
// Two steps, in this order so a failure between them loses nothing:
//   1. applySnapshot() gives the survivor the union of both follow lists —
//      the one writer of social_follows, the count columns and the journal,
//      so this lands in history exactly like a scrape would.
//   2. One transaction repoints everything else by id and deletes (or tombstones) the
//      duplicate. Its own edges cascade; they are already on the survivor.
import { eq, inArray, or, sql } from "drizzle-orm";
import type { StoredCommit } from "@centrifuge/protocol";
import { db } from "./db";
import {
  accountMerges,
  photos,
  socialAccountHistory,
  socialAccountPostTags,
  socialAccountPosts,
  socialAccounts,
  socialFollows,
  socialPostComments,
  type AiBackendNote,
  type SentNote,
  type SocialAccount,
} from "@shared/schema";
import { applySnapshot } from "./social-account-history";
import { mergeFaceGroups } from "./recognition";
import { centrifugeEnabled } from "./centrifuge/config";
import type { DbExec } from "./centrifuge/db-exec";
import { cfAccountId, isOnCentrifuge } from "./centrifuge/ids";
import { pushEditNow } from "./centrifuge/push-worker";

export type MergeCounts = { followers: number; following: number; posts: number };

export class CentrifugeConflictError extends Error {
  constructor(public head: StoredCommit) {
    super("Centrifuge conflict");
    this.name = "CentrifugeConflictError";
  }
}

export interface MovedRecords {
  historyIds: string[];
  observedViaHistoryIds: string[];
  networkChangeIds: string[];
  targetNetworkChangeIds: string[];
  postIds: string[];
  replacedPostIds: Array<[string, string]>;
  deletedPosts: Array<{
    post: Record<string, unknown>;
    tags: Array<Record<string, unknown>>;
    comments: Array<Record<string, unknown>>;
  }>;
  tagPostIds: string[];
  photoIds: string[];
  photoPrmLocations?: Array<{ id: string; prmLocation: string }>;
  peopleIds: string[];
  local: {
    ownerUuid: string | null;
    groupId: string | null;
    interestLevel: string;
    interestLevelManual: boolean;
    scanEveryDays: number | null;
    isStarred: boolean;
    noFace: boolean;
    skipStories: boolean;
    bannedActions: string[];
    aiBackendNotes: AiBackendNote[];
    personfaceUuid: string | null;
    centrifugeSubscribed: boolean;
    shareToCentrifuge: boolean;
  };
}

const parseIds = (json: string | null): string[] => {
  try {
    const v = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const mergeSentNotes = (a: SentNote[] | null | undefined, b: SentNote[] | null | undefined): SentNote[] => {
  const byId = new Map<string, SentNote>();
  for (const n of [...(a ?? []), ...(b ?? [])]) {
    const prev = byId.get(n.noteId);
    if (!prev) byId.set(n.noteId, { ...n, seenAt: [...(n.seenAt ?? [])].sort() });
    else byId.set(n.noteId, { ...prev, seenAt: [...new Set([...(prev.seenAt ?? []), ...(n.seenAt ?? [])])].sort() });
  }
  return [...byId.values()];
};

const mergeAiBackendNotes = (
  a: AiBackendNote[] | null | undefined,
  b: AiBackendNote[] | null | undefined,
  replacedPostId: Map<string, string>,
): AiBackendNote[] => {
  const out: AiBackendNote[] = [];
  const seen = new Set<string>();
  for (const raw of [...(a ?? []), ...(b ?? [])]) {
    const n: AiBackendNote =
      raw.source?.kind === "post_append" && replacedPostId.has(raw.source.postId)
        ? { ...raw, source: { ...raw.source, postId: replacedPostId.get(raw.source.postId)! } }
        : raw;
    const key = `${n.text}|${n.source?.kind === "post_append" ? `${n.source.postId}:${n.source.imageIndex}` : "manual"}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(n);
    }
  }
  return out;
};

/** Follows `merged_into` tombstones (with cycle guard) to return the surviving local account id. */
export async function resolveMerged(localId: string, exec: DbExec = db): Promise<string> {
  let current = localId;
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(current)) return current;
    visited.add(current);
    const [row] = await exec
      .select({ mergedInto: socialAccounts.mergedInto })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, current))
      .limit(1);
    if (!row?.mergedInto) return current;
    current = row.mergedInto;
  }
}

export async function mergeSocialAccounts(
  survivorId: string,
  duplicateId: string,
  opts?: { remote?: { mergeHash: string }; tx?: DbExec },
): Promise<MergeCounts> {
  if (survivorId === duplicateId) {
    throw new Error("Cannot merge an account into itself");
  }

  const cfActive = centrifugeEnabled();
  const exec = opts?.tx ?? db;
  let mergeCommitHash: string | null = opts?.remote?.mergeHash ?? null;

  // DECISION: The tombstone + merge-commit path runs only when CENTRIFUGE_ENABLED=true.
  // With Centrifuge disabled, mergeSocialAccounts behaves identically to before and deletes the duplicate row.
  if (cfActive && !opts?.remote) {
    const [survOnCf, dupOnCf] = await Promise.all([
      isOnCentrifuge(survivorId, exec),
      isOnCentrifuge(duplicateId, exec),
    ]);

    if (survOnCf && dupOnCf) {
      const [survRow] = await exec
        .select({ head: socialAccounts.headCommitHash })
        .from(socialAccounts)
        .where(eq(socialAccounts.id, survivorId))
        .limit(1);
      const [dupRow] = await exec
        .select({ head: socialAccounts.headCommitHash })
        .from(socialAccounts)
        .where(eq(socialAccounts.id, duplicateId))
        .limit(1);
      const [cfSurv, cfDup] = await Promise.all([
        cfAccountId(survivorId, exec),
        cfAccountId(duplicateId, exec),
      ]);

      const result = await pushEditNow({
        entityType: "merge",
        entityId: cfSurv,
        localEntityId: survivorId,
        source: "merge",
        observedAt: new Date().toISOString(),
        expectedParentHash: survRow?.head ?? null,
        ops: [
          {
            op: "merge",
            from: cfDup,
            into: cfSurv,
            fromHead: dupRow?.head ?? "0".repeat(64),
          },
        ],
      });

      if (result.status === "conflict") {
        throw new CentrifugeConflictError(result.head);
      }
      if (result.status === "rejected") {
        throw new Error(`Centrifuge rejected merge: ${result.code}: ${result.message}`);
      }
      if (result.status === "accepted" || result.status === "duplicate") {
        mergeCommitHash = result.hash;
      }
    } else {
      // DECISION: Only one or neither account is on Centrifuge, so no merge commit is pushed;
      // the merge runs locally and the survivor's normal commits carry the merged data.
    }
  }

  const edges = await exec
    .select({ followerId: socialFollows.followerId, followedId: socialFollows.followedId })
    .from(socialFollows)
    .where(
      or(
        eq(socialFollows.followerId, survivorId),
        eq(socialFollows.followedId, survivorId),
        eq(socialFollows.followerId, duplicateId),
        eq(socialFollows.followedId, duplicateId),
      ),
    );
  const ours = new Set([survivorId, duplicateId]);
  const followerIds = [...new Set(edges.filter((e) => ours.has(e.followedId) && !ours.has(e.followerId)).map((e) => e.followerId))];
  const followingIds = [...new Set(edges.filter((e) => ours.has(e.followerId) && !ours.has(e.followedId)).map((e) => e.followedId))];

  const snapshotOrigin = opts?.remote || mergeCommitHash ? "remote" : "local";
  const entry = await applySnapshot({
    socialAccountId: survivorId,
    scope: "both",
    followerIds,
    followingIds,
    source: "manual",
    origin: snapshotOrigin,
    tx: opts?.tx,
  });

  const runTx = async (tx: DbExec): Promise<number> => {
    await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
    const rows = await tx
      .select()
      .from(socialAccounts)
      .where(or(eq(socialAccounts.id, survivorId), eq(socialAccounts.id, duplicateId)))
      .for("update");
    const survivor = rows.find((r) => r.id === survivorId);
    const duplicate = rows.find((r) => r.id === duplicateId);
    if (!survivor || !duplicate) throw new Error("Account to merge no longer exists");

    const duplicateSnapshot: SocialAccount = { ...duplicate };

    // Journal and change log: the duplicate's own entries, and mentions of it.
    const histRes = await tx.execute<{ id: string }>(
      sql`UPDATE social_account_history SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId} RETURNING id`,
    );
    const obsHistRes = await tx.execute<{ id: string }>(
      sql`UPDATE social_account_history SET observed_via_account_id = ${survivorId} WHERE observed_via_account_id = ${duplicateId} RETURNING id`,
    );
    const netRes = await tx.execute<{ id: string }>(
      sql`UPDATE social_network_changes SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId} RETURNING id`,
    );
    const targetNetRes = await tx.execute<{ id: string }>(
      sql`UPDATE social_network_changes SET target_account_id = ${survivorId} WHERE target_account_id = ${duplicateId} RETURNING id`,
    );

    // Posts: the same Instagram post scraped under both names is one post.
    // Before deleting the duplicate's copy `p`, move its tags, comments and unique photos onto the survivor's copy `q`.
    const dupPosts = (
      await tx.execute<{ p_id: string; q_id: string }>(sql`
        SELECT p.id AS p_id, (
          SELECT q.id FROM social_account_posts q
          WHERE q.social_account_id = ${survivorId} AND q.instagram_pk = p.instagram_pk
          ORDER BY q.created_at ASC, q.id ASC LIMIT 1
        ) AS q_id
        FROM social_account_posts p
        WHERE p.social_account_id = ${duplicateId} AND p.instagram_pk IS NOT NULL
          AND EXISTS (SELECT 1 FROM social_account_posts q WHERE q.social_account_id = ${survivorId} AND q.instagram_pk = p.instagram_pk)`)
    ).rows;
    const replacedPostId = new Map(dupPosts.map((r) => [r.p_id, r.q_id]));

    const deletedPosts: MovedRecords["deletedPosts"] = [];
    let postPhotoRows: Array<{ id: string; orig_prm_location: string }> = [];
    if (dupPosts.length > 0) {
      if (cfActive) {
        const pIds = dupPosts.map((r) => r.p_id);
        const postRows = await tx.select().from(socialAccountPosts).where(inArray(socialAccountPosts.id, pIds));
        const tagRows = await tx.select().from(socialAccountPostTags).where(inArray(socialAccountPostTags.postId, pIds));
        const commentRows = await tx.select().from(socialPostComments).where(inArray(socialPostComments.postId, pIds));
        for (const p of postRows) {
          deletedPosts.push({
            post: p as unknown as Record<string, unknown>,
            tags: tagRows.filter((t) => t.postId === p.id) as unknown as Array<Record<string, unknown>>,
            comments: commentRows.filter((c) => c.postId === p.id) as unknown as Array<Record<string, unknown>>,
          });
        }
      }

      const dupValues = sql.join(dupPosts.map((r) => sql`(${r.p_id}, ${r.q_id})`), sql`, `);
      const dupPIds = sql.join(dupPosts.map((r) => sql`${r.p_id}`), sql`, `);

      await tx.execute(sql`
        INSERT INTO social_account_post_tags (post_id, social_account_id, first_seen_at, last_seen_at, removed_seen_at)
        SELECT
          m.q_id,
          t.social_account_id,
          MIN(t.first_seen_at),
          MAX(t.last_seen_at),
          CASE WHEN bool_or(t.removed_seen_at IS NULL) THEN NULL ELSE MAX(t.removed_seen_at) END
        FROM social_account_post_tags t
        JOIN (VALUES ${dupValues}) AS m(p_id, q_id) ON t.post_id = m.p_id
        GROUP BY m.q_id, t.social_account_id
        ON CONFLICT (post_id, social_account_id) DO UPDATE SET
          first_seen_at = LEAST(social_account_post_tags.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(social_account_post_tags.last_seen_at, EXCLUDED.last_seen_at),
          removed_seen_at = CASE
            WHEN social_account_post_tags.removed_seen_at IS NULL OR EXCLUDED.removed_seen_at IS NULL THEN NULL
            ELSE GREATEST(social_account_post_tags.removed_seen_at, EXCLUDED.removed_seen_at)
          END
      `);

      await tx.execute(sql`
        UPDATE social_post_comments c SET post_id = m.q_id
        FROM (VALUES ${dupValues}) AS m(p_id, q_id)
        WHERE c.post_id = m.p_id
      `);

      const postPhotoRes = await tx.execute<{ id: string; orig_prm_location: string }>(sql`
        UPDATE photos p_ph SET prm_location = 'post:' || m.q_id
        FROM (VALUES ${dupValues}) AS m(p_id, q_id)
        WHERE p_ph.prm_location = 'post:' || m.p_id
          AND NOT EXISTS (
            SELECT 1 FROM photos q_ph
            WHERE q_ph.prm_location = 'post:' || m.q_id AND q_ph.location = p_ph.location AND q_ph.is_sub_image = p_ph.is_sub_image
          )
        RETURNING p_ph.id, ('post:' || m.p_id) AS orig_prm_location
      `);
      postPhotoRows = postPhotoRes.rows;

      await tx.execute(sql`
        DELETE FROM social_account_posts WHERE id IN (${dupPIds})
      `);
    }

    const movedPostsRes = await tx.execute<{ id: string }>(
      sql`UPDATE social_account_posts SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId} RETURNING id`,
    );

    await tx.execute(sql`
      UPDATE social_account_posts
      SET coauthor_account_ids = CASE
        WHEN social_account_id = ${survivorId} THEN coauthor_account_ids - ${duplicateId} - ${survivorId}
        ELSE (coauthor_account_ids - ${duplicateId} - ${survivorId}) || jsonb_build_array(${survivorId}::text)
      END
      WHERE coauthor_account_ids ? ${duplicateId} OR (social_account_id = ${survivorId} AND coauthor_account_ids ? ${survivorId})
    `);

    const tagRowsRes = await tx.execute<{ post_id: string }>(
      sql`SELECT post_id FROM social_account_post_tags WHERE social_account_id = ${duplicateId}`,
    );

    await tx.execute(sql`
      INSERT INTO social_account_post_tags (post_id, social_account_id, first_seen_at, last_seen_at, removed_seen_at)
      SELECT post_id, ${survivorId}, first_seen_at, last_seen_at, removed_seen_at
      FROM social_account_post_tags
      WHERE social_account_id = ${duplicateId}
      ON CONFLICT (post_id, social_account_id) DO UPDATE SET
        first_seen_at = LEAST(social_account_post_tags.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at = GREATEST(social_account_post_tags.last_seen_at, EXCLUDED.last_seen_at),
        removed_seen_at = CASE
          WHEN social_account_post_tags.removed_seen_at IS NULL OR EXCLUDED.removed_seen_at IS NULL THEN NULL
          ELSE GREATEST(social_account_post_tags.removed_seen_at, EXCLUDED.removed_seen_at)
        END
    `);
    await tx.execute(sql`DELETE FROM social_account_post_tags WHERE social_account_id = ${duplicateId}`);

    await tx.execute(sql`UPDATE tracking_jobs SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE image_task_groups SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE historical_account_summaries SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE social_profile_versions SET social_account_id = ${survivorId}, is_current = false WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE social_account_issues SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId} AND status <> 'open'`);
    await tx.execute(sql`
      UPDATE events SET social_account_ids = ARRAY(SELECT DISTINCT unnest(array_replace(social_account_ids, ${duplicateId}, ${survivorId})))
      WHERE ${duplicateId} = ANY(social_account_ids)
    `);

    await tx.execute(sql`
      UPDATE summary_jobs SET status = 'cancelled', completed_at = now() WHERE kind = 'account' AND target_id = ${duplicateId}
        AND status IN ('pending','running') AND EXISTS (SELECT 1 FROM summary_jobs j
          WHERE j.kind = 'account' AND j.target_id = ${survivorId} AND j.status IN ('pending','running'))
    `);
    await tx.execute(sql`UPDATE summary_jobs SET target_id = ${survivorId} WHERE kind = 'account' AND target_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE summary_jobs SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);

    await tx.execute(sql`
      UPDATE instagram_highlight_memberships m SET highlight_id = h2.id
      FROM instagram_highlights h, instagram_highlights h2
      WHERE m.highlight_id = h.id AND h.social_account_id = ${duplicateId}
        AND h2.social_account_id = ${survivorId} AND h2.instagram_id = h.instagram_id
        AND NOT (m.left_seen_at IS NULL AND EXISTS (SELECT 1 FROM instagram_highlight_memberships o
          WHERE o.highlight_id = h2.id AND o.story_pk = m.story_pk AND o.left_seen_at IS NULL))
    `);
    await tx.execute(sql`
      UPDATE instagram_highlights h SET social_account_id = ${survivorId} WHERE h.social_account_id = ${duplicateId}
        AND NOT EXISTS (SELECT 1 FROM instagram_highlights o WHERE o.social_account_id = ${survivorId} AND o.instagram_id = h.instagram_id)
    `);

    await tx.execute(sql`
      UPDATE osint_scans SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}
        AND NOT (status IN ('pending','running') AND EXISTS (SELECT 1 FROM osint_scans o
          WHERE o.social_account_id = ${survivorId} AND o.tool = osint_scans.tool AND o.target = osint_scans.target
            AND o.status IN ('pending','running')))
    `);
    await tx.execute(sql`UPDATE conversations SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE messages SET sender_social_account_id = ${survivorId} WHERE sender_social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE message_recipients SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE conversation_participants SET social_account_id = ${survivorId} WHERE social_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE groups SET center_account_id = ${survivorId} WHERE center_account_id = ${duplicateId}`);
    await tx.execute(sql`UPDATE daily_note_involved_parties SET ref_id = ${survivorId} WHERE party_type = 'social_account' AND ref_id = ${duplicateId}`);
    const peopleRes = await tx.execute<{ id: string }>(sql`
      UPDATE people SET social_account_uuids = ARRAY(SELECT DISTINCT unnest(array_replace(social_account_uuids, ${duplicateId}, ${survivorId})))
      WHERE ${duplicateId} = ANY(social_account_uuids)
      RETURNING id
    `);
    await tx.execute(sql`
      UPDATE insights SET applicable_social_account_ids = ARRAY(SELECT DISTINCT unnest(array_replace(applicable_social_account_ids, ${duplicateId}, ${survivorId})))
      WHERE ${duplicateId} = ANY(applicable_social_account_ids)
    `);
    const photoRes1 = await tx.execute<{ id: string }>(
      sql`UPDATE photos SET prm_location = 'profile_image:' || ${survivorId} WHERE prm_location = 'profile_image:' || ${duplicateId} RETURNING id`,
    );
    const photoRes2 = await tx.execute<{ id: string }>(
      sql`UPDATE photos SET prm_location = 'social_profile_image:' || ${survivorId} WHERE prm_location = 'social_profile_image:' || ${duplicateId} RETURNING id`,
    );
    await tx.execute(sql`
      INSERT INTO face_cluster_rejections (face_id, identity_id, created_at)
      SELECT face_id, ${survivorId}, created_at FROM face_cluster_rejections WHERE identity_id = ${duplicateId}
      ON CONFLICT (face_id, identity_id) DO NOTHING
    `);
    await tx.execute(sql`DELETE FROM face_cluster_rejections WHERE identity_id = ${duplicateId}`);

    // When both accounts have a face group, merge duplicate's faces into survivor's group and update photos.facial_ids.
    if (survivor.personfaceUuid && duplicate.personfaceUuid) {
      await mergeFaceGroups(survivor.personfaceUuid, duplicate.personfaceUuid, tx);
    }

    const remap = (ids: string[]) => ids.map((id) => replacedPostId.get(id) ?? id);
    const union = (a: string | null, b: string | null) => JSON.stringify([...new Set([...remap(parseIds(a)), ...remap(parseIds(b))])]);
    await tx
      .update(socialAccounts)
      .set({
        ownerUuid: survivor.ownerUuid ?? duplicate.ownerUuid,
        personfaceUuid: survivor.personfaceUuid ?? duplicate.personfaceUuid,
        currentPosts: union(survivor.currentPosts, duplicate.currentPosts),
        deletedPosts: union(survivor.deletedPosts, duplicate.deletedPosts),
        sentNotes: mergeSentNotes(survivor.sentNotes, duplicate.sentNotes),
        aiBackendNotes: mergeAiBackendNotes(survivor.aiBackendNotes, duplicate.aiBackendNotes, replacedPostId),
      })
      .where(eq(socialAccounts.id, survivorId));

    // The duplicate's edges cascade away with it (or are deleted below when tombstoning).
    // Step 1 already counted each of them once on the survivor's side, so the neighbours'
    // denormalized counts come back down by the edge they are about to lose.
    await tx.execute(sql`
      UPDATE social_accounts SET following_count = following_count - 1
      WHERE id IN (SELECT follower_id FROM social_follows WHERE followed_id = ${duplicateId} AND follower_id <> ${survivorId})
    `);
    await tx.execute(sql`
      UPDATE social_accounts SET followers_count = followers_count - 1
      WHERE id IN (SELECT followed_id FROM social_follows WHERE follower_id = ${duplicateId} AND followed_id <> ${survivorId})
    `);

    if (cfActive) {
      const movedRecord: MovedRecords = {
        historyIds: histRes.rows.map((r) => r.id),
        observedViaHistoryIds: obsHistRes.rows.map((r) => r.id),
        networkChangeIds: netRes.rows.map((r) => r.id),
        targetNetworkChangeIds: targetNetRes.rows.map((r) => r.id),
        postIds: movedPostsRes.rows.map((r) => r.id),
        replacedPostIds: dupPosts.map((r) => [r.p_id, r.q_id]),
        deletedPosts,
        tagPostIds: tagRowsRes.rows.map((r) => r.post_id),
        photoIds: [...photoRes1.rows, ...photoRes2.rows].map((r) => r.id),
        photoPrmLocations: [
          ...postPhotoRows.map((r) => ({ id: r.id, prmLocation: r.orig_prm_location })),
          ...photoRes1.rows.map((r) => ({ id: r.id, prmLocation: `profile_image:${duplicateId}` })),
          ...photoRes2.rows.map((r) => ({ id: r.id, prmLocation: `social_profile_image:${duplicateId}` })),
        ],
        peopleIds: peopleRes.rows.map((r) => r.id),
        local: {
          ownerUuid: duplicate.ownerUuid,
          groupId: duplicate.groupId,
          interestLevel: duplicate.interestLevel,
          interestLevelManual: duplicate.interestLevelManual,
          scanEveryDays: duplicate.scanEveryDays,
          isStarred: duplicate.isStarred,
          noFace: duplicate.noFace,
          skipStories: duplicate.skipStories,
          bannedActions: duplicate.bannedActions,
          aiBackendNotes: duplicate.aiBackendNotes,
          personfaceUuid: duplicate.personfaceUuid,
          centrifugeSubscribed: duplicate.centrifugeSubscribed,
          shareToCentrifuge: duplicate.shareToCentrifuge,
        },
      };

      await tx.insert(accountMerges).values({
        survivorId,
        duplicateId,
        mergeCommitHash,
        duplicateSnapshot,
        moved: movedRecord,
        origin: opts?.remote ? "remote" : "local",
      });

      await tx.execute(sql`DELETE FROM social_follows WHERE follower_id = ${duplicateId} OR followed_id = ${duplicateId}`);
      await tx
        .update(socialAccounts)
        .set({ mergedInto: survivorId, mergedAt: new Date() })
        .where(eq(socialAccounts.id, duplicateId));
    } else {
      await tx.execute(sql`DELETE FROM social_accounts WHERE id = ${duplicateId}`);
    }

    return movedPostsRes.rows.length;
  };

  const posts = opts?.tx ? await runTx(opts.tx) : await db.transaction(runTx);

  return { followers: entry.followersAdded, following: entry.followingAdded, posts };
}

/**
 * Restores a tombstoned duplicate account from `account_merges`.
 */
export async function unmergeSocialAccounts(
  mergeId: string,
  _unmergeCommit: StoredCommit,
  adminUsername = "admin",
  txArg?: DbExec,
): Promise<void> {
  const run = async (tx: DbExec) => {
    const [mergeRow] = await tx
      .select()
      .from(accountMerges)
      .where(eq(accountMerges.id, mergeId))
      .limit(1);
    if (!mergeRow) throw new Error(`Merge record ${mergeId} not found`);

    const snap = mergeRow.duplicateSnapshot as Partial<SocialAccount>;
    const moved = mergeRow.moved as MovedRecords;
    const dupId = mergeRow.duplicateId;
    const survId = mergeRow.survivorId;

    await tx
      .update(socialAccounts)
      .set({
        mergedInto: null,
        mergedAt: null,
        username: snap.username ?? undefined,
        nickname: snap.nickname ?? null,
        bio: snap.bio ?? null,
        location: snap.location ?? null,
        accountUrl: snap.accountUrl ?? null,
        isPrivate: snap.isPrivate ?? null,
        instagramUserId: snap.instagramUserId ?? null,
        imageUrl: snap.imageUrl ?? null,
        imageSha256: snap.imageSha256 ?? null,
        imageQuality: snap.imageQuality ?? null,
        isHqImage: snap.isHqImage ?? false,
        isSimple: snap.isSimple ?? false,
        ownerUuid: moved.local?.ownerUuid ?? snap.ownerUuid ?? null,
        groupId: moved.local?.groupId ?? snap.groupId ?? null,
        interestLevel: moved.local?.interestLevel ?? snap.interestLevel ?? "none",
        interestLevelManual: moved.local?.interestLevelManual ?? snap.interestLevelManual ?? false,
        scanEveryDays: moved.local?.scanEveryDays ?? snap.scanEveryDays ?? null,
        isStarred: moved.local?.isStarred ?? snap.isStarred ?? false,
        noFace: moved.local?.noFace ?? snap.noFace ?? false,
        skipStories: moved.local?.skipStories ?? snap.skipStories ?? false,
        bannedActions: moved.local?.bannedActions ?? snap.bannedActions ?? [],
        aiBackendNotes: moved.local?.aiBackendNotes ?? snap.aiBackendNotes ?? [],
        personfaceUuid: moved.local?.personfaceUuid ?? snap.personfaceUuid ?? null,
        centrifugeSubscribed: moved.local?.centrifugeSubscribed ?? snap.centrifugeSubscribed ?? false,
        shareToCentrifuge: moved.local?.shareToCentrifuge ?? snap.shareToCentrifuge ?? false,
      })
      .where(eq(socialAccounts.id, dupId));

    const UNMERGE_CHUNK_SIZE = 5000;
    const chunkArray = <T>(items: readonly T[], size = UNMERGE_CHUNK_SIZE): T[][] => {
      const chunks: T[][] = [];
      for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
      }
      return chunks;
    };

    if (moved.historyIds?.length) {
      for (const chunk of chunkArray(moved.historyIds)) {
        await tx
          .update(socialAccountHistory)
          .set({ socialAccountId: dupId })
          .where(inArray(socialAccountHistory.id, chunk));
      }
    }
    if (moved.observedViaHistoryIds?.length) {
      for (const chunk of chunkArray(moved.observedViaHistoryIds)) {
        await tx
          .update(socialAccountHistory)
          .set({ observedViaAccountId: dupId })
          .where(inArray(socialAccountHistory.id, chunk));
      }
    }
    if (moved.networkChangeIds?.length) {
      for (const chunk of chunkArray(moved.networkChangeIds)) {
        const ids = sql.join(chunk.map((id) => sql`${id}`), sql`, `);
        await tx.execute(sql`UPDATE social_network_changes SET social_account_id = ${dupId} WHERE id IN (${ids})`);
      }
    }
    if (moved.targetNetworkChangeIds?.length) {
      for (const chunk of chunkArray(moved.targetNetworkChangeIds)) {
        const ids = sql.join(chunk.map((id) => sql`${id}`), sql`, `);
        await tx.execute(sql`UPDATE social_network_changes SET target_account_id = ${dupId} WHERE id IN (${ids})`);
      }
    }
    if (moved.postIds?.length) {
      for (const chunk of chunkArray(moved.postIds)) {
        await tx
          .update(socialAccountPosts)
          .set({ socialAccountId: dupId })
          .where(inArray(socialAccountPosts.id, chunk));
      }
    }
    if (moved.tagPostIds?.length) {
      for (const chunk of chunkArray(moved.tagPostIds)) {
        await tx
          .insert(socialAccountPostTags)
          .values(
            chunk.map((postId) => ({
              postId,
              socialAccountId: dupId,
            })),
          )
          .onConflictDoNothing();
      }
    }
    if (moved.photoPrmLocations?.length) {
      for (const chunk of chunkArray(moved.photoPrmLocations)) {
        const vals = sql.join(chunk.map((p) => sql`(${p.id}, ${p.prmLocation})`), sql`, `);
        await tx.execute(sql`
          UPDATE photos ph SET prm_location = v.prm_location
          FROM (VALUES ${vals}) AS v(id, prm_location)
          WHERE ph.id = v.id
        `);
      }
    } else if (moved.photoIds?.length) {
      for (const chunk of chunkArray(moved.photoIds)) {
        await tx
          .update(photos)
          .set({ prmLocation: `profile_image:${dupId}` })
          .where(inArray(photos.id, chunk));
      }
    }
    if (moved.peopleIds?.length) {
      for (const chunk of chunkArray(moved.peopleIds)) {
        const ids = sql.join(chunk.map((id) => sql`${id}`), sql`, `);
        await tx.execute(sql`
          UPDATE people
          SET social_account_uuids = array_append(array_remove(social_account_uuids, ${dupId}), ${dupId})
          WHERE id IN (${ids})
        `);
      }
    }

    const coerceDates = (obj: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        out[k] = typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) ? new Date(v) : v;
      }
      return out;
    };

    const dps = moved.deletedPosts ?? [];
    // ~31 columns per post: 1,000 rows stays under Postgres's 65,535 bind-parameter limit.
    for (const chunk of chunkArray(dps.map((dp) => coerceDates(dp.post)), 1000)) {
      await tx
        .insert(socialAccountPosts)
        .values(chunk as Array<typeof socialAccountPosts.$inferInsert>)
        .onConflictDoNothing({ target: socialAccountPosts.id });
    }
    for (const chunk of chunkArray(dps.flatMap((dp) => (dp.tags ?? []).map(coerceDates)))) {
      await tx
        .insert(socialAccountPostTags)
        .values(chunk as Array<typeof socialAccountPostTags.$inferInsert>)
        .onConflictDoNothing();
    }
    for (const chunk of chunkArray(dps.flatMap((dp) => (dp.comments ?? []).map(coerceDates)))) {
      await tx
        .insert(socialPostComments)
        .values(chunk as Array<typeof socialPostComments.$inferInsert>)
        // The merge moved this comment onto the survivor's post (instagram_comment_id is
        // globally unique): point it back at the restored post rather than skipping it.
        .onConflictDoUpdate({
          target: socialPostComments.instagramCommentId,
          set: { postId: sql`excluded.post_id` },
        });
    }

    // Face groups stay merged (PLAN §15.3).
    await tx
      .update(accountMerges)
      .set({
        undoneAt: new Date(),
        undoneByAdmin: adminUsername,
      })
      .where(eq(accountMerges.id, mergeId));

    void survId;
  };

  if (txArg) await run(txArg);
  else await db.transaction(run);
}
