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
}
