import { and, desc, eq, or, sql } from "drizzle-orm";
import { centrifugeBlocklist, type CentrifugeBlocklist, type SocialAccount } from "@shared/schema";
import { db } from "../db";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";
import { unsubscribeCentrifugeIds } from "./subscriptions";

const BATCH_SIZE = 1000;

export async function isBlocked(cfId: string, exec: DbExec = db): Promise<false | "deleted" | "banned"> {
  const [row] = await exec
    .select({ reason: centrifugeBlocklist.reason })
    .from(centrifugeBlocklist)
    .where(eq(centrifugeBlocklist.centrifugeId, cfId))
    .limit(1);
  if (!row) return false;
  return row.reason === "banned" ? "banned" : "deleted";
}

export async function isIdentityBlocked(
  p: {
    centrifugeId?: string | null;
    typeId?: string | null;
    platformUserId?: string | null;
    username?: string | null;
  },
  exec: DbExec = db,
): Promise<false | "deleted" | "banned"> {
  const conditions = [];
  if (p.centrifugeId) {
    conditions.push(eq(centrifugeBlocklist.centrifugeId, p.centrifugeId));
  }
  if (p.typeId && p.platformUserId) {
    conditions.push(
      and(
        eq(centrifugeBlocklist.typeId, p.typeId),
        eq(centrifugeBlocklist.platformUserId, p.platformUserId),
      ),
    );
  }
  if (p.typeId && p.username) {
    conditions.push(
      and(
        eq(centrifugeBlocklist.typeId, p.typeId),
        eq(sql`lower(${centrifugeBlocklist.username})`, p.username.toLowerCase()),
      ),
    );
  }
  if (conditions.length === 0) return false;

  const [row] = await exec
    .select({ reason: centrifugeBlocklist.reason })
    .from(centrifugeBlocklist)
    .where(conditions.length === 1 ? conditions[0] : or(...conditions))
    .limit(1);
  if (!row) return false;
  return row.reason === "banned" ? "banned" : "deleted";
}

/**
 * Called when the user deletes accounts in PRM (D25, D41): writes reason 'deleted' rows
 * (centrifuge_id, type, pk, username) and unsubscribes.
 */
export async function onLocalAccountsDeleted(
  rows: Array<Pick<SocialAccount, "id" | "centrifugeId" | "typeId" | "instagramUserId" | "username">>,
): Promise<void> {
  if (!centrifugeEnabled() || rows.length === 0) return;

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    await db.insert(centrifugeBlocklist).values(
      batch.map((r) => ({
        centrifugeId: r.centrifugeId ?? r.id,
        accountId: null,
        typeId: r.typeId ?? null,
        platformUserId: r.instagramUserId ?? null,
        username: r.username ?? null,
        reason: "deleted",
      })),
    );
  }

  const cfIds = rows.map((r) => r.centrifugeId ?? r.id);
  try {
    await unsubscribeCentrifugeIds(cfIds);
  } catch (err) {
    console.warn(
      `[Centrifuge] Failed to unsubscribe deleted accounts: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function listDeleted(): Promise<CentrifugeBlocklist[]> {
  return db
    .select()
    .from(centrifugeBlocklist)
    .where(eq(centrifugeBlocklist.reason, "deleted"))
    .orderBy(desc(centrifugeBlocklist.createdAt));
}

export async function forgetDeleted(id: string): Promise<void> {
  await db
    .delete(centrifugeBlocklist)
    .where(and(eq(centrifugeBlocklist.id, id), eq(centrifugeBlocklist.reason, "deleted")));
}
