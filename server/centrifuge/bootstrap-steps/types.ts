export interface StepResult {
  step: 1 | 2 | 3 | 4 | 5 | 6;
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
  step4Cursor: "bootstrap_step4_cursor",
  step5Cursor: "bootstrap_step5_cursor",
  step6Cursor: "bootstrap_step6_cursor",
  step6Done: "bootstrap_step6_done",
  progress: "bootstrap_progress",
} as const;
