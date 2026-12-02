// Sends queued commits to Centrifuge (PLAN §7.1) and pushes edits straight through (§7.2).
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  accountSnapshotSchema,
  pushResponseSchema,
  type AccountSnapshot,
  type Commit,
  type PushResult,
  type UnsignedCommit,
} from "@centrifuge/protocol";
import { signCommit } from "@centrifuge/protocol/node";
import {
  centrifugeOutbox,
  instagramHighlights,
  socialAccountHistory,
  socialAccountPosts,
  socialAccounts,
} from "@shared/schema";
import { db } from "../db";
import { log } from "../vite";
import { noteSyncFailure, noteSyncSuccess } from "./cf-events";
import type { StoredDraft } from "./commit-builder";
import { centrifugeEnabled, getCentrifugeConfig } from "./config";
import type { DbExec } from "./db-exec";
import { getHandshake } from "./handshake";
import { cfAccountId, cfHighlightId, cfPostId } from "./ids";
import type { CommitDraft } from "./outbox";
import { getSendPolicy } from "./policies";
import { STATE_KEYS, getState } from "./state";
import { subscribeAccounts } from "./subscriptions";
import { CentrifugeHttpError, CentrifugeUnreachableError, cfRequest } from "./transport";

/** B18: at most this many commits per POST /v1/commits. */
export const PUSH_BATCH = 500;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
const MAX_UNKNOWN_PARENT_ATTEMPTS = 3;

type OutboxRow = typeof centrifugeOutbox.$inferSelect;
type PushResponse = { results: PushResult[] };

/** What one pushNow() run did: rows the server took (sent) and rows it rejected (failed or conflict). */
export type PushStats = { sent: number; rejected: number };

let running: Promise<PushStats> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let backoffMs = 0;

function pushLog(message: string): void {
  log(`[Centrifuge push] ${message}`);
}

/** Current back-off on top of the push interval (0 when healthy). Tests read it. */
export function pushBackoffMs(): number {
  return backoffMs;
}

/** Bumped by stopPushWorker so a cycle still in flight does not schedule the next one. */
let generation = 0;

/** Stops the timer (settings page save, remove, or turn off). Returns a promise that resolves once any in-flight cycle finishes. */
export function stopPushWorker(): Promise<void> {
  generation += 1;
  if (timer) clearTimeout(timer);
  timer = null;
  const inFlight = running;
  running = null;
  backoffMs = 0;
  return inFlight ? inFlight.then(() => undefined, () => undefined) : Promise.resolve();
}

export const resetPushWorkerForTests = stopPushWorker;

export function startPushWorker(): void {
  if (!centrifugeEnabled() || timer) return;
  const gen = generation;
  const schedule = () => {
    if (gen !== generation) return;
    const delay = getCentrifugeConfig().pushIntervalMs + backoffMs;
    timer = setTimeout(async () => {
      try {
        await pushNow();
      } catch (err) {
        pushLog(`cycle crashed: ${errMessage(err)}`);
      } finally {
        schedule();
      }
    }, delay);
    timer.unref?.();
  };
  schedule();
}

/** Runs cycles until the outbox has nothing more to send right now. Never runs two at once. */
export function pushNow(): Promise<PushStats> {
  if (running) return running;
  const gen = generation;
  running = (async () => {
    const stats: PushStats = { sent: 0, rejected: 0 };
    try {
      while (gen === generation && (await cycle(stats, gen))) {
        /* another cycle straight away (after an `exists` break, or a full batch) */
      }
    } finally {
      if (gen === generation) {
        running = null;
      }
    }
    return stats;
  })();
  return running;
}

/** Moves 'failed' rows back to 'pending' (Settings button, sub-plan 21). */
export async function retryFailed(): Promise<number> {
  const rows = await db
    .update(centrifugeOutbox)
    .set({ status: "pending", attempts: 0, lastError: null })
    .where(eq(centrifugeOutbox.status, "failed"))
    .returning({ id: centrifugeOutbox.id });
  return rows.length;
}

// ── Building commits ──────────────────────────────────────────────────────────

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Local entity id → Centrifuge id, by entity type. Analysis, merge and unmerge drafts already carry theirs. */
async function cfEntityId(draft: StoredDraft): Promise<string> {
  switch (draft.entityType) {
    case "social_account":
    case "follow_batch":
      return cfAccountId(draft.localEntityId);
    case "post":
      return cfPostId(draft.localEntityId);
    case "highlight":
      return cfHighlightId(draft.localEntityId);
    default:
      return draft.entityId;
  }
}

