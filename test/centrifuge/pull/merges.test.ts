import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  accountMerges,
  centrifugeOutbox,
  events,
  socialAccountPosts,
  socialAccountPostTags,
  socialAccounts,
} from "@shared/schema";
import { db } from "../../../server/db";
import { CentrifugeConflictError, mergeSocialAccounts, resolveMerged } from "../../../server/account-merge";
import { CF_EVENT_TYPES } from "../../../server/centrifuge/cf-events";
import { resetCentrifugeConfigForTests } from "../../../server/centrifuge/config";
import { pullNow, resetPullWorkerForTests } from "../../../server/centrifuge/pull-worker";
import { clearKeyCache } from "../../../server/centrifuge/verify";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, insertPost, resetDb } from "../../helpers/db";
import { startFakeAndConfigure } from "../../helpers/fake";

describe("pull: merges and unmerges", () => {
  let fake: FakeCentrifuge | null = null;

  beforeEach(async () => {
    await resetDb();
    clearKeyCache();
    resetPullWorkerForTests();
    fake = await startFakeAndConfigure();
  });

  afterEach(async () => {
    resetPullWorkerForTests();
    clearKeyCache();
    process.env.CENTRIFUGE_ENABLED = "true";
    resetCentrifugeConfigForTests();
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it("local merge with Centrifuge off deletes duplicate as before and creates no outbox/merge rows", async () => {
    process.env.CENTRIFUGE_ENABLED = "false";
    resetCentrifugeConfigForTests();

    const surv = await insertAccount({ username: "surv_off" });
    const dup = await insertAccount({ username: "dup_off" });
    await insertPost({ socialAccountId: dup.id, instagramPk: "pk_1" });

    const counts = await mergeSocialAccounts(surv.id, dup.id);
    expect(counts.posts).toBe(1);

    const [dupRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, dup.id));
    expect(dupRow).toBeUndefined();
    expect(await db.select().from(accountMerges)).toHaveLength(0);
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
  });

  it("local merge with both on Centrifuge pushes merge commit, tombstones A, and records account_merges", async () => {
    const f = fake!;
    const surv = await insertAccount({ username: "surv_on", centrifugeId: randomUUID(), headCommitHash: null });
    const dup = await insertAccount({ username: "dup_on", centrifugeId: randomUUID(), headCommitHash: null });
    await db.update(socialAccounts).set({ centrifugeId: surv.id }).where(eq(socialAccounts.id, surv.id));
    await db.update(socialAccounts).set({ centrifugeId: dup.id }).where(eq(socialAccounts.id, dup.id));

    await insertPost({ socialAccountId: surv.id, instagramPk: "shared_pk" });
    await insertPost({ socialAccountId: dup.id, instagramPk: "shared_pk" });
    await insertPost({ socialAccountId: dup.id, instagramPk: "unique_dup_pk" });

    const counts = await mergeSocialAccounts(surv.id, dup.id);
    expect(counts.posts).toBe(1);

    // Fake received the merge commit
    const mergeCommits = f.commits.filter((c) => c.entityType === "merge");
    expect(mergeCommits).toHaveLength(1);

    const [dupRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, dup.id));
    expect(dupRow).toBeDefined();
    expect(dupRow.mergedInto).toBe(surv.id);
    expect(dupRow.mergedAt).not.toBeNull();
    expect(await resolveMerged(dup.id)).toBe(surv.id);

    const merges = await db.select().from(accountMerges);
    expect(merges).toHaveLength(1);
    expect(merges[0].origin).toBe("local");
    expect(merges[0].mergeCommitHash).toBe(mergeCommits[0].hash);
    const moved = merges[0].moved as { postIds: string[]; deletedPosts: unknown[] };
    expect(moved.postIds).toHaveLength(1);
    expect(moved.deletedPosts).toHaveLength(1);
  });

  it("local merge with stale head throws CentrifugeConflictError and leaves accounts unchanged", async () => {
    const f = fake!;
    const surv = await insertAccount({ username: "surv_conf", headCommitHash: "d".repeat(64) });
    const dup = await insertAccount({ username: "dup_conf", headCommitHash: "e".repeat(64) });
    await db.update(socialAccounts).set({ centrifugeId: surv.id }).where(eq(socialAccounts.id, surv.id));
    await db.update(socialAccounts).set({ centrifugeId: dup.id }).where(eq(socialAccounts.id, dup.id));

    f.scriptPush([{ status: "conflict" }]);

    await expect(mergeSocialAccounts(surv.id, dup.id)).rejects.toBeInstanceOf(CentrifugeConflictError);

    const [dupRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, dup.id));
    expect(dupRow.mergedInto).toBeNull();
    expect(await db.select().from(accountMerges)).toHaveLength(0);
  });

  it("remote merge of both local accounts merges locally without pushing a commit; banned account raises Event instead", async () => {
    const f = fake!;
    const surv = await insertAccount({ username: "r_surv" });
    const dup = await insertAccount({ username: "r_dup" });
    await db.update(socialAccounts).set({ centrifugeId: surv.id }).where(eq(socialAccounts.id, surv.id));
    await db.update(socialAccounts).set({ centrifugeId: dup.id }).where(eq(socialAccounts.id, dup.id));

    const now = new Date().toISOString();
    f.injectRemote({
      parentHash: null,
      entityType: "merge",
      entityId: surv.id,
      source: "merge",
      observedAt: now,
      createdAt: now,
      ops: [{ op: "merge", from: dup.id, into: surv.id, fromHead: "0".repeat(64) }],
    });

    // Also test banned account merge
    const bannedDup = await insertAccount({ username: "r_banned", bannedAt: new Date() });
    await db.update(socialAccounts).set({ centrifugeId: bannedDup.id }).where(eq(socialAccounts.id, bannedDup.id));
    f.injectRemote({
      parentHash: null,
      entityType: "merge",
      entityId: surv.id,
      source: "merge",
      observedAt: now,
      createdAt: now,
      ops: [{ op: "merge", from: bannedDup.id, into: surv.id, fromHead: "0".repeat(64) }],
    });

    await pullNow();

    const [dupRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, dup.id));
    expect(dupRow.mergedInto).toBe(surv.id);
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);

    const [bannedRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, bannedDup.id));
    expect(bannedRow.mergedInto).toBeNull();
    const bannedEvents = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.bannedMerged));
    expect(bannedEvents).toHaveLength(1);
  });

  it("remote unmerge with local account_merges row restores A, its posts, deletedPosts, and raises Event", async () => {
    const f = fake!;
    const surv = await insertAccount({ username: "u_surv" });
    const dup = await insertAccount({ username: "u_dup", isStarred: true, bio: "dup bio" });
    await db.update(socialAccounts).set({ centrifugeId: surv.id }).where(eq(socialAccounts.id, surv.id));
    await db.update(socialAccounts).set({ centrifugeId: dup.id }).where(eq(socialAccounts.id, dup.id));

    await insertPost({ socialAccountId: surv.id, instagramPk: "same_pk" });
    await insertPost({ socialAccountId: dup.id, instagramPk: "same_pk" });
    const uniquePost = await insertPost({ socialAccountId: dup.id, instagramPk: "dup_only_pk" });
    await db.insert(socialAccountPostTags).values({ postId: uniquePost.id, socialAccountId: dup.id });

    await mergeSocialAccounts(surv.id, dup.id);
    const [mergeRec] = await db.select().from(accountMerges);
    const mergeHash = mergeRec.mergeCommitHash!;

    const now = new Date().toISOString();
    f.merges.set(mergeHash, {
      merge: {
        mergeHash,
        fromId: dup.id,
        intoId: surv.id,
        mergedByInstance: f.instance.uuid,
        mergedByNickname: "test-prm",
        mergedAt: now,
        undoneByHash: "f".repeat(64),
        undoneByAdmin: "alice_admin",
        undoneAt: now,
      },
      manifest: {
        fromSnapshot: {
          id: dup.id,
          typeSlug: "instagram",
          username: "u_dup",
          nickname: null,
          imageSha256: null,
          isPrivate: false,
          isStub: false,
          mergedInto: null,
          platformUserId: null,
          bio: "dup bio",
          location: null,
          accountUrl: null,
          joinedAt: null,
          followersCount: 0,
          followingCount: 0,
          reportedFollowersCount: null,
          reportedFollowingCount: null,
          reportedPostsCount: null,
          createdAt: now,
          updatedAt: now,
        },
        fromHeadHash: null,
        edges: { followers: [], following: [] },
        postIds: [],
        highlightIds: [],
        tagPostIds: [],
        seenByPostIds: [],
        sentNoteIds: [],
        imageSha256s: [],
        accountSummaryAnalysisId: null,
      },
    });

    f.injectRemote(
      {
        parentHash: null,
        entityType: "unmerge",
        entityId: surv.id,
        source: "admin",
        observedAt: now,
        createdAt: now,
        ops: [{ op: "unmerge", mergeHash }],
      },
      "server",
    );

    await pullNow();

    const [restoredDup] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, dup.id));
    expect(restoredDup.mergedInto).toBeNull();
    expect(restoredDup.isStarred).toBe(true);
    expect(restoredDup.bio).toBe("dup bio");

    const dupPosts = await db
      .select()
      .from(socialAccountPosts)
      .where(eq(socialAccountPosts.socialAccountId, dup.id));
    expect(dupPosts).toHaveLength(2); // uniquePost + recreated deletedPost

    const unmergeEvents = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.unmerge));
    expect(unmergeEvents).toHaveLength(1);
    expect(unmergeEvents[0].subTitle).toContain("alice_admin");
  });

  it("remote unmerge without local account_merges row rebuilds A from manifest", async () => {
    const f = fake!;
    const surv = await insertAccount({ username: "m_surv" });
    await db.update(socialAccounts).set({ centrifugeId: surv.id }).where(eq(socialAccounts.id, surv.id));
    const post = await insertPost({ socialAccountId: surv.id, instagramPk: "p_manifest" });
    await db.update(socialAccountPosts).set({ centrifugeId: post.id }).where(eq(socialAccountPosts.id, post.id));

    const fromId = randomUUID();
    const mergeHash = "1".repeat(64);
    const now = new Date().toISOString();

    f.merges.set(mergeHash, {
      merge: {
        mergeHash,
        fromId,
        intoId: surv.id,
        mergedByInstance: f.other.uuid,
        mergedByNickname: f.other.nickname,
        mergedAt: now,
        undoneByHash: "2".repeat(64),
        undoneByAdmin: "bob_admin",
        undoneAt: now,
      },
      manifest: {
        fromSnapshot: {
          id: fromId,
          typeSlug: "instagram",
          username: "rebuilt_from_manifest",
          nickname: "Rebuilt",
          imageSha256: null,
          isPrivate: false,
          isStub: false,
          mergedInto: null,
          platformUserId: null,
          bio: "manifest bio",
          location: null,
          accountUrl: null,
          joinedAt: null,
          followersCount: 0,
          followingCount: 0,
          reportedFollowersCount: null,
          reportedFollowingCount: null,
          reportedPostsCount: null,
          createdAt: now,
          updatedAt: now,
        },
        fromHeadHash: "3".repeat(64),
        edges: { followers: [], following: [] },
        postIds: [post.id],
        highlightIds: [],
        tagPostIds: [],
        seenByPostIds: [],
        sentNoteIds: [],
        imageSha256s: [],
        accountSummaryAnalysisId: null,
      },
    });

    f.injectRemote(
      {
        parentHash: null,
        entityType: "unmerge",
        entityId: surv.id,
        source: "admin",
        observedAt: now,
        createdAt: now,
        ops: [{ op: "unmerge", mergeHash }],
      },
      "server",
    );

    await pullNow();

    const [rebuilt] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, fromId));
    expect(rebuilt).toBeDefined();
    expect(rebuilt.username).toBe("rebuilt_from_manifest");
    expect(rebuilt.bio).toBe("manifest bio");

    const [movedPost] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, post.id));
    expect(movedPost.socialAccountId).toBe(fromId);
  });
});
