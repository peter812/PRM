import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  accountMerges,
  centrifugeAnalysisHistory,
  centrifugeBlocklist,
  centrifugeMediaJobs,
  centrifugeOutbox,
  centrifugeSyncState,
  instagramHighlights,
  socialAccountHistory,
  socialAccountPosts,
  socialAccounts,
} from "@shared/schema";
import { db } from "../../server/db";
import { BOOTSTRAP_KEYS } from "../../server/centrifuge/bootstrap-steps/types";
import { resetCentrifugeSyncState } from "../../server/centrifuge/reset-sync";
import { CONFIG_KEYS } from "../../server/centrifuge/settings";
import { STATE_KEYS, getState, setState } from "../../server/centrifuge/state";
import { insertAccount, insertPost, resetDb } from "../helpers/db";

const OTHER = "00000000-0000-4000-8000-0000000000aa";

async function seed() {
  const account = await insertAccount({
    username: "kept_user",
    centrifugeId: randomUUID(),
    headCommitHash: "h-acc",
    lastUpdatedByInstance: OTHER,
    lastUpdatedByNickname: "other",
    centrifugeSubscribed: true,
    shareToCentrifuge: true,
    imageSha256: "a".repeat(64),
    imageQuality: "hq",
    cfFieldObservedAt: { bio: new Date().toISOString() },
  });
  const post = await insertPost({
    socialAccountId: account.id,
    centrifugeId: randomUUID(),
    headCommitHash: "h-post",
    cfFieldObservedAt: { caption: new Date().toISOString() },
    mediaSha256s: ["b".repeat(64)],
  });
  await db.insert(instagramHighlights).values({
    socialAccountId: account.id,
    instagramId: "hl1",
    color: "#ffffff",
    centrifugeId: randomUUID(),
    headCommitHash: "h-hl",
  });
  const base = { socialAccountId: account.id, batchId: randomUUID(), entryKind: "direct" };
  await db.insert(socialAccountHistory).values([
    { ...base, id: "local-1", changeSource: "extension", commitHash: "c-local", authorInstance: "me", origin: "local" },
    { ...base, id: "local-2", changeSource: "manual" },
    { ...base, id: "remote-1", changeSource: "centrifuge", commitHash: "c-remote", authorInstance: OTHER, origin: "remote" },
    { ...base, batchId: randomUUID(), id: "backfill-1", changeSource: "centrifuge-backfill", commitHash: "c-backfill", origin: "remote" },
  ]);
  await db.insert(centrifugeOutbox).values({ kind: "observation", localEntityId: account.id, commit: {} });
  await db.insert(centrifugeMediaJobs).values({ sha256: "c".repeat(64), target: { kind: "x" } });
  await db.insert(accountMerges).values({
    survivorId: account.id,
    duplicateId: randomUUID(),
    mergeCommitHash: "m-hash",
    duplicateSnapshot: {},
    moved: {},
    origin: "remote",
  });
  await db.insert(centrifugeBlocklist).values({ centrifugeId: randomUUID(), reason: "deleted", username: "gone" });
  await db.insert(centrifugeAnalysisHistory).values({
    target: "photo:1",
    kind: "ocr",
    commitHash: "a-hash",
    basedOn: "x",
    model: "m",
    result: {},
    acceptedAt: new Date(),
  });

  await setState(STATE_KEYS.lastPulledSeq, "42");
  await setState(STATE_KEYS.serverPublicKey, "ed25519:old");
  await setState(STATE_KEYS.lastPushError, "boom");
  await setState(BOOTSTRAP_KEYS.step1Done, "2026-01-01");
  await setState(BOOTSTRAP_KEYS.step2Cursor, account.id);
  await setState("apply_error:7", "{}");
  await setState(CONFIG_KEYS.syncedEndpoint, "http://cf 1");
  await setState(CONFIG_KEYS.url, "http://cf");
  await setState(CONFIG_KEYS.instanceUuid, "00000000-0000-4000-8000-000000000001");
  await setState(CONFIG_KEYS.privateKey, "secret");
  await setState(STATE_KEYS.hideBannedResults, "true");
  await setState("policy_send", "all");
  return { account, post };
}

async function historyIds(): Promise<string[]> {
  const rows = await db.select({ id: socialAccountHistory.id }).from(socialAccountHistory);
  return rows.map((r) => r.id).sort();
}

