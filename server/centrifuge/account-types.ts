import { and, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import { ACCOUNT_TYPES, matchAccountTypeByName } from "@centrifuge/protocol";
import { socialAccounts, socialAccountTypes } from "@shared/schema";
import { db } from "../db";
import { slugToTypeId } from "./fields-map";

/** Upserts the five protocol types with their fixed ids, names and colours (overwrites name/color). Runs whether Centrifuge is on or not. */
export async function seedAccountTypes(): Promise<void> {
  for (const t of ACCOUNT_TYPES) {
    await db
      .insert(socialAccountTypes)
      .values({
        id: t.prmId,
        name: t.name,
        color: t.color,
      })
      .onConflictDoUpdate({
        target: socialAccountTypes.id,
        set: {
          name: t.name,
          color: t.color,
        },
      });
  }
}

/**
 * One-time migration (idempotent): for every social_account_types row that is not a protocol id,
 * map it by name (matchAccountTypeByName). Mapped -> repoint accounts to the protocol id.
 * Unmapped -> park its accounts (pending_type_name = old name, type_id = null).
 * Then delete the non-protocol type rows.
 */
export async function migrateAccountTypes(): Promise<{ remapped: number; parked: number }> {
  const protocolIds = ACCOUNT_TYPES.map((t) => t.prmId);
  const nonProtocol = await db
    .select()
    .from(socialAccountTypes)
    .where(notInArray(socialAccountTypes.id, protocolIds));

  if (nonProtocol.length === 0) {
    return { remapped: 0, parked: 0 };
  }

  let remapped = 0;
  let parked = 0;

  await db.transaction(async (tx) => {
    for (const row of nonProtocol) {
      const slug = matchAccountTypeByName(row.name);
      if (slug) {
        const targetId = slugToTypeId(slug);
        const updated = await tx
          .update(socialAccounts)
          .set({ typeId: targetId, pendingTypeName: null })
          .where(eq(socialAccounts.typeId, row.id))
          .returning({ id: socialAccounts.id });
        remapped += updated.length;
      } else {
        const updated = await tx
          .update(socialAccounts)
          .set({ pendingTypeName: row.name, typeId: null })
          .where(eq(socialAccounts.typeId, row.id))
          .returning({ id: socialAccounts.id });
        parked += updated.length;
      }
    }

    await tx
      .delete(socialAccountTypes)
      .where(notInArray(socialAccountTypes.id, protocolIds));
  });

  return { remapped, parked };
}

/** On startup: un-park accounts whose pending_type_name now matches a protocol type. */
export async function unparkAccounts(): Promise<number> {
  const parkedRows = await db
    .select({ id: socialAccounts.id, pendingTypeName: socialAccounts.pendingTypeName })
    .from(socialAccounts)
    .where(isNotNull(socialAccounts.pendingTypeName));

  let count = 0;
  for (const row of parkedRows) {
    if (!row.pendingTypeName) continue;
    const slug = matchAccountTypeByName(row.pendingTypeName);
    if (!slug) continue;
    await db
      .update(socialAccounts)
      .set({ typeId: slugToTypeId(slug), pendingTypeName: null })
      .where(and(eq(socialAccounts.id, row.id), isNotNull(socialAccounts.pendingTypeName)));
    count++;
  }
  return count;
}

export async function parkedByTypeName(): Promise<Array<{ typeName: string; count: number }>> {
  const rows = await db
    .select({
      typeName: socialAccounts.pendingTypeName,
      count: sql<number>`count(*)::int`,
    })
    .from(socialAccounts)
    .where(isNotNull(socialAccounts.pendingTypeName))
    .groupBy(socialAccounts.pendingTypeName);

  return rows
    .filter((r): r is { typeName: string; count: number } => r.typeName !== null)
    .map((r) => ({ typeName: r.typeName, count: r.count }));
}
