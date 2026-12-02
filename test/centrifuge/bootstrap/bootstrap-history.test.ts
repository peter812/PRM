import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { socialAccountHistory } from "@shared/schema";
import { db } from "../../../server/db";
import { runAccountStep } from "../../../server/centrifuge/bootstrap-steps/accounts";
import { BOOTSTRAP_KEYS, type StepContext } from "../../../server/centrifuge/bootstrap-steps/types";
import { resetPushWorkerForTests } from "../../../server/centrifuge/push-worker";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { configureFor, startFakeAndConfigure } from "../../helpers/fake";

const ctx: StepContext = { log: () => {}, onProgress: async () => {} };

const at = (s: string) => new Date(`2026-0${s}T12:00:00.000Z`);

describe("bootstrap history replay", () => {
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
    fake.accounts.clear();
    fake.handshake.shareMode = "all";
    await setState(STATE_KEYS.shareMode, "all");
  });

  it("sends a backdated create, one batch per row, skips neighbour rows, stamps them, and never resends", async () => {
    const n1 = await insertAccount({ username: "neighbour", instagramUserId: "900" });
    const a = await insertAccount({ username: "subject", instagramUserId: "901", bio: "b3", followersCount: 1 });

    const row = (p: Partial<typeof socialAccountHistory.$inferInsert>) => ({
      socialAccountId: a.id,
      batchId: randomUUID(),
      entryKind: "direct",
      changeSource: "extension",
      origin: "local",
      ...p,
    });
    const rows = await db
      .insert(socialAccountHistory)
      .values([
        row({ entryKind: "baseline", changeSource: "migration", detectedAt: at("1-01") }),
        row({
          captureScope: "followers",
          detectedAt: at("2-01"),
          followersAfter: 1,
          followersAdded: 1,
          delta: { followersAdded: [n1.id], followersLost: [], followingAdded: [], followingLost: [] },
        }),
        row({
          captureScope: "profile",
          detectedAt: at("3-01"),
          followersAfter: 1,
          profileFieldsChanged: ["bio"],
          previousBio: "b1",
        }),
        row({
          captureScope: "profile",
          detectedAt: at("4-01"),
          followersAfter: 1,
          profileFieldsChanged: ["bio"],
          previousBio: "b2",
        }),
        // Another account's scrape saw this one gain a follower: nothing of its own to send.
        row({ entryKind: "neighbour", captureScope: "none", detectedAt: at("2-02"), observedViaAccountId: n1.id }),
      ])
      .returning();
    const [baseline, r1, r2, r3, neighbour] = rows;

    const r = await runAccountStep(ctx);
    expect(r.failed).toBe(0);

    const mine = fake.commits.filter((c) => c.entityId === a.id);
    const create = mine[0];
    expect(create.parentHash).toBeNull();
    expect(create.observedAt).toBe(baseline.detectedAt.toISOString());
    expect(create.ops).toContainEqual(expect.objectContaining({ op: "set", field: "bio", to: "b1" }));
    expect(create.ops).toContainEqual(expect.objectContaining({ op: "set", field: "followers_count", to: 0 }));

    const inBatch = (h: { batchId: string }) => fake.commits.filter((c) => c.batchId === h.batchId);
    const account = (h: { batchId: string }) => inBatch(h).filter((c) => c.entityType === "social_account");

    const [c1] = account(r1);
    expect(c1.observedAt).toBe(r1.detectedAt.toISOString());
    expect(c1.ops).toContainEqual({ op: "checked", scope: "followers" });
    expect(c1.ops).toContainEqual(expect.objectContaining({ op: "set", field: "followers_count", to: 1 }));
    const [batch] = inBatch(r1).filter((c) => c.entityType === "follow_batch");
    expect(batch.ops).toEqual([expect.objectContaining({ op: "add", field: "followers" })]);

    const [c2] = account(r2);
    expect(c2.observedAt).toBe(r2.detectedAt.toISOString());
    expect(c2.ops).toEqual([{ op: "set", field: "bio", from: "b1", to: "b2" }, { op: "checked", scope: "profile" }]);
    const [c3] = account(r3);
    expect(c3.ops).toEqual([{ op: "set", field: "bio", from: "b2", to: "b3" }, { op: "checked", scope: "profile" }]);

    // Oldest first on the account's chain.
    const order = [create, c1, c2, c3].map((c) => mine.indexOf(c));
    expect(order).toEqual([...order].sort((x, y) => x - y));

    expect(inBatch(neighbour)).toHaveLength(0);

    const stamped = await db.select().from(socialAccountHistory);
    const hash = new Map(stamped.map((h) => [h.id, h.commitHash]));
    for (const h of [baseline, r1, r2, r3]) expect(hash.get(h.id)).toBeTruthy();
    expect(hash.get(neighbour.id)).toBeNull();

    // A re-run from the start sends none of the history again.
    await setState(BOOTSTRAP_KEYS.step2Cursor, "");
    const before = fake.commits.length;
    await runAccountStep(ctx);
    const again = fake.commits.slice(before);
    const historyBatches = new Set([baseline, r1, r2, r3].map((h) => h.batchId));
    expect(again.filter((c) => c.batchId && historyBatches.has(c.batchId))).toHaveLength(0);
    expect(again.filter((c) => c.entityId === a.id && c.parentHash === null)).toHaveLength(0);
  });

  it("with no baseline, the create carries the oldest row's before-state and the row is a set commit", async () => {
    const a = await insertAccount({ username: "subject2", instagramUserId: "902", bio: "now" });
    const [h] = await db
      .insert(socialAccountHistory)
      .values({
        socialAccountId: a.id,
        batchId: randomUUID(),
        entryKind: "direct",
        changeSource: "extension",
        captureScope: "profile",
        origin: "local",
        detectedAt: at("5-01"),
        profileFieldsChanged: ["bio"],
        previousBio: "then",
      })
      .returning();

    await runAccountStep(ctx);
    const [c] = fake.commits.filter((x) => x.batchId === h.batchId);
    expect(c.ops).toEqual([{ op: "set", field: "bio", from: "then", to: "now" }, { op: "checked", scope: "profile" }]);
    const [row] = await db.select().from(socialAccountHistory).where(eq(socialAccountHistory.id, h.id));
    expect(row.commitHash).toBe(c.hash);
  });
});
