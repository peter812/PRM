import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { centrifugeOutbox, socialAccountHistory } from "@shared/schema";
import { db } from "../../../server/db";
import type { StoredDraft } from "../../../server/centrifuge/commit-builder";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import { applySnapshot, recordAccountProfileChanges } from "../../../server/social-account-history";
import { insertAccount, resetDb } from "../../helpers/db";

async function outbox() {
  const rows = await db.select().from(centrifugeOutbox).orderBy(asc(centrifugeOutbox.id));
  return rows.map((r) => ({ ...r, draft: r.commit as StoredDraft }));
}

describe("choke point", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
    await setState(STATE_KEYS.shareMode, "public");
  });

  it("a new public account: create, then stub creates, then the follow batch", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const n1 = await insertAccount({ isPrivate: true });
    const n2 = await insertAccount({ isPrivate: true });

    await applySnapshot({
      socialAccountId: acct.id,
      scope: "followers",
      followerIds: [n1.id, n2.id],
      profile: { nickname: "Alice" },
      source: "extension",
    });

    const rows = await outbox();
    const kinds = rows.map((r) => `${r.draft.entityType}:${r.draft.localEntityId}:${r.draft.isCreate ? "create" : "set"}`);
    expect(kinds[0]).toBe(`social_account:${acct.id}:create`);
    const batchAt = rows.findIndex((r) => r.draft.entityType === "follow_batch");
    const stubAt = [n1.id, n2.id].map((id) => rows.findIndex((r) => r.draft.localEntityId === id && r.draft.isCreate));
    expect(batchAt).toBeGreaterThan(0);
    for (const i of stubAt) {
      expect(i).toBeGreaterThan(0);
      expect(i).toBeLessThan(batchAt);
    }
    const batch = rows[batchAt].draft;
    expect(batch.ops).toEqual([{ op: "add", field: "followers", ids: [n1.id, n2.id] }]);
  });

  it("a profile-only scope sends no removes", async () => {
    const acct = await insertAccount({ isPrivate: false });
    await applySnapshot({ socialAccountId: acct.id, scope: "profile", profile: { bio: "hello" }, source: "extension" });
    const rows = await outbox();
    expect(rows.some((r) => r.draft.entityType === "follow_batch")).toBe(false);
    expect(JSON.stringify(rows.map((r) => r.draft.ops))).not.toContain('"remove"');
  });

  it("an unchanged second snapshot adds no account set commit", async () => {
    const acct = await insertAccount({ isPrivate: false });
    await applySnapshot({ socialAccountId: acct.id, scope: "profile", profile: { bio: "hello" }, source: "extension" });
    const first = (await outbox()).length;
    await applySnapshot({ socialAccountId: acct.id, scope: "profile", profile: { bio: "hello" }, source: "extension" });
    expect((await outbox()).length).toBe(first);
  });

  it("origin remote writes history with origin='remote' and no outbox row", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const entry = await applySnapshot({
      socialAccountId: acct.id,
      scope: "profile",
      profile: { bio: "from elsewhere" },
      source: "centrifuge",
      origin: "remote",
    });
    const [hist] = await db.select().from(socialAccountHistory).where(eq(socialAccountHistory.id, entry.id));
    expect(hist.origin).toBe("remote");
    expect(await outbox()).toHaveLength(0);
  });

  it("disabled: no outbox rows, and the history row matches an enabled run", async () => {
    const a = await insertAccount({ isPrivate: false });
    const enabled = await applySnapshot({ socialAccountId: a.id, scope: "profile", profile: { bio: "x" }, source: "extension" });
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "false";
    const b = await insertAccount({ isPrivate: false });
    const disabled = await applySnapshot({ socialAccountId: b.id, scope: "profile", profile: { bio: "x" }, source: "extension" });
    expect(await outbox()).toHaveLength(0);
    const strip = (e: Record<string, unknown>) => {
      const { id: _i, socialAccountId: _s, batchId: _b, createdAt: _c, detectedAt: _d, commitHash: _h, authorInstance: _a, ...rest } = e;
      return rest;
    };
    expect(strip(disabled as never)).toEqual(strip(enabled as never));
  });

  it("the outbox row and the history row roll back together", async () => {
    const acct = await insertAccount({ isPrivate: false });
    await expect(
      db.transaction(async (tx) => {
        await recordAccountProfileChanges(acct.id, { nickname: "New" }, acct, "manual", { tx });
        throw new Error("force rollback");
      }),
    ).rejects.toThrow("force rollback");
    expect(await outbox()).toHaveLength(0);
    expect(await db.select().from(socialAccountHistory)).toHaveLength(0);
  });
});
