// When PRM creates a social account while connected to Centrifuge, ask Centrifuge whether it already knows
// that account (by pk, else username) and take its id, instead of announcing a duplicate create.
import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { z } from "zod";
import {
  accountSearchResponseSchema,
  accountSnapshotSchema,
  type AccountSearchResponse,
  type AccountSnapshot,
} from "@centrifuge/protocol";
import { socialAccounts, type SocialAccount } from "@shared/schema";
import { db } from "../db";
import { log } from "../vite";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";
import { typeIdToSlug } from "./fields-map";
import { subscribeAccounts } from "./subscriptions";
import { CentrifugeHttpError, cfRequest } from "./transport";

/** Short: the lookup runs while the user waits for the new account to save. */
const LOOKUP_TIMEOUT_MS = 5_000;

export interface FoundAccount {
  centrifugeId: string;
  headHash: string | null;
}

function linkLog(message: string): void {
  log(`[Centrifuge link] ${message}`);
}

/**
 * GET /v1/accounts/lookup for a new local row, then its head. Null when Centrifuge is off, the row has no
 * protocol type or identity, Centrifuge doesn't know it, or the call fails (never throws: a lookup must not
 * stop the account being saved).
 * DECISION: by pk when PRM has it, otherwise by username. A username can change hands; a pk can't.
 */
export async function findOnCentrifuge(
  row: Pick<SocialAccount, "id" | "typeId" | "instagramUserId" | "username" | "centrifugeId">,
): Promise<FoundAccount | null> {
  if (!centrifugeEnabled() || row.centrifugeId) return null;
  const type = typeIdToSlug(row.typeId);
  const pk = row.instagramUserId || undefined;
  const username = pk ? undefined : row.username || undefined;
  if (!type || (!pk && !username)) return null;

  let summary: AccountSearchResponse["items"][number] | undefined;
  try {
    const res = await cfRequest<AccountSearchResponse>("GET", "/v1/accounts/lookup", {
      query: { type, pk, username },
      schema: accountSearchResponseSchema as unknown as z.ZodType<AccountSearchResponse>,
      timeoutMs: LOOKUP_TIMEOUT_MS,
    });
    summary = res.items[0];
  } catch (err) {
    if (!(err instanceof CentrifugeHttpError && err.status === 404)) {
      linkLog(`lookup for new account ${row.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
  if (!summary || summary.id === row.id) return null;

  let headHash: string | null = null;
  try {
    const snap = await cfRequest<AccountSnapshot>("GET", `/v1/accounts/${encodeURIComponent(summary.id)}`, {
      schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot>,
      timeoutMs: LOOKUP_TIMEOUT_MS,
    });
    headHash = snap.headHash;
  } catch (err) {
    // DECISION: link anyway. The head is filled in by the next pulled commit or the push worker's conflict path.
    linkLog(`could not read head of ${summary.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { centrifugeId: summary.id, headHash };
}

/**
 * Sets the found Centrifuge id (and head) on the new row, in the caller's transaction, so the create that
 * follows sees an account that already exists and queues nothing. Returns false when another local row already
 * holds that Centrifuge id: the new row is a duplicate of it, and is left unlinked rather than stealing the id.
 */
export async function adoptFoundAccount(tx: DbExec, localId: string, found: FoundAccount): Promise<boolean> {
  const [other] = await tx
    .select({ id: socialAccounts.id })
    .from(socialAccounts)
    .where(
      and(
        ne(socialAccounts.id, localId),
        or(eq(socialAccounts.centrifugeId, found.centrifugeId), eq(socialAccounts.id, found.centrifugeId)),
      ),
    )
    .limit(1);
  if (other) {
    linkLog(`new account ${localId} is Centrifuge account ${found.centrifugeId}, already linked to local ${other.id}; not linked`);
    return false;
  }
  const updated = await tx
    .update(socialAccounts)
    .set({ centrifugeId: found.centrifugeId, headCommitHash: found.headHash })
    .where(and(eq(socialAccounts.id, localId), isNull(socialAccounts.centrifugeId)))
    .returning({ id: socialAccounts.id });
  return updated.length > 0;
}

/**
 * For writers that create an account outside afterAccountInsert (face review, inbox notes): after their
 * transaction commits, look the account up and link it. Never throws. A create they already queued then goes
 * out under the found id and the server answers "exists", which the push worker adopts (B7).
 */
export async function linkNewAccount(localId: string): Promise<void> {
  if (!centrifugeEnabled()) return;
  try {
    const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, localId)).limit(1);
    if (!row) return;
    const found = await findOnCentrifuge(row);
    if (!found) return;
    const linked = await db.transaction((tx) => adoptFoundAccount(tx, localId, found));
    if (linked) await subscribeAccounts([localId]);
  } catch (err) {
    linkLog(`could not link new account ${localId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
