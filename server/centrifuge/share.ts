import { eq } from "drizzle-orm";
import { socialAccounts } from "@shared/schema";
import { db } from "../db";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";
import { getSendPolicy, sendPolicyAllows, sendPolicyAllowsStubs } from "./policies";
import { STATE_KEYS, getState } from "./state";

type ShareRow = {
  isPrivate: boolean | null;
  shareToCentrifuge: boolean;
  mergedInto: string | null;
  bannedAt: Date | null;
  pendingTypeName: string | null;
  centrifugeId: string | null;
};

async function loadShareRow(accountId: string, exec: DbExec): Promise<ShareRow | null> {
  const [row] = await exec
    .select({
      isPrivate: socialAccounts.isPrivate,
      shareToCentrifuge: socialAccounts.shareToCentrifuge,
      mergedInto: socialAccounts.mergedInto,
      bannedAt: socialAccounts.bannedAt,
      pendingTypeName: socialAccounts.pendingTypeName,
      centrifugeId: socialAccounts.centrifugeId,
    })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, accountId))
    .limit(1);
  return row ?? null;
}

/** Merged, banned and parked accounts are never pushed. */
function isExcluded(row: ShareRow): boolean {
  return row.mergedInto !== null || row.bannedAt !== null || row.pendingTypeName !== null;
}

/** Pure share-mode rule (PLAN §5), exported for tests. */
export function shareModeAllows(mode: string | null, row: Pick<ShareRow, "isPrivate" | "shareToCentrifuge">): boolean {
  switch (mode) {
    case "public":
      return row.isPrivate === false;
    case "selected":
      return row.shareToCentrifuge === true;
    case "all":
      return true;
    default:
      // No handshake yet: share mode unknown, so nothing is pushable.
      return false;
  }
}

/**
 * PLAN §5. The server's share mode (handshake) and the local send policy (settings page) must both allow it.
 */
export async function mayPushAccount(accountId: string, exec: DbExec = db): Promise<boolean> {
  if (!centrifugeEnabled()) return false;
  const row = await loadShareRow(accountId, exec);
  if (!row || isExcluded(row)) return false;
  const mode = await getState(STATE_KEYS.shareMode, exec);
  if (!shareModeAllows(mode, row)) return false;
  return sendPolicyAllows(await getSendPolicy(exec), row);
}

/** Stubs (neighbour accounts) are pushed whatever the share mode (sub-plan 8's stub rule), unless the send policy is "none". */
export async function mayPushStub(accountId: string, exec: DbExec = db): Promise<boolean> {
  if (!centrifugeEnabled()) return false;
  const row = await loadShareRow(accountId, exec);
  if (!row || isExcluded(row)) return false;
  return sendPolicyAllowsStubs(await getSendPolicy(exec));
}