/** The head PRM last saw for an entity, or null. */
async function storedHead(entityType: string, localId: string, exec: DbExec = db): Promise<string | null> {
  if (entityType === "social_account" || entityType === "follow_batch") {
    const [r] = await exec
      .select({ h: socialAccounts.headCommitHash })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, localId))
      .limit(1);
    return r?.h ?? null;
  }
  if (entityType === "post") {
    const [r] = await exec
      .select({ h: socialAccountPosts.headCommitHash })
      .from(socialAccountPosts)
      .where(eq(socialAccountPosts.id, localId))
      .limit(1);
    return r?.h ?? null;
  }
  if (entityType === "highlight") {
    const [r] = await exec
      .select({ h: instagramHighlights.headCommitHash })
      .from(instagramHighlights)
      .where(eq(instagramHighlights.id, localId))
      .limit(1);
    return r?.h ?? null;
  }
  return null;
}

/**
 * Centrifuge ids and stored heads for a whole batch, one query per table instead of two per row.
 * Keys are `${table}:${localId}` with table social_account | post | highlight.
 */
async function loadBatchEntities(drafts: StoredDraft[]): Promise<Map<string, { cfId: string | null; head: string | null }>> {
  const byTable = { social_account: new Set<string>(), post: new Set<string>(), highlight: new Set<string>() };
  for (const d of drafts) {
    if (d.entityType === "social_account" || d.entityType === "follow_batch") byTable.social_account.add(d.localEntityId);
    else if (d.entityType === "post") byTable.post.add(d.localEntityId);
    else if (d.entityType === "highlight") byTable.highlight.add(d.localEntityId);
  }
  const out = new Map<string, { cfId: string | null; head: string | null }>();
  const put = (table: string, rows: { id: string; cfId: string | null; head: string | null }[]) => {
    for (const r of rows) out.set(`${table}:${r.id}`, { cfId: r.cfId, head: r.head });
  };
  if (byTable.social_account.size > 0) {
    put(
      "social_account",
      await db
        .select({ id: socialAccounts.id, cfId: socialAccounts.centrifugeId, head: socialAccounts.headCommitHash })
        .from(socialAccounts)
        .where(inArray(socialAccounts.id, [...byTable.social_account])),
    );
  }
  if (byTable.post.size > 0) {
    put(
      "post",
      await db
        .select({ id: socialAccountPosts.id, cfId: socialAccountPosts.centrifugeId, head: socialAccountPosts.headCommitHash })
        .from(socialAccountPosts)
        .where(inArray(socialAccountPosts.id, [...byTable.post])),
    );
  }
  if (byTable.highlight.size > 0) {
    put(
      "highlight",
      await db
        .select({ id: instagramHighlights.id, cfId: instagramHighlights.centrifugeId, head: instagramHighlights.headCommitHash })
        .from(instagramHighlights)
        .where(inArray(instagramHighlights.id, [...byTable.highlight])),
    );
  }
  return out;
}

/** Strips PRM bookkeeping and fills the fields the server needs. */
function toUnsigned(draft: StoredDraft, entityId: string, parentHash: string | null): UnsignedCommit {
  const { localEntityId: _l, expectedParentHash: _e, isCreate: _c, historyId: _h, ...rest } = draft;
  return {
    ...rest,
    entityId,
    parentHash,
    authorInstance: getCentrifugeConfig().instanceUuid,
    createdAt: new Date().toISOString(),
  };
}

function sign(unsigned: UnsignedCommit): Commit {
  return signCommit(unsigned, getCentrifugeConfig().privateKey);
}

async function postCommits(commits: Commit[]): Promise<PushResult[]> {
  const res = await cfRequest<PushResponse>("POST", "/v1/commits", {
    body: { commits },
    schema: pushResponseSchema as unknown as z.ZodType<PushResponse>,
    timeoutMs: 120_000,
  });
  return res.results;
}

/** Network errors and 5xx: the server is not answering properly, so retry later. */
function isTransient(err: unknown): boolean {
  return err instanceof CentrifugeUnreachableError || (err instanceof CentrifugeHttpError && err.status >= 500);
}

// ── Applying results ──────────────────────────────────────────────────────────

