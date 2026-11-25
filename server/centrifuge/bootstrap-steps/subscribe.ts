// Bootstrap step 3 (sub-plan 26): follow every visible account, then pull what Centrifuge has for them.
import { pullNow } from "../pull-worker";
import { setState } from "../state";
import { autoSubscribeSweep } from "../subscriptions";
import { BOOTSTRAP_KEYS, type StepContext, type StepResult } from "./types";

export async function runSubscribeStep(ctx: StepContext): Promise<StepResult> {
  // The sweep subscribes visible, unsubscribed accounts that are linked or shareable, 200 per call.
  const subscribed = await autoSubscribeSweep();
  await ctx.onProgress(subscribed, subscribed);
  const { applied } = await pullNow();
  await setState(BOOTSTRAP_KEYS.step3Done, new Date().toISOString());
  ctx.log(`[bootstrap] step 3: ${subscribed} accounts subscribed, ${applied} commits pulled`);
  return { step: 3, done: subscribed, skipped: 0, failed: 0, notes: [`${applied} commits pulled`] };
}
