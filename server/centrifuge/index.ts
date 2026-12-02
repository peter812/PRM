import { log } from "../vite";
import { stopBootstrapJob, waitForBootstrapJob } from "./bootstrap-job";
import { centrifugeConfigSource, centrifugeEnabled, getCentrifugeConfig } from "./config";
import { clearHandshakeCache, getHandshake } from "./handshake";
import { startMediaJobs, stopMediaJobs } from "./media-jobs";
import { startPhashBackfill, stopPhashBackfill } from "./phash-backfill";
import { startPullWorker, stopPullWorker } from "./pull-worker";
import { startSlideBackfill, stopSlideBackfill } from "./slide-backfill";
import { startPushWorker, stopPushWorker } from "./push-worker";
import { loadCentrifugeSettings, recordSyncedEndpoint } from "./settings";

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Called once from server/index.ts, and again by restartCentrifuge. Reads the endpoint saved on
 * /settings/centrifuge (unless `.env` sets one), then starts the workers. Does nothing unless Centrifuge is enabled.
 * Never throws: logs and returns.
 */
export async function startCentrifuge(): Promise<void> {
  if (centrifugeConfigSource() === "settings") {
    try {
      await loadCentrifugeSettings();
    } catch (err) {
      log(`[Centrifuge] could not read saved settings: ${errMessage(err)}`);
    }
  }

  if (!centrifugeEnabled()) {
    log("[Centrifuge] disabled");
    return;
  }

  try {
    const cfg = getCentrifugeConfig();
    await recordSyncedEndpoint(cfg);
  } catch (err) {
    log(`[Centrifuge] endpoint is not usable: ${errMessage(err)}`);
    return;
  }

  try {
    await getHandshake(true);
  } catch (err) {
    log(`[Centrifuge] initial handshake failed: ${errMessage(err)}`);
  }

  try {
    startPushWorker();
    startPullWorker();
    startMediaJobs();
    // One-time: send Centrifuge the pHash of pictures pushed before intents carried one. A no-op once done.
    // Recurring: re-send slides whose upload failed, and send Instagram posts held back for having none.
    startPhashBackfill();
    startSlideBackfill();
  } catch (err) {
    log(`[Centrifuge] failed to start workers: ${errMessage(err)}`);
  }
}

/** Stops every worker and forgets the cached handshake. Synced data stays. */
export async function stopCentrifuge(): Promise<void> {
  // The endpoint may be changing or going away: a running bootstrap stops after its current account.
  stopBootstrapJob();
  const stops = [waitForBootstrapJob(), stopPushWorker(), stopPullWorker(), stopMediaJobs(), stopPhashBackfill(), stopSlideBackfill()];
  clearHandshakeCache();
  await Promise.all(stops);
}

/** After the settings page saves or removes the endpoint: stop, re-read, start. */
export async function restartCentrifuge(): Promise<void> {
  await stopCentrifuge();
  log("[Centrifuge] restarting with new settings");
  await startCentrifuge();
}
