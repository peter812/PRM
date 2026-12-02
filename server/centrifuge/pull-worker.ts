import type { z } from "zod";
import {
  accountSnapshotSchema,
  mergeResponseSchema,
  pullResponseSchema,
  type AccountSnapshot,
  type MergeResponse,
  type PullResponse,
  type StoredCommit,
} from "@centrifuge/protocol";
import { db } from "../db";
import { log } from "../vite";
import { pollAlerts } from "./alerts";
import { applyAnalysisCommit } from "./analysis/apply";
import { applySnapshotRules } from "../social-account-history";
import { applyFollowBatchCommit, applySocialAccountCommit, extractHintFromOps } from "./apply-account";
import { isBlocked, isIdentityBlocked } from "./blocklist";
import { noteSyncFailure, noteSyncSuccess } from "./cf-events";
import { centrifugeEnabled, getCentrifugeConfig } from "./config";
import type { DbExec } from "./db-exec";
import { slugToTypeId } from "./fields-map";
import { onInstanceEvent, refreshInstanceNicknames, rememberNicknames } from "./instances";
import { matchAccount } from "./match";
import { applyRemoteMerge, applyRemoteUnmerge, type PrefetchedUnmergeData } from "./merge-commits";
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
export function stopPullWorker(): Promise<void> {
  generation += 1;
  if (pullTimer) clearTimeout(pullTimer);
  if (alertsTimer) clearInterval(alertsTimer);
  if (sweepTimer) clearInterval(sweepTimer);
  sseHandle?.stop();
  pullTimer = null;
  alertsTimer = null;
  sweepTimer = null;
  sseHandle = null;
  const inFlight = running;
  running = null;
  runAgain = false;
  backoffMs = 0;
  return inFlight ? inFlight.then(() => undefined, () => undefined) : Promise.resolve();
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
    (data) => {
      void onInstanceEvent(data).catch((err) => pullLog(`instance event failed: ${errMessage(err)}`));
    },
  );
  void refreshInstanceNicknames().catch((err) => pullLog(`nickname refresh failed: ${errMessage(err)}`));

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

type PrefetchedCommitData = {
  accountSnapshot?: AccountSnapshot | null;
  mergeIntoSnapshot?: AccountSnapshot | null;
  unmerge?: PrefetchedUnmergeData;
};

async function prefetchCommitData(c: StoredCommit): Promise<PrefetchedCommitData> {
  if (c.entityType === "social_account" && c.parentHash !== null) {
    const localId = await matchAccount(db, c.entityId, extractHintFromOps(c));
    if (!localId) {
      const snap = await cfRequest<AccountSnapshot>(
        "GET",
        `/v1/accounts/${encodeURIComponent(c.entityId)}`,
        { schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot> },
      );
      return { accountSnapshot: snap };
    }
  } else if (c.entityType === "merge") {
    const mergeOp = c.ops.find((o) => o.op === "merge");
    if (mergeOp && mergeOp.op === "merge") {
      const localA = await matchAccount(db, mergeOp.from);
      const localB = await matchAccount(db, mergeOp.into);
      if (localA && !localB) {
        const snap = await cfRequest<AccountSnapshot>(
          "GET",
          `/v1/accounts/${encodeURIComponent(mergeOp.into)}`,
          { schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot> },
        );
        return { mergeIntoSnapshot: snap };
      }
    }
  } else if (c.entityType === "unmerge") {
    const unmergeOp = c.ops.find((o) => o.op === "unmerge");
    if (unmergeOp && unmergeOp.op === "unmerge") {
      const mergeRes = await cfRequest<MergeResponse>(
        "GET",
        `/v1/merges/${encodeURIComponent(unmergeOp.mergeHash)}`,
        { schema: mergeResponseSchema as unknown as z.ZodType<MergeResponse> },
      );
      let snapA: AccountSnapshot | null = null;
      let snapB: AccountSnapshot | null = null;
      try {
        snapA = await cfRequest<AccountSnapshot>(
          "GET",
          `/v1/accounts/${encodeURIComponent(mergeRes.merge.fromId)}`,
          { schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot> },
        );
      } catch {
        // Account snapshot may not exist in minimal test setups
      }
      try {
        snapB = await cfRequest<AccountSnapshot>(
          "GET",
          `/v1/accounts/${encodeURIComponent(mergeRes.merge.intoId)}`,
          { schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot> },
        );
      } catch {
        // Account snapshot may not exist in minimal test setups
      }
      return { unmerge: { mergeRes, snapA, snapB } };
    }
  }
  return {};
}

