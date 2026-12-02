import crypto from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { centrifugeOutbox, socialAccounts } from "@shared/schema";
import { db } from "../../../server/db";
import type { StoredDraft } from "../../../server/centrifuge/commit-builder";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import { afterAccountUpdate, afterAccountUpdateById, afterSentNotesChange } from "../../../server/centrifuge/writers";
import { storage } from "../../../server/storage";
import { slugToTypeId } from "../../../server/centrifuge/fields-map";
import { insertAccount, resetDb } from "../../helpers/db";
import { isolateEnv } from "../../helpers/fake";

async function drafts() {
  const rows = await db.select().from(centrifugeOutbox).orderBy(asc(centrifugeOutbox.id));
  return rows.map((r) => r.commit as StoredDraft);
}
const fields = (d: StoredDraft) => d.ops.map((o) => (o as { field: string }).field);

describe("writer hooks (docs/centrifuge-writer-audit.md)", () => {
  isolateEnv();

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
    await setState(STATE_KEYS.shareMode, "all");
  });

  it("storage.createSocialAccount queues the create", async () => {
    const acct = await storage.createSocialAccount({ username: "made_here", typeId: slugToTypeId("instagram") } as never);
    const [d] = await drafts();
    expect(d.localEntityId).toBe(acct.id);
    expect(d.isCreate).toBe(true);
  });

  it("afterAccountUpdate queues only the shared fields written (instagram identity)", async () => {
    const acct = await insertAccount({ isPrivate: false, centrifugeId: crypto.randomUUID() });
    await db.update(socialAccounts).set({ instagramUserId: "555" }).where(eq(socialAccounts.id, acct.id));
    await afterAccountUpdate(acct, { instagramUserId: "555", interestLevel: "high" } as never, "extension");
    const sets = (await drafts()).filter((d) => !d.isCreate);
    expect(sets).toHaveLength(1);
    expect(fields(sets[0])).toEqual(["platform_user_id"]);
  });

  it("afterAccountUpdateById with beforeRow (tracking / task-worker)", async () => {
    const acct = await insertAccount({ isPrivate: false, centrifugeId: crypto.randomUUID() });
    await db.update(socialAccounts).set({ isPrivate: true }).where(eq(socialAccounts.id, acct.id));
    await afterAccountUpdateById(acct.id, { isPrivate: true }, "prm-stories", acct);
    const sets = (await drafts()).filter((d) => !d.isCreate);
    expect(sets.map(fields)).toEqual([["is_private"]]);
  });

  it("afterSentNotesChange queues one upsert (stories)", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const note = { noteId: "n1", text: "hi", song: null, createdAt: "2026-01-01T00:00:00Z", seenAt: [] };
    await db.transaction((tx) => afterSentNotesChange(tx, acct.id, [], [note] as never, "prm-stories"));
    const ops = (await drafts()).flatMap((d) => d.ops) as Array<{ op: string }>;
    expect(ops.some((o) => o.op === "upsert")).toBe(true);
  });

  it("banned accounts and disabled runs queue nothing", async () => {
    const banned = await insertAccount({ bannedAt: new Date() });
    await afterAccountUpdate(banned, { nickname: "x" }, "manual");
    process.env.CENTRIFUGE_ENABLED = "false";
    const acct = await insertAccount();
    await afterAccountUpdate(acct, { nickname: "y" }, "manual");
    expect(await drafts()).toHaveLength(0);
  });
});