/** Records an accepted (or duplicate) commit on the local entity and its history row. */
async function applyAccepted(
  tx: DbExec,
  draft: StoredDraft,
  hash: string,
  serverEntityId: string | null,
): Promise<void> {
  const cfg = getCentrifugeConfig();
  if (draft.entityType === "social_account") {
    const nickname = await getState(STATE_KEYS.nickname, tx);
    await tx
      .update(socialAccounts)
      .set({
        headCommitHash: hash,
        lastUpdatedByInstance: cfg.instanceUuid,
        lastUpdatedByNickname: nickname,
        ...(draft.isCreate && serverEntityId ? { centrifugeId: serverEntityId } : {}),
      })
      .where(eq(socialAccounts.id, draft.localEntityId));
  } else if (draft.entityType === "post") {
    await tx
      .update(socialAccountPosts)
      .set({ headCommitHash: hash, ...(draft.isCreate && serverEntityId ? { centrifugeId: serverEntityId } : {}) })
      .where(eq(socialAccountPosts.id, draft.localEntityId));
  } else if (draft.entityType === "highlight") {
    await tx
      .update(instagramHighlights)
      .set({ headCommitHash: hash, ...(draft.isCreate && serverEntityId ? { centrifugeId: serverEntityId } : {}) })
      .where(eq(instagramHighlights.id, draft.localEntityId));
  }
  // follow_batch, analysis, merge: the account's own head doesn't move.

  if (draft.historyId) {
    await tx
      .update(socialAccountHistory)
      .set({ commitHash: hash, authorInstance: cfg.instanceUuid })
      .where(eq(socialAccountHistory.id, draft.historyId));
  }
}

async function markRow(tx: DbExec, id: number, set: Partial<OutboxRow>): Promise<void> {
  await tx.update(centrifugeOutbox).set(set).where(eq(centrifugeOutbox.id, id));
}

/** Reads the account's head from Centrifuge and stores it. Returns the head. */
async function refreshAccountHead(localId: string, cfId: string): Promise<string | null> {
  const snap = await cfRequest<AccountSnapshot>("GET", `/v1/accounts/${encodeURIComponent(cfId)}`, {
    schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot>,
  });
  await db.update(socialAccounts).set({ headCommitHash: snap.headHash }).where(eq(socialAccounts.id, localId));
  return snap.headHash;
}

/** B7: another instance created this entity first. Adopt its id and head. */
async function adoptExisting(draft: StoredDraft, existingId: string): Promise<void> {
  if (draft.entityType === "post") {
    // DECISION: posts have no snapshot read in sub-plan 19; the head stays null until the pull worker brings it.
    await db.update(socialAccountPosts).set({ centrifugeId: existingId }).where(eq(socialAccountPosts.id, draft.localEntityId));
    return;
  }
  if (draft.entityType === "highlight") {
    await db
      .update(instagramHighlights)
      .set({ centrifugeId: existingId })
      .where(eq(instagramHighlights.id, draft.localEntityId));
    return;
  }
  await db.update(socialAccounts).set({ centrifugeId: existingId }).where(eq(socialAccounts.id, draft.localEntityId));
  try {
    await refreshAccountHead(draft.localEntityId, existingId);
  } catch (err) {
    pushLog(`could not read head of adopted account ${existingId}: ${errMessage(err)}`);
  }
  try {
    await subscribeAccounts([draft.localEntityId]);
  } catch (err) {
    pushLog(`could not subscribe to adopted account ${existingId}: ${errMessage(err)}`);
  }
}

/**
 * One cycle. Returns true when another cycle should run straight away.
 */
