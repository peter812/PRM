import crypto from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AccountSnapshot } from "@centrifuge/protocol";
import { centrifugeOutbox, socialAccountHistory, socialAccounts } from "@shared/schema";
import { db } from "../../../server/db";
import { resetCentrifugeConfigForTests } from "../../../server/centrifuge/config";
import { enqueueCommit } from "../../../server/centrifuge/outbox";
import { pushBackoffMs, pushNow, resetPushWorkerForTests, retryFailed } from "../../../server/centrifuge/push-worker";
import { STATE_KEYS, getState, setState } from "../../../server/centrifuge/state";
import { recordAccountProfileChanges } from "../../../server/social-account-history";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { configureFor, getClosedPortUrl, isolateEnv, startFakeAndConfigure } from "../../helpers/fake";

/** A snapshot the fake can return from GET /v1/accounts/:id. */
export function snapshot(id: string, headHash: string | null): AccountSnapshot {
  const now = new Date().toISOString();
  return {
    account: {
      id,
      typeSlug: "instagram",
      username: "someone",
      nickname: null,
      imageSha256: null,
      isPrivate: false,
      isStub: false,
      mergedInto: null,
      platformUserId: null,
      bio: null,
      location: null,
      accountUrl: null,
      joinedAt: null,
      followersCount: null,
      followingCount: null,
      reportedFollowersCount: null,
      reportedFollowingCount: null,
      reportedPostsCount: null,
      createdAt: now,
      updatedAt: now,
    },
    headHash,
    images: [],
    analysis: [],
    followersCount: 0,
    followingCount: 0,
  } as unknown as AccountSnapshot;
}

async function rows() {
  return db.select().from(centrifugeOutbox).orderBy(asc(centrifugeOutbox.id));
}

function commitPosts(fake: FakeCentrifuge) {
  return fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/commits"));
}

describe("push worker", () => {
  isolateEnv();
  let fake: FakeCentrifuge;

  beforeAll(async () => {
    fake = await startFakeAndConfigure();
  });
  afterAll(async () => {
    await fake.close();
  });

  beforeEach(async () => {
    await resetDb();
    configureFor(fake);
    resetPushWorkerForTests();
    fake.commits.length = 0;
    fake.requests.length = 0;
    fake.handshake.shareMode = "all";
    await setState(STATE_KEYS.shareMode, "all");
  });

  async function threeCommits() {
    const acct = await insertAccount({ isPrivate: false });
    await recordAccountProfileChanges(acct.id, { nickname: "One" }, acct, "manual");
    const [after1] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acct.id));
    await db.update(socialAccounts).set({ nickname: "One" }).where(eq(socialAccounts.id, acct.id));
    await recordAccountProfileChanges(acct.id, { nickname: "Two" }, { ...after1, nickname: "One" }, "manual");
    return acct;
  }

  it("a new account's commits are all accepted, chained, and recorded", async () => {
    const acct = await threeCommits();
    expect((await rows()).length).toBe(3);

    await pushNow();

    const sent = await rows();
    expect(sent.every((r) => r.status === "sent")).toBe(true);
    const mine = fake.commits.filter((c) => c.entityId === acct.id);
    expect(mine).toHaveLength(3);
    expect(mine[0].parentHash).toBeNull();
    expect(mine[1].parentHash).toBe(mine[0].hash);
    expect(mine[2].parentHash).toBe(mine[1].hash);

    const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acct.id));
    expect(row.headCommitHash).toBe(mine[2].hash);
    expect(row.centrifugeId).toBe(acct.id);
    expect(row.lastUpdatedByInstance).toBe(fake.instance.uuid);

    const hist = await db.select().from(socialAccountHistory).where(eq(socialAccountHistory.socialAccountId, acct.id));
    expect(hist.length).toBeGreaterThan(0);
    expect(hist.every((h) => h.commitHash)).toBe(true);
  });

  it("exists → adopts existingId and resends the rest with it", async () => {
    const acct = await threeCommits();
    const existingId = crypto.randomUUID();
    fake.accounts.set(existingId, snapshot(existingId, null));
    fake.scriptPush([{ status: "exists", existingId }]);

    await pushNow();

    const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acct.id));
    expect(row.centrifugeId).toBe(existingId);
    expect((await rows()).every((r) => r.status === "sent")).toBe(true);
    const resent = fake.commits.filter((c) => c.entityId === existingId);
    expect(resent).toHaveLength(2);
    expect(resent[0].parentHash).toBeNull();
  });

  it("unknown_parent → head refreshed and retried; share_mode → failed", async () => {
    const acct = await insertAccount({ isPrivate: false, centrifugeId: crypto.randomUUID() });
    const head = "a".repeat(64);
    fake.accounts.set(acct.centrifugeId!, snapshot(acct.centrifugeId!, head));
    await recordAccountProfileChanges(acct.id, { nickname: "X" }, acct, "manual");
    fake.scriptPush([{ status: "rejected", code: "unknown_parent" } as never]);

    await pushNow();
    let [r] = await rows();
    expect(r.status).toBe("pending");
    expect(r.attempts).toBe(1);
    const [acctRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acct.id));
    expect(acctRow.headCommitHash).toBe(head);

    await pushNow();
    [r] = await rows();
    expect(r.status).toBe("sent");
    expect(fake.commits.at(-1)!.parentHash).toBe(head);

    await recordAccountProfileChanges(acct.id, { nickname: "Y" }, { ...acctRow, nickname: "X" }, "manual");
    fake.scriptPush([{ status: "rejected", code: "share_mode" } as never]);
    await pushNow();
    const last = (await rows()).at(-1)!;
    expect(last.status).toBe("failed");
    expect(await retryFailed()).toBe(1);
  });

  it("server down → pending, back-off grows, failure noted; back up → sent", async () => {
    await threeCommits();
    process.env.CENTRIFUGE_URL = await getClosedPortUrl();
    resetCentrifugeConfigForTests();

    await pushNow();
    const first = pushBackoffMs();
    await pushNow();
    expect(first).toBeGreaterThan(0);
    expect(pushBackoffMs()).toBeGreaterThan(first);
    expect((await rows()).every((r) => r.status === "pending")).toBe(true);
    expect(await getState(STATE_KEYS.lastPushError)).not.toBeNull();

    configureFor(fake);
    await pushNow();
    expect((await rows()).every((r) => r.status === "sent")).toBe(true);
    expect(await getState(STATE_KEYS.lastPushError)).toBeNull();
    expect(pushBackoffMs()).toBe(0);
  });

  it("1200 pending rows go up as 500, 500, 200", async () => {
    await db.transaction(async (tx) => {
      for (let i = 0; i < 1200; i++) {
        const id = crypto.randomUUID();
        await enqueueCommit(
          tx,
          {
            localEntityId: id,
            entityType: "follow_batch",
            entityId: id,
            source: "prm-compute",
            observedAt: new Date().toISOString(),
            ops: [{ op: "set", field: "bio", from: null, to: `n${i}` }],
          } as never,
          "observation",
        );
      }
    });
    await pushNow();
    const sizes = commitPosts(fake).map((r) => (r.body as { commits: unknown[] }).commits.length);
    expect(sizes).toEqual([500, 500, 200]);
  });

  it("two pushNow calls at once run one cycle", async () => {
    await threeCommits();
    const a = pushNow();
    const b = pushNow();
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(commitPosts(fake)).toHaveLength(1);
  });
});
