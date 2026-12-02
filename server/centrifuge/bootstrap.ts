// Sub-plan 26: load what PRM already holds into Centrifuge. Resumable: each step keeps its own cursor or
// done-marker in centrifuge_sync_state, and `restart` clears them.
import { pool } from "../db";
import { centrifugeEnabled } from "./config";
import { getState, setState } from "./state";
import { runAccountStep, runTypeMigration } from "./bootstrap-steps/accounts";
import { runAnalysisStep } from "./bootstrap-steps/analysis";
import { runBackfillStep } from "./bootstrap-steps/backfill";
import { runFollowsStep } from "./bootstrap-steps/follows";
import { runSubscribeStep } from "./bootstrap-steps/subscribe";
import { BOOTSTRAP_KEYS, type StepContext, type StepResult } from "./bootstrap-steps/types";

export type { StepResult } from "./bootstrap-steps/types";

export interface BootstrapProgress {
  step: number;
  done: number;
  total: number;
  finishedAt: string | null;
}

/** Another bootstrap (in the PRM app or the CLI) holds the lock. */
export class BootstrapBusyError extends Error {
  constructor() {
    super("A bootstrap is already running, in the PRM app or from the command line");
    this.name = "BootstrapBusyError";
  }
}

/**
 * Postgres advisory lock key for the bootstrap ("CFBOOTST" in ASCII). Held on its own connection for the
 * whole run, so a second run in any process is refused. Postgres frees it if the process dies.
 */
const BOOTSTRAP_LOCK_KEY = "4847634957311693652";

const RUNNERS: Record<1 | 2 | 3 | 4 | 5 | 6, (ctx: StepContext) => Promise<StepResult>> = {
  1: runTypeMigration,
  2: runAccountStep,
  3: runSubscribeStep,
  4: runAnalysisStep,
  // After step 3, which subscribes the accounts whose older history this pulls.
  5: runBackfillStep,
  // After step 2, which creates the accounts the lists name.
  6: runFollowsStep,
};

/** Markers that say a step already finished; a step with one is skipped unless `restart`. */
const DONE_MARKERS: Partial<Record<number, string>> = {
  1: BOOTSTRAP_KEYS.step1Done,
  3: BOOTSTRAP_KEYS.step3Done,
  6: BOOTSTRAP_KEYS.step6Done,
};

async function writeProgress(p: BootstrapProgress): Promise<void> {
  await setState(BOOTSTRAP_KEYS.progress, JSON.stringify(p));
}

export async function readBootstrapProgress(): Promise<BootstrapProgress | null> {
  const raw = await getState(BOOTSTRAP_KEYS.progress);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BootstrapProgress;
  } catch {
    return null;
  }
}

/** Runs `fn` while holding the bootstrap lock. Throws BootstrapBusyError when another run holds it. */
async function withBootstrapLock<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  // A checked-out client that loses its connection emits 'error'; without a listener that crashes the process.
  // The lock goes with the connection, which only matters if a second run starts meanwhile.
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
    console.error(`[bootstrap] lock connection lost: ${err.message}`);
  };
  client.on("error", onError);
  try {
    const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1::bigint) as ok", [
      BOOTSTRAP_LOCK_KEY,
    ]);
    if (!rows[0]?.ok) throw new BootstrapBusyError();
    try {
      return await fn();
    } finally {
      if (!broken) {
        await client
          .query("select pg_advisory_unlock($1::bigint)", [BOOTSTRAP_LOCK_KEY])
          .catch((err: Error) => {
            broken = err;
          });
      }
    }
  } finally {
    client.off("error", onError);
    // A broken connection is destroyed instead of going back to the pool.
    client.release(broken);
  }
}

export async function runBootstrap(
  opts: {
    steps?: number[];
    restart?: boolean;
    log?: (s: string) => void;
    /** Checked between steps and between accounts. A stopped run keeps its place and resumes next time. */
    shouldStop?: () => boolean;
  } = {},
): Promise<StepResult[]> {
  if (!centrifugeEnabled()) throw new Error("Centrifuge is disabled");
  const log = opts.log ?? ((s: string) => console.log(s));
  const shouldStop = opts.shouldStop ?? (() => false);
  const steps = (opts.steps ?? [1, 2, 3, 4, 5, 6]).filter((s): s is 1 | 2 | 3 | 4 | 5 | 6 => s in RUNNERS).sort();

  return withBootstrapLock(async () => {
    if (opts.restart) {
      for (const key of Object.values(BOOTSTRAP_KEYS)) await setState(key, null);
    }

    const results: StepResult[] = [];
    for (const step of steps) {
      if (shouldStop()) {
        log(`[bootstrap] stopped before step ${step}`);
        results.push({ step, done: 0, skipped: 0, failed: 0, notes: ["stopped before it started"], stopped: true });
        return results;
      }
      const marker = DONE_MARKERS[step];
      if (marker && !opts.restart && (await getState(marker))) {
        log(`[bootstrap] step ${step}: already done, skipped (use --restart to run it again)`);
        results.push({ step, done: 0, skipped: 0, failed: 0, notes: ["already done"] });
        continue;
      }
      await writeProgress({ step, done: 0, total: 0, finishedAt: null });
      const result = await RUNNERS[step]({
        log,
        onProgress: (done, total) => writeProgress({ step, done, total, finishedAt: null }),
        shouldStop,
      });
      results.push(result);
      // A stopped run leaves its progress as it was, so Settings shows where it will resume.
      if (result.stopped) return results;
    }

    const last = steps[steps.length - 1] ?? 0;
    await writeProgress({ step: last, done: 0, total: 0, finishedAt: new Date().toISOString() });
    return results;
  });
}
