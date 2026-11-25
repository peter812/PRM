import { log } from "../vite";
import { centrifugeEnabled } from "./config";
import { getHandshake } from "./handshake";
import { startMediaJobs } from "./media-jobs";
import { startPullWorker } from "./pull-worker";
import { startPushWorker } from "./push-worker";

/** Called once from server/index.ts. Does nothing unless Centrifuge is enabled. Never throws: logs and returns. */
export async function startCentrifuge(): Promise<void> {
  if (!centrifugeEnabled()) {
    log("[Centrifuge] disabled");
    return;
  }

  try {
    await getHandshake(true);
  } catch (err) {
    log(`[Centrifuge] initial handshake failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    startPushWorker();
    startPullWorker();
    startMediaJobs();
  } catch (err) {
    log(`[Centrifuge] failed to start workers: ${err instanceof Error ? err.message : String(err)}`);
  }
}