describe("resetCentrifugeSyncState", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("dry run counts and changes nothing", async () => {
    const { account } = await seed();
    const stateBefore = await db.select().from(centrifugeSyncState);

    const res = await resetCentrifugeSyncState({ dryRun: true, dropRemoteHistory: true });

    const byLabel = (prefix: string) => res.lines.find((l) => l.label.startsWith(prefix))!.rows;
    expect(byLabel("centrifuge_outbox")).toBe(1);
    expect(byLabel("social_accounts")).toBe(1);
    expect(byLabel("social_account_history (local")).toBe(1);
    expect(byLabel("social_account_history (rows pulled")).toBe(2);
    expect(res.stateKeys).toEqual(
      expect.arrayContaining(["last_pulled_seq", "bootstrap_step2_cursor", "apply_error:7", "config_synced_endpoint"]),
    );
    expect(res.stateKeys).not.toContain(CONFIG_KEYS.privateKey);

    expect((await db.select().from(centrifugeSyncState)).length).toBe(stateBefore.length);
    expect((await db.select().from(centrifugeOutbox)).length).toBe(1);
    const [acc] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, account.id));
    expect(acc.centrifugeId).not.toBeNull();
    expect(await historyIds()).toEqual(["backfill-1", "local-1", "local-2", "remote-1"]);
  });

  it("clears sync state, keeps user data, endpoint and remote history by default", async () => {
    const { account, post } = await seed();

    await resetCentrifugeSyncState({ dryRun: false });

    const [acc] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, account.id));
    expect(acc).toMatchObject({
      username: "kept_user",
      centrifugeId: null,
      headCommitHash: null,
      lastUpdatedByInstance: null,
      lastUpdatedByNickname: null,
      centrifugeSubscribed: false,
      cfFieldObservedAt: {},
      shareToCentrifuge: true,
      imageSha256: "a".repeat(64),
      imageQuality: "hq",
    });
    const [p] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, post.id));
    expect(p).toMatchObject({ centrifugeId: null, headCommitHash: null, cfFieldObservedAt: {}, mediaSha256s: ["b".repeat(64)] });
    const [hl] = await db.select().from(instagramHighlights);
    expect(hl).toMatchObject({ centrifugeId: null, headCommitHash: null, instagramId: "hl1" });

    const hist = await db.select().from(socialAccountHistory);
    expect(hist.map((h) => h.id).sort()).toEqual(["backfill-1", "local-1", "local-2", "remote-1"]);
    expect(hist.find((h) => h.id === "local-1")).toMatchObject({ commitHash: null, authorInstance: null });
    expect(hist.find((h) => h.id === "remote-1")).toMatchObject({ commitHash: "c-remote", authorInstance: OTHER });

    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
    expect(await db.select().from(centrifugeMediaJobs)).toHaveLength(0);
    const [merge] = await db.select().from(accountMerges);
    expect(merge).toMatchObject({ mergeCommitHash: null, origin: "remote" });
    expect(await db.select().from(centrifugeBlocklist)).toHaveLength(1);
    expect(await db.select().from(centrifugeAnalysisHistory)).toHaveLength(1);

    expect(await getState(STATE_KEYS.lastPulledSeq)).toBeNull();
    expect(await getState(STATE_KEYS.serverPublicKey)).toBeNull();
    expect(await getState(STATE_KEYS.lastPushError)).toBeNull();
    expect(await getState(BOOTSTRAP_KEYS.step1Done)).toBeNull();
    expect(await getState(BOOTSTRAP_KEYS.step2Cursor)).toBeNull();
    expect(await getState("apply_error:7")).toBeNull();
    expect(await getState(CONFIG_KEYS.syncedEndpoint)).toBeNull();
    expect(await getState(CONFIG_KEYS.url)).toBe("http://cf");
    expect(await getState(CONFIG_KEYS.instanceUuid)).toBe("00000000-0000-4000-8000-000000000001");
    expect(await getState(CONFIG_KEYS.privateKey)).toBe("secret");
    expect(await getState(STATE_KEYS.hideBannedResults)).toBe("true");
    expect(await getState("policy_send")).toBe("all");
  });

  it("deletes pulled history only with dropRemoteHistory", async () => {
    await seed();

    const res = await resetCentrifugeSyncState({ dryRun: false, dropRemoteHistory: true });

    expect(res.lines.find((l) => l.label.startsWith("social_account_history (rows pulled"))!.rows).toBe(2);
    expect(await historyIds()).toEqual(["local-1", "local-2"]);
    expect(await db.select().from(centrifugeAnalysisHistory)).toHaveLength(0);
  });
});
