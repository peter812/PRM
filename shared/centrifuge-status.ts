/** The bootstrap run inside the PRM app (server/centrifuge/bootstrap-job.ts). Kept in memory, so it resets when PRM restarts. */
export interface BootstrapJobStatus {
  state: "idle" | "running" | "stopping";
  startedAt: string | null;
  endedAt: string | null;
  /** How the last run in this process ended; null while it runs or before the first one. */
  outcome: "finished" | "stopped" | "failed" | null;
  error: string | null;
  results: Array<{ step: number; done: number; skipped: number; failed: number; notes: string[]; stopped?: boolean }> | null;
  /** Where step 2's time goes (server/centrifuge/bootstrap-stats.ts). Null until step 2 has run in this process. */
  timing?: BootstrapTiming | null;
}

export interface BootstrapTimingPhase {
  count: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
}

export interface BootstrapTiming {
  startedAt: string;
  endedAt: string | null;
  elapsedMs: number;
  /** The commit loop runs one thing at a time, so these add up to about elapsedMs. */
  loop: { readingPages: number; waitingForUploads: number; committing: number; drainingOutbox: number };
  /** Per-item work that runs many at a time; totals are summed across everything in flight. */
  phases: {
    accountChecks: BootstrapTimingPhase;
    centrifugeLookup: BootstrapTimingPhase;
    postRows: BootstrapTimingPhase;
    transferQueue: BootstrapTimingPhase;
    s3Read: BootstrapTimingPhase;
    uploadIntent: BootstrapTimingPhase;
    uploadPut: BootstrapTimingPhase;
  };
  totals: {
    accounts: number;
    images: number;
    imagesUploaded: number;
    imagesAlreadyThere: number;
    imagesFailed: number;
    bytesRead: number;
    bytesPut: number;
  };
  /** Over the last windowSec seconds (up to 60), plus overall averages. Mbps is megabits per second. */
  rates: {
    windowSec: number;
    accountsPerMin: number;
    imagesPerSec: number;
    readMbps: number;
    uploadMbps: number;
    overallAccountsPerMin: number;
    overallImagesPerSec: number;
  };
  now: {
    transfersActive: number;
    transfersQueued: number;
    transferLimit: number;
    accountsPreparing: number;
    accountsAhead: number;
    dbPool: { total: number; idle: number; waiting: number; max: number | null };
  };
  /** A plain-language guess at the bottleneck. */
  hint: string;
}

export interface CentrifugeContentRefsStatus {
  enabled: boolean;
  reason: string;
  buckets: Record<string, string>;
}

export interface CentrifugeStatus {
  enabled: boolean;
  reachable?: boolean; // handshake worked within the last 5 minutes
  nickname?: string;
  shareMode?: string;
  pullMode?: string;
  summariesEnabled?: boolean;
  url?: string;
  instanceUuid?: string;
  lastPulledSeq?: number;
  outbox?: { pending: number; failed: number; conflict: number };
  lastPushError?: string | null;
  lastPullError?: string | null;
  failingSince?: string | null;
  applyErrors?: Array<{ seq: number; hash: string; message: string }>; // apply_error:* keys, newest 20
  subscribedCount?: number; // count(*) where centrifuge_subscribed
  sharedCount?: number; // count(*) where centrifuge_id is not null
  mediaJobs?: { pending: number; failed: number };
  analysis?: { skippedExisting: number; openClaims: number; pushed: number };
  parked?: Array<{ typeName: string; count: number }>;
  deletedCount?: number;
  hideBannedResults?: boolean;
  bootstrap?: { step: number; done: number; total: number; finishedAt: string | null }; // bootstrap_progress (sub-plan 26)
  bootstrapJob?: BootstrapJobStatus;
  contentRefs?: CentrifugeContentRefsStatus;
}
