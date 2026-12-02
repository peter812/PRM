import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AccountSnapshot } from "@centrifuge/protocol";
import { centrifugeOutbox, socialAccounts } from "@shared/schema";
import { db } from "../../server/db";
import { ensureAccountCreated, ensureStubsCreated } from "../../server/centrifuge/account-commits";
import { POLICY_KEYS, getPolicies, sendPolicyAllows, setPolicies } from "../../server/centrifuge/policies";
import { pullNow, resetPullWorkerForTests } from "../../server/centrifuge/pull-worker";
import { mayPushAccount, mayPushStub } from "../../server/centrifuge/share";
import { STATE_KEYS, getState, setState } from "../../server/centrifuge/state";
import { clearKeyCache } from "../../server/centrifuge/verify";
import { afterAccountInsert } from "../../server/centrifuge/writers";
import type { FakeCentrifuge } from "../fake-centrifuge";
import { insertAccount, resetDb } from "../helpers/db";
import { isolateEnv, startFakeAndConfigure } from "../helpers/fake";

/** A Centrifuge account as the fake serves it. Kept here: importing it from another test file would run that file's tests too. */
function snapshot(id: string, username: string, headHash: string | null): AccountSnapshot {
  const now = new Date().toISOString();
  return {
    account: {
      id,
      typeSlug: "instagram",
      username,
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

describe("send policy", () => {
  isolateEnv();

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
    await setState(STATE_KEYS.shareMode, "all");
  });


  it("the pure rule", () => {
    const pub = { isPrivate: false, centrifugeId: null };
    const pubOn = { isPrivate: false, centrifugeId: "x" };
    const priv = { isPrivate: true, centrifugeId: "x" };
    expect([pub, pubOn, priv].map((r) => sendPolicyAllows("none", r))).toEqual([false, false, false]);
    expect([pub, pubOn, priv].map((r) => sendPolicyAllows("update_public", r))).toEqual([false, true, false]);
    expect([pub, pubOn, priv].map((r) => sendPolicyAllows("public", r))).toEqual([true, true, false]);
    expect([pub, pubOn, priv].map((r) => sendPolicyAllows("all", r))).toEqual([true, true, true]);
  });

  it("defaults to all and unknown saved values fall back to the default", async () => {
    expect(await getPolicies()).toEqual({ send: "all", pull: "all" });
    await setState(POLICY_KEYS.send, "bogus");
    expect((await getPolicies()).send).toBe("all");
  });

  it("narrows the server's share mode", async () => {
    const pub = await insertAccount({ isPrivate: false });
    const priv = await insertAccount({ isPrivate: true });
    await setPolicies({ send: "public" });
    expect(await mayPushAccount(pub.id)).toBe(true);
    expect(await mayPushAccount(priv.id)).toBe(false);

    // The server's mode is still the ceiling.
    await setState(STATE_KEYS.shareMode, "selected");
    expect(await mayPushAccount(pub.id)).toBe(false);
  });

  it("update_public: no new accounts, updates for public accounts already on Centrifuge", async () => {
    await setPolicies({ send: "update_public" });
    const fresh = await insertAccount({ isPrivate: false });
    const on = await insertAccount({ isPrivate: false });
    await db.update(socialAccounts).set({ centrifugeId: on.id }).where(eq(socialAccounts.id, on.id));

    expect(await mayPushAccount(fresh.id)).toBe(false);
    expect(await mayPushAccount(on.id)).toBe(true);
    expect(await db.transaction((tx) => ensureAccountCreated(tx, fresh.id, "manual", new Date()))).toBe(false);
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
    expect(await mayPushStub(fresh.id)).toBe(true);
  });

  it("none: nothing, not even stubs", async () => {
    await setPolicies({ send: "none" });
    const a = await insertAccount({ isPrivate: false });
    expect(await mayPushAccount(a.id)).toBe(false);
    expect(await mayPushStub(a.id)).toBe(false);
    await db.transaction((tx) => ensureStubsCreated(tx, [a.id], new Date()));
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
  });
});

describe("pull policy", () => {
  isolateEnv();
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
    await fake?.close();
    fake = null;
  });

  function remoteCreate(id: string, username: string, isPrivate: boolean) {
    return fake!.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: id,
      source: "extension",
      observedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ops: [
        { op: "set", field: "type_slug", from: null, to: "instagram" },
        { op: "set", field: "username", from: null, to: username },
        { op: "set", field: "is_private", from: null, to: isPrivate },
      ],
    });
  }

  async function localByCfId(id: string) {
    const rows = await db.select().from(socialAccounts).where(eq(socialAccounts.id, id));
    return rows[0] ?? null;
  }

  it("none: pulls nothing and leaves the cursor, so switching back catches up", async () => {
    await setPolicies({ pull: "none" });
    const id = randomUUID();
    remoteCreate(id, "newbie", false);
    expect((await pullNow()).applied).toBe(0);
    expect(await getState(STATE_KEYS.lastPulledSeq)).toBeNull();

    await setPolicies({ pull: "all" });
    expect((await pullNow()).applied).toBe(1);
    expect(await localByCfId(id)).not.toBeNull();
  });

  it("existing: skips new accounts, applies updates for known ones", async () => {
    await setPolicies({ pull: "existing" });
    const known = await insertAccount({ username: "known", bio: "old" });
    await db.update(socialAccounts).set({ centrifugeId: known.id }).where(eq(socialAccounts.id, known.id));
    const unknown = randomUUID();
    remoteCreate(unknown, "stranger", false);
    fake!.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: known.id,
      source: "extension",
      observedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ops: [{ op: "set", field: "bio", from: "old", to: "new" }],
    });

    expect((await pullNow()).applied).toBe(1);
    expect(await localByCfId(unknown)).toBeNull();
    expect((await localByCfId(known.id))?.bio).toBe("new");
  });

  it("public: new public accounts come in, private ones don't", async () => {
    await setPolicies({ pull: "public" });
    const pub = randomUUID();
    const priv = randomUUID();
    remoteCreate(pub, "open", false);
    remoteCreate(priv, "closed", true);
    expect((await pullNow()).applied).toBe(1);
    expect(await localByCfId(pub)).not.toBeNull();
    expect(await localByCfId(priv)).toBeNull();
  });
});

