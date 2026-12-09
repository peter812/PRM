// Bootstrap step 4: pull the history Centrifuge already holds for every account this PRM follows. Subscribing
// (step 3) only delivers commits made after it, so without this a new instance never sees older posts,
// stories, highlights or profile changes. Pull-side only; it pushes nothing.
import { backfillAccount, backfillCandidates } from "../backfill";
import { isBlocked } from "../blocklist";
import { getPullPolicy } from "../policies";
import { getState, setState } from "../state";
import { BOOTSTRAP_KEYS, type StepContext, type StepResult } from "./types";

const PAGE = 100;

export async function runBackfillStep(ctx: StepContext): Promise<StepResult> {
  const result: StepResult = { step: 4, done: 0, skipped: 0, failed: 0, notes: [] };

  if ((await getPullPolicy()) === "none") {
    result.notes.push("skipped: pull policy is none");
    ctx.log("[bootstrap] step 4: skipped, pull policy is none");
    return result;
  }

  let cursor = await getState(BOOTSTRAP_KEYS.step4Cursor);
  let historyRows = 0;
  let seen = 0;

  for (;;) {
    const batch = await backfillCandidates(cursor, PAGE);
    if (batch.length === 0) break;

    for (const acct of batch) {
      if (ctx.shouldStop?.()) {
        result.stopped = true;
        result.notes.push(`${historyRows} history rows`);
        ctx.log(`[bootstrap] step 4: stopped after ${seen} accounts`);
        return result;
      }
      try {
        if (await isBlocked(acct.centrifugeId)) {
          result.skipped++;
        } else {
          const r = await backfillAccount(acct.centrifugeId, acct.id);
          historyRows += r.historyRows;
          result.done++;
        }
      } catch (err) {
        result.failed++;
        ctx.log(`[bootstrap] step 4: ${acct.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      seen++;
      cursor = acct.id;
      await setState(BOOTSTRAP_KEYS.step4Cursor, cursor);
      await ctx.onProgress(seen, 0);
    }
  }

  await setState(BOOTSTRAP_KEYS.step4Cursor, null);
  result.notes.push(`${historyRows} history rows`);
  ctx.log(
    `[bootstrap] step 4: ${result.done} accounts backfilled, ${result.skipped} skipped, ${result.failed} failed, ${historyRows} history rows`,
  );
  return result;
}
