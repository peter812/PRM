// Owned by sub-plan 23. Replace this stub.
import type { AnalysisKind, AnalysisTarget } from "@centrifuge/protocol";

export async function beforeAnalysisJob(_p: {
  target: AnalysisTarget;
  kind: AnalysisKind;
  localAccountId: string;
}): Promise<"run" | "skip"> {
  return "run";
}

export async function afterAnalysisJob(_p: {
  target: AnalysisTarget;
  kind: AnalysisKind;
  model: string;
  basedOn: string;
  result: unknown;
  localAccountId: string;
  subOf: { entityType: "social_account" | "post"; localEntityId: string };
}): Promise<void> {}