async function cycle(stats: PushStats, gen: number): Promise<boolean> {
  if (!centrifugeEnabled() || gen !== generation) return false;
  if (!(await getState(STATE_KEYS.shareMode))) {
    try {
      await getHandshake(true);
    } catch (err) {
      await failCycle(err);
      return false;
    }
    if (!(await getState(STATE_KEYS.shareMode))) return false;
  }
  // Send policy "none": nothing goes out. Rows queued before the switch wait in the outbox until it changes.
  if ((await getSendPolicy()) === "none") return false;

  const rows = await db
    .select()
    .from(centrifugeOutbox)
    .where(and(eq(centrifugeOutbox.status, "pending"), ne(centrifugeOutbox.kind, "edit")))
    .orderBy(asc(centrifugeOutbox.id))
    .limit(PUSH_BATCH);
  if (rows.length === 0) {
    backoffMs = 0;
    // An empty outbox is a successful check: the status dot's "push" age counts from here.
    await noteSyncSuccess("push");
    return false;
  }

  // Build every commit first. Hashes chain within the batch per entity.
  const drafts = rows.map((row) => row.commit as StoredDraft);
  const entities = await loadBatchEntities(drafts);
  const heads = new Map<string, string | null>();
  /** Per row: index of the earlier row in this batch whose hash it was chained onto, or -1. */
  const chainedOnto: number[] = [];
  const lastIndex = new Map<string, number>();
  const commits: Commit[] = [];
  for (let i = 0; i < drafts.length; i++) {
    const draft = drafts[i];
    const key = `${draft.entityType === "follow_batch" ? "social_account" : draft.entityType}:${draft.localEntityId}`;
    const known = entities.get(key);
    const entityId =
      draft.entityType === "social_account" || draft.entityType === "follow_batch" || draft.entityType === "post" || draft.entityType === "highlight"
        ? (known?.cfId ?? draft.localEntityId)
        : await cfEntityId(draft);
    let parent: string | null;
    chainedOnto.push(-1);
    if (draft.isCreate) {
      parent = null;
    } else if (draft.entityType === "follow_batch") {
      // Centrifuge keeps follow lists on their own chain and takes them with no parent (B10); one that names
      // the account's head is rejected, since that chain has no head. It still waits on the account's
      // earlier commit in this batch, which may be its create.
      parent = null;
      chainedOnto[i] = lastIndex.get(key) ?? -1;
    } else if (heads.has(key)) {
      parent = heads.get(key) ?? null;
      chainedOnto[i] = lastIndex.get(key) ?? -1;
    } else {
      parent = known?.head ?? null;
    }
    const commit = sign(toUnsigned(draft, entityId, parent));
    commits.push(commit);
    // follow_batch and analysis are observations the server keeps off the entity's chain.
    if (draft.entityType !== "follow_batch" && draft.entityType !== "analysis") {
      heads.set(key, commit.hash);
      lastIndex.set(key, i);
    }
  }

  let results: PushResult[];
  try {
    results = await postCommits(commits);
  } catch (err) {
    await failCycle(err);
    return false;
  }

  let again = rows.length === PUSH_BATCH;
  /** Rows the server took onto the chain (accepted or duplicate); later rows chained onto any other row wait. */
  const landed = new Set<number>();
  for (let i = 0; i < rows.length && i < results.length; i++) {
    const row = rows[i];
    const draft = row.commit as StoredDraft;
    const result = results[i];
    if (result.status === "accepted" || result.status === "duplicate") landed.add(i);
    else if (chainedOnto[i] >= 0 && !landed.has(chainedOnto[i])) {
      // Signed onto an earlier commit in this batch that didn't land: its rejection is not this row's fault.
      // Leave it pending with its attempts untouched; next cycle rebuilds it on the real head.
      continue;
    }
    const sent = { status: "sent", result: result as unknown, sentAt: new Date(), lastError: null };
    if (result.status === "accepted" || result.status === "duplicate" || result.status === "redirected" || result.status === "exists") stats.sent += 1;

    if (result.status === "accepted" || result.status === "duplicate") {
      const serverId = result.status === "accepted" ? result.entityId : commits[i].entityId;
      await db.transaction(async (tx) => {
        await markRow(tx, row.id, sent);
        await applyAccepted(tx, draft, result.hash, serverId);
      });
    } else if (result.status === "redirected") {
      // Merged on Centrifuge; the pull worker brings the merge.
      await markRow(db, row.id, sent);
    } else if (result.status === "exists") {
      await markRow(db, row.id, sent);
      await adoptExisting(draft, result.existingId);
      // Everything after this row was signed with the old id; it stays pending and is rebuilt next cycle.
      again = true;
      break;
    } else if (result.status === "conflict") {
      pushLog(`unexpected conflict for outbox row ${row.id} (${draft.entityType} ${draft.localEntityId})`);
      await markRow(db, row.id, { status: "conflict", result: result as unknown, lastError: "conflict" });
      stats.rejected += 1;
    } else {
      let attempts = row.attempts + 1;
      const lastError = `${result.code}: ${result.message}`;
      pushLog(`rejected outbox row ${row.id} (${draft.entityType} ${draft.localEntityId}): ${lastError}`);
      let retry = false;
      if (result.code === "unknown_parent") {
        if (draft.entityType === "social_account") {
          try {
            // The head had moved on: retry on the new one without spending an attempt.
            if ((await refreshAccountHead(draft.localEntityId, commits[i].entityId)) !== commits[i].parentHash) attempts = row.attempts;
            retry = attempts < MAX_UNKNOWN_PARENT_ATTEMPTS;
          } catch (err) {
            pushLog(`head refresh failed for ${draft.localEntityId}: ${errMessage(err)}`);
          }
        } else {
          retry = attempts < MAX_UNKNOWN_PARENT_ATTEMPTS;
        }
      }
      await markRow(db, row.id, {
        status: retry ? "pending" : "failed",
        attempts,
        lastError,
        result: result as unknown,
      });
      if (!retry) stats.rejected += 1;
    }
  }

  backoffMs = 0;
  await noteSyncSuccess("push");
  return again;
}

