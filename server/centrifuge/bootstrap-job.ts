// Runs the bootstrap (sub-plan 26) inside the PRM app, started from Settings → Centrifuge.
// In the app's own process its pushes go through the same pushNow() as the push worker, which never runs
// two cycles at once, so the app no longer has to be stopped. The bootstrap lock still keeps the CLI out.
import type { BootstrapJobStatus } from "@shared/centrifuge-status";
import { log } from "../vite";
import { BootstrapBusyError, runBootstrap } from "./bootstrap";
import { bootstrapTiming, clearBootstrapStats } from "./bootstrap-stats";
import { centrifugeEnabled } from "./config";

export type { BootstrapJobStatus };

let current: Promise<void> | null = null;
let stopRequested = false;
let last: Omit<BootstrapJobStatus, "state"> = {
  startedAt: null,
  endedAt: null,
  outcome: null,
  error: null,
  results: null,
};

function errMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // Drizzle wraps the Postgres error; its reason lives in `cause`.
  return err.cause instanceof Error ? `${err.message} — ${err.cause.message}` : err.message;
}

export function bootstrapJobStatus(): BootstrapJobStatus {
  const state = current ? (stopRequested ? "stopping" : "running") : "idle";
  return { state, ...last, results: last.results ? [...last.results] : null, timing: bootstrapTiming() };
}

/** Starts the bootstrap in the background. Returns false when one is already running in this process. */
export function startBootstrapJob(opts: { restart?: boolean } = {}): boolean {
  if (current) return false;
  if (!centrifugeEnabled()) throw new Error("Centrifuge is disabled");
  stopRequested = false;
  clearBootstrapStats();
  last = { startedAt: new Date().toISOString(), endedAt: null, outcome: null, error: null, results: null };
  log(`[bootstrap] started in the app${opts.restart ? " (restart: earlier progress forgotten)" : ""}`);

  current = (async () => {
    try {
      const results = await runBootstrap({
        restart: opts.restart,
        log: (s) => log(s),
        shouldStop: () => stopRequested,
      });
      last.results = results;
      last.outcome = results.some((r) => r.stopped) ? "stopped" : "finished";
      log(`[bootstrap] ${last.outcome}`);
    } catch (err) {
      last.outcome = "failed";
      last.error = err instanceof BootstrapBusyError ? err.message : `Bootstrap failed: ${errMessage(err)}`;
      log(`[bootstrap] ${last.error}`);
    } finally {
      last.endedAt = new Date().toISOString();
      stopRequested = false;
      current = null;
    }
  })();
  return true;
}

/**
 * Asks a running bootstrap to stop. It finishes the account it is on (its transaction saves the place),
 * then returns. Returns false when nothing is running.
 */
export function stopBootstrapJob(): boolean {
  if (!current) return false;
  stopRequested = true;
  log("[bootstrap] stop requested; finishing the current account");
  return true;
}

/** For tests and shutdown: resolves when the running bootstrap (if any) has returned. */
export async function waitForBootstrapJob(): Promise<void> {
  await current;
}
