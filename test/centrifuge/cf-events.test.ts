import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Alert } from "@centrifuge/protocol";
import { events } from "@shared/schema";
import { db } from "../../server/db";
import {
  CF_EVENT_TYPES,
  noteSyncFailure,
  noteSyncSuccess,
  raiseAlertEvent,
} from "../../server/centrifuge/cf-events";
import { STATE_KEYS, setState } from "../../server/centrifuge/state";
import { resetDb } from "../helpers/db";

const alert: Alert = {
  id: "alert-1",
  source: "admin",
  kind: "notice",
  severity: "warning",
  title: "Maintenance tonight",
  audience: "all",
  createdAt: new Date().toISOString(),
  signature: "sig",
};

describe("cf-events", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("alert Event is idempotent", async () => {
    const a = await raiseAlertEvent(alert);
    const b = await raiseAlertEvent(alert);
    expect(a).toBe(b);
    const rows = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.alert));
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe(alert.title);
    expect(rows[0].category).toBe("application");
    expect(rows[0].severity).toBe("warning");
    expect(rows[0].subTitle).toBeNull(); // the alert has no body
  });

  it("sync failure under 1 h raises nothing", async () => {
    await noteSyncFailure("push", "boom");
    await noteSyncFailure("push", "boom again");
    const rows = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.syncFailing));
    expect(rows).toHaveLength(0);
  });

  it("over 1 h raises one Event, appends later errors, and success appends 'Sync recovered'", async () => {
    await setState(STATE_KEYS.failingSince, new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
    await noteSyncFailure("pull", "first");
    await noteSyncFailure("pull", "second");

    let rows = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.syncFailing));
    expect(rows).toHaveLength(1);
    expect(rows[0].log).toHaveLength(2);

    await noteSyncSuccess("pull");
    rows = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.syncFailing));
    expect(rows).toHaveLength(1);
    expect(rows[0].log.at(-1)?.note).toBe("Sync recovered");
  });
});
