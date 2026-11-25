import { eq, or } from "drizzle-orm";
import { instagramHighlights, socialAccountPosts, socialAccounts } from "@shared/schema";
import { db } from "../db";
import type { DbExec } from "./db-exec";

// PRM ids are uuids, so an account pushed from here keeps its local id as its Centrifuge id.
// A pulled account gets local id = Centrifuge id (sub-plan 20). Only after a B7 `exists`
// adoption does centrifuge_id differ from id.

/** Centrifuge id for a local account: centrifuge_id if set, else the local id (not yet pushed). */
export async function cfAccountId(localId: string, exec: DbExec = db): Promise<string> {
  const [row] = await exec
    .select({ centrifugeId: socialAccounts.centrifugeId })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localId))
    .limit(1);
  return row?.centrifugeId ?? localId;
}

/** Whether the account has a confirmed Centrifuge identity (centrifuge_id set). */
export async function isOnCentrifuge(localId: string, exec: DbExec = db): Promise<boolean> {
  const [row] = await exec
    .select({ centrifugeId: socialAccounts.centrifugeId })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localId))
    .limit(1);
  return !!row?.centrifugeId;
}

/** Local id for a Centrifuge account id, or null. Matches centrifuge_id, then id. */
export async function localAccountId(cfId: string, exec: DbExec = db): Promise<string | null> {
  const rows = await exec
    .select({ id: socialAccounts.id, centrifugeId: socialAccounts.centrifugeId })
    .from(socialAccounts)
    .where(or(eq(socialAccounts.centrifugeId, cfId), eq(socialAccounts.id, cfId)));
  return (rows.find((r) => r.centrifugeId === cfId) ?? rows[0])?.id ?? null;
}

export async function cfPostId(localId: string, exec: DbExec = db): Promise<string> {
  const [row] = await exec
    .select({ centrifugeId: socialAccountPosts.centrifugeId })
    .from(socialAccountPosts)
    .where(eq(socialAccountPosts.id, localId))
    .limit(1);
  return row?.centrifugeId ?? localId;
}

export async function localPostId(cfId: string, exec: DbExec = db): Promise<string | null> {
  const rows = await exec
    .select({ id: socialAccountPosts.id, centrifugeId: socialAccountPosts.centrifugeId })
    .from(socialAccountPosts)
    .where(or(eq(socialAccountPosts.centrifugeId, cfId), eq(socialAccountPosts.id, cfId)));
  return (rows.find((r) => r.centrifugeId === cfId) ?? rows[0])?.id ?? null;
}

export async function cfHighlightId(localId: string, exec: DbExec = db): Promise<string> {
  const [row] = await exec
    .select({ centrifugeId: instagramHighlights.centrifugeId })
    .from(instagramHighlights)
    .where(eq(instagramHighlights.id, localId))
    .limit(1);
  return row?.centrifugeId ?? localId;
}

export async function localHighlightId(cfId: string, exec: DbExec = db): Promise<string | null> {
  const rows = await exec
    .select({ id: instagramHighlights.id, centrifugeId: instagramHighlights.centrifugeId })
    .from(instagramHighlights)
    .where(or(eq(instagramHighlights.centrifugeId, cfId), eq(instagramHighlights.id, cfId)));
  return (rows.find((r) => r.centrifugeId === cfId) ?? rows[0])?.id ?? null;
}
