import type { z } from "zod";
import { pullResponseSchema, type PullResponse, type StoredCommit } from "@centrifuge/protocol";
import { db } from "../db";
import { log } from "../vite";
import { pollAlerts } from "./alerts";
import { applyAnalysisCommit } from "./analysis/apply";
import { applySnapshotRules } from "../social-account-history";
import { applyFollowBatchCommit, applySocialAccountCommit } from "./apply-account";
import { isBlocked, isIdentityBlocked } from "./blocklist";
import { noteSyncFailure, noteSyncSuccess } from "./cf-events";
import { centrifugeEnabled, getCentrifugeConfig } from "./config";
import type { DbExec } from "./db-exec";
import { slugToTypeId } from "./fields-map";
import { matchAccount } from "./match";
import { applyRemoteMerge, applyRemoteUnmerge } from "./merge-commits";
import { commitAccountId, getPullPolicy, pullPolicyAllows } from "./policies";
import { applyHighlightCommit, applyPostCommit } from "./posts-apply";
import { startSseClient } from "./sse-client";
import { STATE_KEYS, getNumberState, setState } from "./state";
import { autoSubscribeSweep, subscribeAccounts } from "./subscriptions";
import { CentrifugeHttpError, CentrifugeUnreachableError, cfRequest } from "./transport";
import { verifyPulledCommit } from "./verify";

const PULL_LIMIT = 500;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
const ALERTS_INTERVAL_MS = 5 * 60 * 1000;
const SUBSCRIBE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

let running: Promise<{ applied: number }> | null = null;
let runAgain = false;
let pullTimer: ReturnType<typeof setTimeout> | null = null;
let alertsTimer: ReturnType<typeof setInterval> | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let sseHandle: { stop(): void } | null = null;
let backoffMs = 0;