async function failCycle(err: unknown): Promise<void> {
  const message = errMessage(err);
  if (isTransient(err)) {
    const base = getCentrifugeConfig().pushIntervalMs;
    backoffMs = Math.min(backoffMs ? backoffMs * 2 : base, MAX_BACKOFF_MS);
  }
  pushLog(`cycle failed: ${message}`);
  await noteSyncFailure("push", message);
}

// ── Edits ─────────────────────────────────────────────────────────────────────

/**
 * Pushes one edit chained onto the head the user saw (PLAN §7.2). Edits don't wait in the outbox.
 * Throws CentrifugeUnreachableError when the server can't be reached; the route returns 503 and
 * doesn't apply the edit.
 */
export async function pushEditNow(input: CommitDraft): Promise<PushResult> {
  if (!centrifugeEnabled()) throw new Error("Centrifuge is disabled");
  const draft = input as StoredDraft;

  // Earlier work for this entity goes first, so the head is current.
  await pushNow();
  const [waiting] = await db
    .select({ id: centrifugeOutbox.id })
    .from(centrifugeOutbox)
    .where(
      and(
        eq(centrifugeOutbox.localEntityId, draft.localEntityId),
        eq(centrifugeOutbox.status, "pending"),
        ne(centrifugeOutbox.kind, "edit"),
      ),
    )
    .limit(1);
  if (waiting) {
    throw new CentrifugeUnreachableError("Earlier changes to this account are still waiting to be sent");
  }

  const entityId = await cfEntityId(draft);
  const parent =
    draft.expectedParentHash !== undefined ? draft.expectedParentHash : await storedHead(draft.entityType, draft.localEntityId);
  const commit = sign(toUnsigned(draft, entityId, parent));

  let result: PushResult;
  try {
    [result] = await postCommits([commit]);
  } catch (err) {
    if (isTransient(err)) {
      await noteSyncFailure("push", errMessage(err));
      throw err instanceof CentrifugeUnreachableError ? err : new CentrifugeUnreachableError(errMessage(err));
    }
    throw err;
  }
  if (!result) throw new Error("Centrifuge returned no result for the edit");

  // Kept as a sent 'edit' row so the outbox is a full record of what this instance pushed.
  await db.transaction(async (tx) => {
    await tx.insert(centrifugeOutbox).values({
      kind: "edit",
      localEntityId: draft.localEntityId,
      commit: draft,
      status: result.status === "accepted" || result.status === "duplicate" ? "sent" : result.status === "conflict" ? "conflict" : "failed",
      attempts: 1,
      result: result as unknown,
      sentAt: new Date(),
      lastError: result.status === "rejected" ? `${result.code}: ${result.message}` : null,
    });
    if (result.status === "accepted") await applyAccepted(tx, draft, result.hash, result.entityId);
    else if (result.status === "duplicate") await applyAccepted(tx, draft, result.hash, null);
  });
  await noteSyncSuccess("push");
  return result;
}

/** Outbox rows by status, for tests and the Settings page. */
export async function outboxRows(localEntityId?: string): Promise<OutboxRow[]> {
  return db
    .select()
    .from(centrifugeOutbox)
    .where(localEntityId ? eq(centrifugeOutbox.localEntityId, localEntityId) : sql`true`)
    .orderBy(asc(centrifugeOutbox.id));
}
