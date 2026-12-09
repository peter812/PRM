export interface StepResult {
  step: 1 | 2 | 3 | 4 | 5;
  done: number;
  skipped: number;
  failed: number;
  notes: string[];
  /** True when the run was asked to stop before this step finished; its cursor is saved, so it resumes. */
  stopped?: boolean;
}

export type Progress = (done: number, total: number) => Promise<void>;

export interface StepContext {
  log: (s: string) => void;
  onProgress: Progress;
  /** Checked between accounts. When it returns true the step saves its place and returns early. */
  shouldStop?: () => boolean;
}

/** Cursor and progress keys in centrifuge_sync_state (sub-plan 26). */
export const BOOTSTRAP_KEYS = {
  step1Done: "bootstrap_step1_done",
  step2Cursor: "bootstrap_step2_cursor",
  step3Done: "bootstrap_step3_done",
  // Named, not numbered: these steps were 5 and 6, and reusing those strings would resume from the wrong step's cursor.
  step4Cursor: "bootstrap_backfill_cursor",
  step5Cursor: "bootstrap_follows_cursor",
  step5Done: "bootstrap_follows_done",
  progress: "bootstrap_progress",
} as const;