/** Returns a follow batch's applied entry, for applySnapshotRules once `tx` commits. */
async function dispatchCommit(
  tx: DbExec,
  c: StoredCommit,
  createdStubs: string[],
  prefetched: PrefetchedCommitData,
) {
  switch (c.entityType) {
    case "social_account":
      await applySocialAccountCommit(tx, c, prefetched.accountSnapshot);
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
      await applyRemoteMerge(tx, c, prefetched.mergeIntoSnapshot);
      break;
    case "unmerge":
      if (!prefetched.unmerge) throw new Error(`no prefetched merge manifest for unmerge ${c.hash}`);
      await applyRemoteUnmerge(tx, c, createdStubs, prefetched.unmerge);
      break;
  }
}

async function runCycle(gen: number): Promise<number> {
  if (!centrifugeEnabled()) return 0;

  // Pull policy "none": don't pull. DECISION: the cursor stays put, so switching back later catches up on
  // what was committed meanwhile (the other policies skip commits for good, like blocked ones).
  const pullPolicy = await getPullPolicy();
  if (pullPolicy === "none") return 0;

  const myUuid = getCentrifugeConfig().instanceUuid;
  let totalApplied = 0;

  // A restart bumps `generation`: stop between commits so restartCentrifuge() isn't kept waiting on a long catch-up.
  while (gen === generation) {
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

    // Centrifuge resolves authorNickname live, so any new commit also carries a rename.
    await rememberNicknames(page.commits.map((c) => ({ uuid: c.authorInstance, nickname: c.authorNickname })));

    const createdStubs: string[] = [];

    let stoppedEarly = false;
    for (const c of page.commits) {
      if (gen !== generation) {
        stoppedEarly = true;
        break;
      }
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
        // Snapshots and merge manifests are fetched before the transaction opens: no HTTP while holding a connection.
        const allowed = await pullPolicyAllows(db, c, pullPolicy);
        const prefetched = allowed ? await prefetchCommitData(c) : {};
        await db.transaction(async (tx) => {
          if (allowed) {
            follows = (await dispatchCommit(tx, c, createdStubs, prefetched)) ?? null;
            applied = true;
          }
          await setState(STATE_KEYS.lastPulledSeq, String(c.seq), tx);
        });
        if (applied) totalApplied += 1;
        // Pulled edges get the same "me" rule a local import does, now that they are committed. It uses the
        // global db (not `tx`), so it can't join the transaction; a crash before it is healed by the full,
        // idempotent applyMeRule() db-init runs on every boot.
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

    // Stopped mid-page: the cursor already sits on the last handled commit, so the next run resumes there.
    if (!stoppedEarly) await setState(STATE_KEYS.lastPulledSeq, String(page.nextAfter));

    if (createdStubs.length > 0) {
      try {
        await subscribeAccounts([...new Set(createdStubs)]);
      } catch (err) {
        pullLog(`failed to subscribe ${createdStubs.length} new stubs: ${errMessage(err)}`);
      }
    }

    if (stoppedEarly || !page.hasMore) break;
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

  const gen = generation;
  running = (async () => {
    let applied = 0;
    try {
      do {
        runAgain = false;
        applied += await runCycle(gen);
      } while (runAgain && gen === generation);
    } finally {
      if (gen === generation) {
        running = null;
      }
    }
    return { applied };
  })();

  return running;
}
