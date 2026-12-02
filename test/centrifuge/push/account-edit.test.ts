import crypto from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { centrifugeOutbox, socialAccounts } from "@shared/schema";
import { db } from "../../../server/db";
import { pushAccountEdit } from "../../../server/centrifuge/account-edit";
import { resetCentrifugeConfigForTests } from "../../../server/centrifuge/config";
import { resetPushWorkerForTests } from "../../../server/centrifuge/push-worker";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { configureFor, getClosedPortUrl, isolateEnv, startFakeAndConfigure } from "../../helpers/fake";

describe("account edits", () => {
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
    await setState(STATE_KEYS.shareMode, "all");
  });

  async function onCentrifuge() {
    return insertAccount({ isPrivate: false, centrifugeId: crypto.randomUUID(), nickname: "Old" });
  }

  it("right head → pushed, head and edit row recorded", async () => {
    const acct = await onCentrifuge();
    const out = await pushAccountEdit({ id: acct.id, existing: acct, fields: { nickname: "New" } });
    expect(out.kind).toBe("pushed");
    const sent = fake.commits.at(-1)!;
    expect(sent.entityId).toBe(acct.centrifugeId);
    expect(sent.parentHash).toBeNull();
    expect(sent.ops).toEqual([{ op: "set", field: "nickname", from: "Old", to: "New" }]);
    const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acct.id));
    expect(row.headCommitHash).toBe(sent.hash);
    const rows = await db.select().from(centrifugeOutbox).orderBy(asc(centrifugeOutbox.id));
    expect(rows.map((r) => [r.kind, r.status])).toEqual([["edit", "sent"]]);
  });

  it("scripted conflict → conflict with the head, nothing saved locally", async () => {
    const acct = await onCentrifuge();
    const head = fake.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: acct.centrifugeId!,
      source: "manual",
      observedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ops: [{ op: "set", field: "nickname", from: "Old", to: "Remote" }],
    });
    fake.scriptPush([{ status: "conflict", head }]);
    const out = await pushAccountEdit({ id: acct.id, existing: acct, fields: { nickname: "New" } });
    expect(out.kind).toBe("conflict");
    const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, acct.id));
    expect(row.nickname).toBe("Old");
    expect(row.headCommitHash).toBeNull();
  });

  it("server down → unreachable", async () => {
    const acct = await onCentrifuge();
    process.env.CENTRIFUGE_URL = await getClosedPortUrl();
    resetCentrifugeConfigForTests();
    const out = await pushAccountEdit({ id: acct.id, existing: acct, fields: { nickname: "New" } });
    expect(out.kind).toBe("unreachable");
  });

  it("local when disabled, not an edit field, or not on Centrifuge", async () => {
    const acct = await onCentrifuge();
    expect((await pushAccountEdit({ id: acct.id, existing: acct, fields: { bio: "x" } })).kind).toBe("local");
    const fresh = await insertAccount({ isPrivate: false });
    expect((await pushAccountEdit({ id: fresh.id, existing: fresh, fields: { nickname: "N" } })).kind).toBe("local");
    process.env.CENTRIFUGE_ENABLED = "false";
    expect((await pushAccountEdit({ id: acct.id, existing: acct, fields: { nickname: "N" } })).kind).toBe("local");
    expect(fake.commits).toHaveLength(0);
  });
});
