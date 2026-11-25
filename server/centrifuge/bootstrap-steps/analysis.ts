// Bootstrap step 4 (sub-plan 26): share local analysis results. Needs sub-plan 23's gate and apply,
// which are still stubs, so the step reports itself skipped rather than doing half the work.
import type { StepContext, StepResult } from "./types";

export async function runAnalysisStep(ctx: StepContext): Promise<StepResult> {
  const note = "skipped: analysis hooks not built (sub-plan 23)";
  ctx.log(`[bootstrap] step 4: ${note}`);
  return { step: 4, done: 0, skipped: 0, failed: 0, notes: [note] };
}
