// Hooks for the account writers that don't go through the choke point (social-account-history.ts).
// docs/centrifuge-writer-audit.md lists every writer and which hook it calls. All are no-ops when
// Centrifuge is off, and none of them change what PRM writes to its own tables.
import { eq } from "drizzle-orm";
import { socialAccounts, type SentNote, type SocialAccount } from "@shared/schema";
import { db } from "../db";
import { ensureAccountCreated, enqueueAccountChanges } from "./account-commits";
import { isBannedImport } from "./bans-guard";
import { changedSentNotes, sentNotesUpsertOp } from "./commit-builder";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";
import { adoptFoundAccount, findOnCentrifuge } from "./link-account";
import { subscribeAccounts } from "./subscriptions";

function logFailure(what: string, err: unknown): void {
  console.error(`[Centrifuge] ${what}:`, err instanceof Error ? err.message : err);
}

/** Runs `fn` on the caller's transaction, or in a new one. */
async function onTx(exec: DbExec | undefined, fn: (tx: DbExec) => Promise<void>): Promise<void> {
  if (exec) await fn(exec);
  else await db.transaction((tx) => fn(tx));
}

async function banned(row: Pick<SocialAccount, "typeId" | "instagramUserId" | "username">): Promise<boolean> {
  const verdict = await isBannedImport({
    typeId: row.typeId,
    platformUserId: row.instagramUserId ?? null,
    username: row.username || null,
  });
  return verdict.banned;
}

/**
 * A new account row. First asks Centrifuge whether it already knows the account (pk, else username); if so the
 * row takes that Centrifuge id and head, and no create is queued. Otherwise queues its create commit when the
 * share mode and send policy allow it.
 * DECISION: a new account that isn't shared is not pushed as a stub here. It goes up as a stub only
 * when a follow batch names it (ensureStubsCreated), so PRM never announces accounts nobody linked to.
 * DECISION: the lookup runs before the transaction (5 s timeout) so no network call holds a transaction open,
 * except when the caller passes its own `exec`; a failed lookup just falls back to the create.
 */
export async function afterAccountInsert(row: SocialAccount, source: string, exec?: DbExec): Promise<void> {
  if (!centrifugeEnabled()) return;
  try {
    if (await banned(row)) return;
    const found = await findOnCentrifuge(row);
    let linked = false;
    await onTx(exec, async (tx) => {
      if (found) linked = await adoptFoundAccount(tx, row.id, found);
      await ensureAccountCreated(tx, row.id, source, new Date());
    });
    // With the caller's transaction the row may not be committed yet; the subscribe sweep picks it up then.
    if (linked && !exec) {
      await subscribeAccounts([row.id]).catch((err) => logFailure(`subscribe to linked account ${row.id} failed`, err));
    }
  } catch (err) {
    if (exec) throw err;
    logFailure(`create commit for ${row.id} failed`, err);
  }
}

/**
 * A direct write to shared columns. `before` is the row as the caller read it; `after` holds only the
 * fields it wrote. With `exec`, the commit joins the caller's transaction; without, it gets its own
 * (DECISION: a small window where the row is saved but the commit isn't, rather than wrapping writers
 * that never used a transaction).
 */
export async function afterAccountUpdate(
  before: SocialAccount,
  after: Partial<SocialAccount>,
  source: string,
  exec?: DbExec,
): Promise<void> {
  if (!centrifugeEnabled()) return;
  try {
    if (await banned({ ...before, ...after })) return;
    await onTx(exec, (tx) =>
      enqueueAccountChanges(tx, { localId: before.id, before, after, source, observedAt: new Date() }),
    );
  } catch (err) {
    if (exec) throw err;
    logFailure(`account commit for ${before.id} failed`, err);
  }
}

export async function readAccountRow(id: string): Promise<SocialAccount | undefined> {
  const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, id)).limit(1);
  return row;
}

/**
 * Same as afterAccountUpdate, for callers that only have the id. Pass `beforeRow` when the write has
 * already happened, or the read finds nothing changed.
 */
export async function afterAccountUpdateById(
  id: string,
  after: Partial<SocialAccount>,
  source: string,
  beforeRow?: SocialAccount,
): Promise<void> {
  if (!centrifugeEnabled()) return;
  const before = beforeRow ?? (await readAccountRow(id));
  if (before) await afterAccountUpdate(before, after, source);
}

/** B11: new or changed sent notes go up as one upsert, keyed by note id. Runs on the caller's tx. */
export async function afterSentNotesChange(
  tx: DbExec,
  localId: string,
  before: SentNote[] | null | undefined,
  after: SentNote[],
  source: string,
): Promise<void> {
  if (!centrifugeEnabled()) return;
  const changed = changedSentNotes(before, after);
  if (changed.length === 0) return;
  await enqueueAccountChanges(tx, {
    localId,
    before: {},
    after: {},
    extraOps: [sentNotesUpsertOp(changed)],
    source,
    observedAt: new Date(),
  });
}