describe("lookup when PRM creates an account", () => {
  isolateEnv();
  let fake: FakeCentrifuge | null = null;

  beforeEach(async () => {
    await resetDb();
    fake = await startFakeAndConfigure();
    await setState(STATE_KEYS.shareMode, "all");
  });

  afterEach(async () => {
    await fake?.close();
    fake = null;
  });

  it("takes the Centrifuge id and head of a known account and queues no create", async () => {
    const cfId = randomUUID();
    fake!.accounts.set(cfId, snapshot(cfId, "already_there", "c".repeat(64)));

    const row = await insertAccount({ username: "already_there", isPrivate: false });
    await afterAccountInsert(row, "manual");

    const [after] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, row.id));
    expect(after.centrifugeId).toBe(cfId);
    expect(after.headCommitHash).toBe("c".repeat(64));
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
  });

  it("an unknown account is created as before", async () => {
    const row = await insertAccount({ username: "brand_new", isPrivate: false });
    await afterAccountInsert(row, "manual");
    const [after] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, row.id));
    expect(after.centrifugeId).toBeNull();
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(1);
  });

  it("doesn't steal an id another local row already holds", async () => {
    const cfId = randomUUID();
    fake!.accounts.set(cfId, snapshot(cfId, "dupe", null));
    const first = await insertAccount({ username: "other_name" });
    await db.update(socialAccounts).set({ centrifugeId: cfId }).where(eq(socialAccounts.id, first.id));

    const row = await insertAccount({ username: "dupe", isPrivate: false });
    await afterAccountInsert(row, "manual");
    const [after] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, row.id));
    expect(after.centrifugeId).toBeNull();
  });
});
