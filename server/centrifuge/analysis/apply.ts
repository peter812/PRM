// Owned by sub-plan 23. Replace this stub.
import type { AnalysisCurrent, StoredCommit } from "@centrifuge/protocol";
import type { DbExec } from "../db-exec";

export async function applyAnalysisCommit(_tx: DbExec, _c: StoredCommit): Promise<void> {}

export async function applyAnalysisCurrent(_tx: DbExec, _items: AnalysisCurrent[]): Promise<void> {}

export async function onPulledImageLocal(_photoId: string): Promise<void> {}
