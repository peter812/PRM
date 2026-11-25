import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ACCOUNT_TYPES } from "@centrifuge/protocol";
import { socialAccounts, socialAccountTypes } from "@shared/schema";
import { db } from "../../server/db";
import { storage } from "../../server/storage";
import {
  migrateAccountTypes,
  parkedByTypeName,
  seedAccountTypes,
  unparkAccounts,
} from "../../server/centrifuge/account-types";
import { slugToTypeId } from "../../server/centrifuge/fields-map";
import { resetDb } from "../helpers/db";

describe("account types", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(async () => {
    // nothing extra
  });

  it("seedAccountTypes is idempotent", async () => {
    await seedAccountTypes();
    await seedAccountTypes();
    const rows = await db.select().from(socialAccountTypes);
    expect(rows).toHaveLength(ACCOUNT_TYPES.length);
  });

  it("migrateAccountTypes maps aliases, parks unknown types, and deletes non-protocol rows", async () => {
    const xLegacy = await db
      .insert(socialAccountTypes)
      .values({ name: "X.com", color: "#111111" })
      .returning();
    const xTwitterLegacy = await db
      .insert(socialAccountTypes)
      .values({ name: "X / Twitter", color: "#222222" })
      .returning();
    const twitterLegacy = await db
      .insert(socialAccountTypes)
      .values({ name: "twitter", color: "#333333" })
      .returning();
    const githubLegacy = await db
      .insert(socialAccountTypes)
      .values({ name: "GitHub", color: "#444444" })
      .returning();
    const genericLegacy = await db
      .insert(socialAccountTypes)
      .values({ name: "Generic", color: "#555555" })
      .returning();

    const [a1] = await db
      .insert(socialAccounts)
      .values({ username: "u1", typeId: xLegacy[0].id })
      .returning();
    const [a2] = await db
      .insert(socialAccounts)
      .values({ username: "u2", typeId: xTwitterLegacy[0].id })
      .returning();
    const [a3] = await db
      .insert(socialAccounts)
      .values({ username: "u3", typeId: twitterLegacy[0].id })
      .returning();
    const [a4] = await db
      .insert(socialAccounts)
      .values({ username: "u4", typeId: githubLegacy[0].id })
      .returning();
    const [a5] = await db
      .insert(socialAccounts)
      .values({ username: "u5", typeId: genericLegacy[0].id })
      .returning();

    const res = await migrateAccountTypes();
    expect(res).toEqual({ remapped: 3, parked: 2 });

    const xId = slugToTypeId("x");
    for (const id of [a1.id, a2.id, a3.id]) {
      const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, id));
      expect(row.typeId).toBe(xId);
      expect(row.pendingTypeName).toBeNull();
    }

    const [row4] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, a4.id));
    expect(row4.typeId).toBeNull();
    expect(row4.pendingTypeName).toBe("GitHub");

    const [row5] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, a5.id));
    expect(row5.typeId).toBeNull();
    expect(row5.pendingTypeName).toBe("Generic");

    const remainingTypes = await db.select().from(socialAccountTypes);
    expect(remainingTypes).toHaveLength(ACCOUNT_TYPES.length);

    const parkedCounts = await parkedByTypeName();
    expect(parkedCounts).toEqual(
      expect.arrayContaining([
        { typeName: "GitHub", count: 1 },
        { typeName: "Generic", count: 1 },
      ]),
    );

    // Parked accounts don't appear in list queries
    const listed = await storage.getAllSocialAccounts();
    expect(listed.map((a) => a.username).sort()).toEqual(["u1", "u2", "u3"]);
    const paginated = await storage.getSocialAccountsPaginated({ offset: 0, limit: 50 });
    expect(paginated.map((a) => a.username).sort()).toEqual(["u1", "u2", "u3"]);
  });

  it("unparkAccounts un-parks when pending_type_name now matches a protocol type", async () => {
    const [parked] = await db
      .insert(socialAccounts)
      .values({ username: "parked_ig", typeId: null, pendingTypeName: "instagram" })
      .returning();

    const unparked = await unparkAccounts();
    expect(unparked).toBe(1);

    const [after] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, parked.id));
    expect(after.typeId).toBe(slugToTypeId("instagram"));
    expect(after.pendingTypeName).toBeNull();
  });
});
