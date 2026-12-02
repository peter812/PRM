import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, ne } from "drizzle-orm";
import { centrifugeOutbox, socialAccountHistory, socialAccounts } from "@shared/schema";
import { db } from "../../../server/db";
import { applyFollowBatchCommit, applySocialAccountCommit } from "../../../server/centrifuge/apply-account";
import { backfillHistory } from "../../../server/centrifuge/backfill";
import { pullNow, resetPullWorkerForTests } from "../../../server/centrifuge/pull-worker";
import { clearKeyCache } from "../../../server/centrifuge/verify";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { startFakeAndConfigure } from "../../helpers/fake";

vi.mock("../../../server/prm-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../server/prm-s3")>();
  return {
    ...actual,
    uploadProfileImage: vi.fn().mockResolvedValue("/api/prm-s3/profiles/mocked.jpg"),
  };
});

const PARENT = "a".repeat(64);

async function accountRows(id: string) {
  return db
    .select()
    .from(socialAccountHistory)
    .where(and(eq(socialAccountHistory.socialAccountId, id), ne(socialAccountHistory.entryKind, "neighbour")));
}

async function trackedAccount(p: Parameters<typeof insertAccount>[0] = {}) {
  const acc = await insertAccount(p);
  await db.update(socialAccounts).set({ centrifugeId: acc.id }).where(eq(socialAccounts.id, acc.id));
  return acc;
}

describe("pull: one history row per batch", () => {
  let fake: FakeCentrifuge | null = null;

  beforeEach(async () => {
    await resetDb();
    clearKeyCache();
    resetPullWorkerForTests();
    fake = await startFakeAndConfigure();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetPullWorkerForTests();
    clearKeyCache();
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  function injectBatch(f: FakeCentrifuge, accountId: string, followerCfId: string, batchId = randomUUID(), at = new Date()) {
    const observedAt = at.toISOString();
    const account = f.injectRemote({
      parentHash: PARENT,
      entityType: "social_account",
      entityId: accountId,
      source: "extension",
      batchId,
      observedAt,
      createdAt: observedAt,
      ops: [
        { op: "checked", scope: "profile" },
        { op: "checked", scope: "followers" },
        { op: "set", field: "bio", from: "old bio", to: "new bio" },
        { op: "set", field: "reported_followers_count", from: 10, to: 11 },
      ],
    });
    const follows = f.injectRemote({
      parentHash: null,
      entityType: "follow_batch",
      entityId: accountId,
      source: "extension",
      batchId,
      observedAt,
      createdAt: observedAt,
      ops: [{ op: "add", field: "followers", ids: [followerCfId] }],
    });
    return { account, follows, batchId };
  }

  it("folds a batch's account and follow commits into one row", async () => {
    const f = fake!;
    const acc = await trackedAccount({ username: "alice", bio: "old bio", reportedFollowersCount: 10 });
    const follower = await trackedAccount({ username: "fan" });
    const { account, batchId } = injectBatch(f, acc.id, follower.id);

    await pullNow();

    const rows = await accountRows(acc.id);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r.batchId).toBe(batchId);
    expect(r.origin).toBe("remote");
    expect(r.entryKind).toBe("direct");
    expect(r.captureScope).toBe("followers");
    expect(r.profileFieldsChanged).toEqual(expect.arrayContaining(["bio", "listedFollowers"]));
    expect(r.previousBio).toBe("old bio");
    expect(r.followersAdded).toBe(1);
    expect(r.commitHash).toBe(account.hash);
    expect(r.authorNickname).toBe(f.other.nickname);

    // Re-applying the same commits adds nothing.
    const stored = f.commits.filter((c) => c.batchId === batchId);
    await db.transaction(async (tx) => {
      for (const c of stored) {
        if (c.entityType === "social_account") await applySocialAccountCommit(tx, c);
        else await applyFollowBatchCommit(tx, c);
      }
    });
    expect(await accountRows(acc.id)).toHaveLength(1);
  });

  it("writes a checks-only commit as a 'nothing changed' row", async () => {
    const f = fake!;
    const acc = await trackedAccount({ username: "bob" });
    const now = new Date().toISOString();
    f.injectRemote({
      parentHash: PARENT,
      entityType: "social_account",
      entityId: acc.id,
      source: "extension",
      batchId: randomUUID(),
      observedAt: now,
      createdAt: now,
      ops: [{ op: "checked", scope: "profile" }],
    });

    await pullNow();

    const rows = await accountRows(acc.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].captureScope).toBe("profile");
    expect(rows[0].profileFieldsChanged ?? []).toHaveLength(0);
    expect(rows[0].entryKind).toBe("direct");
  });

  it("backfills every batch from other instances once, skipping this instance's own", async () => {
    const f = fake!;
    const acc = await trackedAccount({ username: "carol", bio: "old bio" });
    const base = Date.now() - 10 * 60_000;
    for (let i = 0; i < 5; i++) injectBatch(f, acc.id, randomUUID(), randomUUID(), new Date(base + i * 60_000));
    const own = injectBatch(f, acc.id, randomUUID(), randomUUID(), new Date(base + 6 * 60_000));
    for (const c of f.commits) if (c.batchId === own.batchId) c.authorInstance = f.instance.uuid;

    expect(await backfillHistory(acc.id, acc.id)).toBe(5);
    const rows = await accountRows(acc.id);
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.batchId)).not.toContain(own.batchId);
    expect(rows.every((r) => r.followersAdded === 1)).toBe(true);

    expect(await backfillHistory(acc.id, acc.id)).toBe(0);
    expect(await accountRows(acc.id)).toHaveLength(5);
  });

  it("drops the old backfill's invented rows", async () => {
    const acc = await trackedAccount({ username: "dave" });
    await db.insert(socialAccountHistory).values({
      socialAccountId: acc.id,
      batchId: randomUUID(),
      entryKind: "direct",
      changeSource: "centrifuge-backfill",
      captureScope: "profile",
    });
    expect(await backfillHistory(acc.id, acc.id)).toBe(0);
    expect(await accountRows(acc.id)).toHaveLength(0);
  });
});
