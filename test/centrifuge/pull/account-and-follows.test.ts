import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  centrifugeOutbox,
  socialAccountHistory,
  socialAccounts,
  socialFollows,
} from "@shared/schema";
import { db } from "../../../server/db";
import { slugToTypeId } from "../../../server/centrifuge/fields-map";
import { runMediaJobsOnce } from "../../../server/centrifuge/media-jobs";
import { pullNow, resetPullWorkerForTests } from "../../../server/centrifuge/pull-worker";
import { clearKeyCache } from "../../../server/centrifuge/verify";
import { onLocalAccountsDeleted } from "../../../server/centrifuge/blocklist";
import * as prmS3 from "../../../server/prm-s3";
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

describe("pull: account commits and follow batches", () => {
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
    const outbox = await db.select().from(centrifugeOutbox);
    expect(outbox).toHaveLength(0);
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it("applies remote bio change with history origin='remote' and no outbox row", async () => {
    const f = fake!;
    const acc = await insertAccount({
      username: "alice",
      bio: "old bio",
      centrifugeSubscribed: true,
    });
    await db.update(socialAccounts).set({ centrifugeId: acc.id }).where(eq(socialAccounts.id, acc.id));

    const stored = f.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: acc.id,
      source: "extension",
      observedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ops: [{ op: "set", field: "bio", from: "old bio", to: "new remote bio" }],
    });

    const res = await pullNow();
    expect(res.applied).toBe(1);

    const [updated] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acc.id));
    expect(updated.bio).toBe("new remote bio");
    expect(updated.headCommitHash).toBe(stored.hash);
    expect(updated.lastUpdatedByNickname).toBe(f.other.nickname);

    const hist = await db
      .select()
      .from(socialAccountHistory)
      .where(eq(socialAccountHistory.socialAccountId, acc.id));
    expect(hist).toHaveLength(1);
    expect(hist[0].origin).toBe("remote");
    expect(hist[0].commitHash).toBe(stored.hash);
    expect(hist[0].authorNickname).toBe(f.other.nickname);
  });

  it("enforces B9 per-field observedAt and never lets is_stub=true overwrite false", async () => {
    const f = fake!;
    const newerTime = new Date(Date.now() + 60_000).toISOString();
    const olderTime = new Date(Date.now() - 60_000).toISOString();

    const acc = await insertAccount({
      username: "b9_user",
      bio: "local newer bio",
      nickname: "old nick",
      isSimple: false,
      cfFieldObservedAt: { bio: newerTime },
    });
    await db.update(socialAccounts).set({ centrifugeId: acc.id }).where(eq(socialAccounts.id, acc.id));

    f.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: acc.id,
      source: "extension",
      observedAt: olderTime,
      createdAt: new Date().toISOString(),
      ops: [
        { op: "set", field: "bio", from: null, to: "stale bio" },
        { op: "set", field: "nickname", from: null, to: "applied nick" },
        { op: "set", field: "is_stub", from: false, to: true },
      ],
    });

    await pullNow();

    const [updated] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acc.id));
    expect(updated.bio).toBe("local newer bio");
    expect(updated.nickname).toBe("applied nick");
    expect(updated.isSimple).toBe(false);
  });

  it("fetches and applies snapshot when commit is for non-local account and parentHash is non-null", async () => {
    const f = fake!;
    const cfId = randomUUID();
    const now = new Date().toISOString();
    f.accounts.set(cfId, {
      account: {
        id: cfId,
        typeSlug: "instagram",
        username: "snap_user",
        nickname: "Snap User",
        imageSha256: null,
        isPrivate: false,
        isStub: false,
        mergedInto: null,
        platformUserId: "555111",
        bio: "from snapshot",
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
      headHash: "a".repeat(64),
      images: [],
      analysis: [],
      followersCount: 0,
      followingCount: 0,
    });

    f.injectRemote({
      parentHash: "b".repeat(64),
      entityType: "social_account",
      entityId: cfId,
      source: "extension",
      observedAt: now,
      createdAt: now,
      ops: [{ op: "set", field: "bio", from: null, to: "commit bio" }],
    });

    await pullNow();

    const [created] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, cfId));
    expect(created).toBeDefined();
    expect(created.username).toBe("snap_user");
    expect(created.bio).toBe("from snapshot");
  });

  it("queues media copy on image op and stores bytes in local S3 on runMediaJobsOnce", async () => {
    const f = fake!;
    const imgBytes = Buffer.from("fake-jpeg-bytes-for-test");
    const sha256 = createHash("sha256").update(imgBytes).digest("hex");
    f.media.set(sha256, imgBytes);

    const uploadMock = vi.mocked(prmS3.uploadProfileImage);
    uploadMock.mockClear();
    uploadMock.mockResolvedValue("/api/prm-s3/profiles/mocked.jpg");

    const acc = await insertAccount({ username: "media_user" });
    await db.update(socialAccounts).set({ centrifugeId: acc.id }).where(eq(socialAccounts.id, acc.id));

    const now = new Date().toISOString();
    f.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: acc.id,
      source: "extension",
      observedAt: now,
      createdAt: now,
      ops: [
        {
          op: "media",
          field: "image",
          sha256,
          key: "k1",
          mime: "image/jpeg",
          width: 1080,
          height: 1080,
          quality: "hq",
        },
      ],
    });

    await pullNow();
    const done = await runMediaJobsOnce();
    expect(done).toBe(1);
    expect(uploadMock).toHaveBeenCalledTimes(1);

    const [updated] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acc.id));
    expect(updated.imageSha256).toBe(sha256);
    expect(updated.imageUrl).toBe("/api/prm-s3/profiles/mocked.jpg");
  });

  it("applies follow_batch: adds/removes edges, creates & subscribes stubs, skips blocked owner, keeps banned ref as shell", async () => {
    const f = fake!;
    const owner = await insertAccount({ username: "owner" });
    await db.update(socialAccounts).set({ centrifugeId: owner.id }).where(eq(socialAccounts.id, owner.id));

    const existingFollower = await insertAccount({ username: "existing_f" });
    await db.insert(socialFollows).values({
      followerId: existingFollower.id,
      followedId: owner.id,
      source: "manual",
    });
    await db.update(socialAccounts).set({ followersCount: 1 }).where(eq(socialAccounts.id, owner.id));

    const newStubCfId = randomUUID();
    const bannedShellCfId = randomUUID();
    await insertAccount({
      id: bannedShellCfId,
      centrifugeId: bannedShellCfId,
      username: "banned_shell",
      bannedAt: new Date(),
    });

    const deletedOwnerCfId = randomUUID();
    await onLocalAccountsDeleted([
      {
        id: deletedOwnerCfId,
        centrifugeId: deletedOwnerCfId,
        typeId: slugToTypeId("instagram"),
        instagramUserId: "123",
        username: "deleted_owner",
      },
    ]);

    const now = new Date().toISOString();
    // Batch for deleted owner -> skipped
    f.injectRemote({
      parentHash: null,
      entityType: "follow_batch",
      entityId: deletedOwnerCfId,
      source: "extension",
      observedAt: now,
      createdAt: now,
      ops: [{ op: "add", field: "followers", ids: [randomUUID()] }],
    });

    // Batch for real owner -> applied
    f.injectRemote({
      parentHash: null,
      entityType: "follow_batch",
      entityId: owner.id,
      source: "extension",
      observedAt: now,
      createdAt: now,
      ops: [
        { op: "add", field: "followers", ids: [newStubCfId, bannedShellCfId] },
        { op: "remove", field: "followers", ids: [existingFollower.id] },
      ],
    });

    await pullNow();

    const edges = await db
      .select()
      .from(socialFollows)
      .where(eq(socialFollows.followedId, owner.id));
    const followerIds = edges.map((e) => e.followerId);
    expect(followerIds).toContain(newStubCfId);
    expect(followerIds).toContain(bannedShellCfId);
    expect(followerIds).not.toContain(existingFollower.id);

    const [stub] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, newStubCfId));
    expect(stub).toBeDefined();
    expect(stub.isSimple).toBe(true);
    expect(stub.centrifugeSubscribed).toBe(true);
    expect(f.subscriptions.has(newStubCfId)).toBe(true);

    const deletedStubCheck = await db
      .select()
      .from(socialFollows)
      .where(and(eq(socialFollows.followedId, deletedOwnerCfId)));
    expect(deletedStubCheck).toHaveLength(0);
  });
});