function pullLog(message: string): void {
  log(`[Centrifuge pull] ${message}`);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTransient(err: unknown): boolean {
  return (
    err instanceof CentrifugeUnreachableError ||
    (err instanceof CentrifugeHttpError && err.status >= 500)
  );
}

/** Bumped by stopPullWorker so a cycle still in flight does not schedule the next one. */
let generation = 0;

/** Stops the timers and the event stream (settings page save, remove, or turn off). */
export function stopPullWorker(): void {
  generation += 1;
  if (pullTimer) clearTimeout(pullTimer);
  if (alertsTimer) clearInterval(alertsTimer);
  if (sweepTimer) clearInterval(sweepTimer);
  sseHandle?.stop();
  pullTimer = null;
  alertsTimer = null;
  sweepTimer = null;
  sseHandle = null;
  running = null;
  runAgain = false;
  backoffMs = 0;
}

export const resetPullWorkerForTests = stopPullWorker;

export function startPullWorker(): void {
  if (!centrifugeEnabled() || pullTimer) return;

  sseHandle = startSseClient(
    () => {
      void pullNow();
    },
    () => {
      void pollAlerts().catch((err) => pullLog(`alert poll failed: ${errMessage(err)}`));
    },
  );

  const gen = generation;
  const schedulePull = () => {
    if (gen !== generation) return;
    const delay = getCentrifugeConfig().pullIntervalMs + backoffMs;
    pullTimer = setTimeout(async () => {
      try {
        await pullNow();
      } catch (err) {
        pullLog(`cycle crashed: ${errMessage(err)}`);
      } finally {
        schedulePull();
      }
    }, delay);
    pullTimer.unref?.();
  };
  schedulePull();

  void pollAlerts().catch((err) => pullLog(`initial alert poll failed: ${errMessage(err)}`));
  alertsTimer = setInterval(() => {
    void pollAlerts().catch((err) => pullLog(`alert poll failed: ${errMessage(err)}`));
  }, ALERTS_INTERVAL_MS);
  alertsTimer.unref?.();

  void autoSubscribeSweep().catch((err) => pullLog(`initial subscribe sweep failed: ${errMessage(err)}`));
  sweepTimer = setInterval(() => {
    void autoSubscribeSweep().catch((err) => pullLog(`subscribe sweep failed: ${errMessage(err)}`));
  }, SUBSCRIBE_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

async function isCommitBlocked(c: StoredCommit): Promise<boolean> {
  const acctCfId = commitAccountId(c);

  if (acctCfId && (await isBlocked(acctCfId))) {
    return true;
  }

  if (c.entityType === "social_account") {
    let typeSlug: string | undefined;
    let platformUserId: string | null | undefined;
    let username: string | null | undefined;
    for (const op of c.ops) {
      if (op.op !== "set") continue;
      if (op.field === "type_slug" && typeof op.to === "string") typeSlug = op.to;
      else if (op.field === "platform_user_id") platformUserId = (op.to as string | null) ?? null;
      else if (op.field === "username") username = (op.to as string | null) ?? null;
    }
    let typeId: string | null = null;
    if (typeSlug) {
      try {
        typeId = slugToTypeId(typeSlug as never);
      } catch {
        typeId = null;
      }
    }
    if (await isIdentityBlocked({ centrifugeId: acctCfId, typeId, platformUserId, username })) {
      return true;
    }
  }

  return false;
}

/** Returns a follow batch's applied entry, for applySnapshotRules once `tx` commits. */
async function dispatchCommit(tx: DbExec, c: StoredCommit, createdStubs: string[]) {
  switch (c.entityType) {
    case "social_account":
      await applySocialAccountCommit(tx, c);
      break;
    case "follow_batch":
      return applyFollowBatchCommit(tx, c, createdStubs);
    case "post": {
      const localAccountId = c.accountId ? await matchAccount(tx, c.accountId) : null;
      if (localAccountId) {
        await applyPostCommit(tx, c, localAccountId);
      }
      break;
    }
    case "highlight": {
      const localAccountId = c.accountId ? await matchAccount(tx, c.accountId) : null;
      if (localAccountId) {
        await applyHighlightCommit(tx, c, localAccountId);
      }
      break;
    }
    case "analysis":
      await applyAnalysisCommit(tx, c);
      break;
    case "merge":
      await applyRemoteMerge(tx, c);
      break;
    case "unmerge":
      await applyRemoteUnmerge(tx, c, createdStubs);
      break;
  }
}

async function runCycle(): Promise<number> {
  if (!centrifugeEnabled()) return 0;

  // Pull policy "none": don't pull. DECISION: the cursor stays put, so switching back later catches up on
  // what was committed meanwhile (the other policies skip commits for good, like blocked ones).
  const pullPolicy = await getPullPolicy();
  if (pullPolicy === "none") return 0;

  const myUuid = getCentrifugeConfig().instanceUuid;
  let totalApplied = 0;

  for (;;) {
    const after = await getNumberState(STATE_KEYS.lastPulledSeq, 0);
    let page: PullResponse;
    try {
      page = await cfRequest<PullResponse>("GET", "/v1/commits", {
        query: { after, limit: PULL_LIMIT },
        schema: pullResponseSchema as unknown as z.ZodType<PullResponse>,
      });
    } catch (err) {
      const msg = errMessage(err);
      if (isTransient(err)) {
        const base = getCentrifugeConfig().pullIntervalMs;
        backoffMs = Math.min(backoffMs ? backoffMs * 2 : base, MAX_BACKOFF_MS);
      }
      pullLog(`fetch failed: ${msg}`);
      await noteSyncFailure("pull", msg);
      return totalApplied;
    }

    const createdStubs: string[] = [];

    for (const c of page.commits) {
      if (c.authorInstance === myUuid) {
        await setState(STATE_KEYS.lastPulledSeq, String(c.seq));
        continue;
      }

      const verified = await verifyPulledCommit(c);
      if (!verified.ok) {
        pullLog(`commit seq=${c.seq} (${c.hash}) failed verification: ${verified.reason}`);
        await setState(`apply_error:${c.seq}`, JSON.stringify({ hash: c.hash, message: verified.reason }));
        await setState(STATE_KEYS.lastPulledSeq, String(c.seq));
        continue;
      }

      if (await isCommitBlocked(c)) {
        await setState(STATE_KEYS.lastPulledSeq, String(c.seq));
        continue;
      }

      try {
        let applied = false;
        let follows = null as Awaited<ReturnType<typeof dispatchCommit>>;
        await db.transaction(async (tx) => {
          if (await pullPolicyAllows(tx, c, pullPolicy)) {
            follows = (await dispatchCommit(tx, c, createdStubs)) ?? null;
            applied = true;
          }
          await setState(STATE_KEYS.lastPulledSeq, String(c.seq), tx);
        });
        if (applied) totalApplied += 1;
        // Pulled edges get the same "me" rule a local import does, now that they are committed.
        if (follows) {
          const { socialAccountId, entry } = follows;
          await applySnapshotRules({ socialAccountId }, entry).catch((err) =>
            pullLog(`me rule after commit seq=${c.seq} failed: ${errMessage(err)}`),
          );
        }
      } catch (err) {
        const msg = errMessage(err);
        pullLog(`commit seq=${c.seq} (${c.hash}) failed to apply: ${msg}`);
        await setState(`apply_error:${c.seq}`, JSON.stringify({ hash: c.hash, message: msg }));
        await setState(STATE_KEYS.lastPulledSeq, String(c.seq));
      }
    }

    await setState(STATE_KEYS.lastPulledSeq, String(page.nextAfter));

    if (createdStubs.length > 0) {
      try {
        await subscribeAccounts([...new Set(createdStubs)]);
      } catch (err) {
        pullLog(`failed to subscribe ${createdStubs.length} new stubs: ${errMessage(err)}`);
      }
    }

    if (!page.hasMore) break;
  }

  backoffMs = 0;
  await noteSyncSuccess("pull");
  return totalApplied;
}

export async function pullNow(): Promise<{ applied: number }> {
  if (!centrifugeEnabled()) return { applied: 0 };
  if (running) {
    runAgain = true;
    return running;
  }

  running = (async () => {
    let applied = 0;
    try {
      do {
        runAgain = false;
        applied += await runCycle();
      } while (runAgain);
    } finally {
      running = null;
    }
    return { applied };
  })();

  return running;
}
