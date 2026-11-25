import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { centrifugeOutbox } from "@shared/schema";
import { db } from "../../server/db";
import { enqueueCommit } from "../../server/centrifuge/outbox";
import { resetDb } from "../helpers/db";

describe("outbox", () => {
  const savedEnabled = process.env.CENTRIFUGE_ENABLED;

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
  });

  afterEach(() => {
    process.env.CENTRIFUGE_ENABLED = savedEnabled;
  });

  it("enqueueCommit inside a rolled-back transaction leaves no row", async () => {
    await expect(
      db.transaction(async (tx) => {
        const id = await enqueueCommit(
          tx,
          {
            localEntityId: "00000000-0000-4000-8000-000000000010",
            entityType: "social_account",
            entityId: "00000000-0000-4000-8000-000000000010",
            source: "manual",
            observedAt: new Date().toISOString(),
            ops: [{ op: "set", field: "bio", from: null, to: "hello" }],
          },
          "observation",
        );
        expect(id).not.toBeNull();
        throw new Error("force rollback");
      }),
    ).rejects.toThrow("force rollback");

    const rows = await db.select().from(centrifugeOutbox);
    expect(rows).toHaveLength(0);
  });

  it("disabled -> enqueueCommit is a no-op and returns null", async () => {
    process.env.CENTRIFUGE_ENABLED = "false";
    const id = await db.transaction((tx) =>
      enqueueCommit(
        tx,
        {
          localEntityId: "00000000-0000-4000-8000-000000000010",
          entityType: "social_account",
          entityId: "00000000-0000-4000-8000-000000000010",
          source: "manual",
          observedAt: new Date().toISOString(),
          ops: [],
        },
        "observation",
      ),
    );
    expect(id).toBeNull();
    const rows = await db.select().from(centrifugeOutbox);
    expect(rows).toHaveLength(0);
  });
});
