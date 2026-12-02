import { desc, eq, isNotNull, like, sql } from "drizzle-orm";
import type { CentrifugeContentRefsStatus, CentrifugeStatus } from "@shared/centrifuge-status";
import {
  centrifugeBlocklist,
  centrifugeMediaJobs,
  centrifugeOutbox,
  centrifugeSyncState,
  socialAccounts,
} from "@shared/schema";
import { db } from "../db";
import { getPrmS3Config, prmS3RefsInfo } from "../prm-s3";
import { allBuckets } from "../prm-s3-buckets";
import { parkedByTypeName } from "./account-types";
import { centrifugeEnabled, getCentrifugeConfig } from "./config";
import { getHandshake } from "./handshake";
import { bootstrapJobStatus } from "./bootstrap-job";
import { BOOTSTRAP_KEYS } from "./bootstrap-steps/types";
import { STATE_KEYS, getNumberState, getState } from "./state";

export const ANALYSIS_STATE_KEYS = {
  skippedExisting: "analysis_skipped_existing",
  openClaims: "analysis_open_claims",
  pushed: "analysis_pushed",
} as const;

export type { CentrifugeStatus };

async function getContentRefsStatus(): Promise<CentrifugeContentRefsStatus> {
  let s3Cfg;
  try {
    s3Cfg = await getPrmS3Config();
  } catch {
    return { enabled: false, reason: "PRM-S3 not configured", buckets: {} };
  }
  if (!s3Cfg.isConfigured) {
    return { enabled: false, reason: "PRM-S3 not configured", buckets: {} };
  }

  let info = null;
  try {
    info = await prmS3RefsInfo();
  } catch {
    info = null;
  }
  if (!info) {
    return { enabled: false, reason: "PRM-S3 /_ref/info unavailable", buckets: {} };
  }

  const buckets: Record<string, string> = {};
  const ungrouped: string[] = [];
  for (const bucket of allBuckets(s3Cfg)) {
    const entry = info.buckets?.[bucket];
    if (typeof entry?.dedupGroup === "string" && entry.dedupGroup) {
      buckets[bucket] = entry.dedupGroup;
    } else {
      ungrouped.push(bucket);
    }
  }
  if (Object.keys(buckets).length === 0) {
    return { enabled: false, reason: "no dedup_group on PRM buckets", buckets: {} };
  }
  // Partly on: media bound for an ungrouped bucket still takes the byte path.
  const reason = ungrouped.length > 0 ? `no dedup_group on ${ungrouped.join(", ")}` : "on";
  return { enabled: true, reason, buckets };
}

export async function getStatus(): Promise<CentrifugeStatus> {
  if (!centrifugeEnabled()) {
    return { enabled: false };
  }

  let cfg: ReturnType<typeof getCentrifugeConfig>;
  try {
    cfg = getCentrifugeConfig();
  } catch {
    // Unusable endpoint: startCentrifuge logged why (once per config change) and started no workers.
    return { enabled: false };
  }

  let reachable = false;
  try {
    const hs = await getHandshake();
    reachable = hs !== null;
  } catch {
    reachable = false;
  }

  const [
    nickname,
    shareMode,
    pullMode,
    summariesEnabledRaw,
    lastPulledSeq,
    lastPushError,
    lastPullError,
    failingSince,
    hideBannedRaw,
    skippedExisting,
    openClaims,
    pushed,
    outboxRows,
    mediaJobRows,
    subscribedRes,
    sharedRes,
    deletedRes,
    applyErrorRows,
    parked,
    bootstrapRaw,
    contentRefs,
  ] = await Promise.all([
    getState(STATE_KEYS.nickname),
    getState(STATE_KEYS.shareMode),
    getState(STATE_KEYS.pullMode),
    getState(STATE_KEYS.summariesEnabled),
    getNumberState(STATE_KEYS.lastPulledSeq, 0),
    getState(STATE_KEYS.lastPushError),
    getState(STATE_KEYS.lastPullError),
    getState(STATE_KEYS.failingSince),
    getState(STATE_KEYS.hideBannedResults),
    getNumberState(ANALYSIS_STATE_KEYS.skippedExisting, 0),
    getNumberState(ANALYSIS_STATE_KEYS.openClaims, 0),
    getNumberState(ANALYSIS_STATE_KEYS.pushed, 0),
    db
      .select({
        status: centrifugeOutbox.status,
        count: sql<number>`count(*)::int`,
      })
      .from(centrifugeOutbox)
      .where(sql`${centrifugeOutbox.status} IN ('pending', 'failed', 'conflict')`)
      .groupBy(centrifugeOutbox.status),
    db
      .select({
        status: centrifugeMediaJobs.status,
        count: sql<number>`count(*)::int`,
      })
      .from(centrifugeMediaJobs)
      .where(sql`${centrifugeMediaJobs.status} IN ('pending', 'failed')`)
      .groupBy(centrifugeMediaJobs.status),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(socialAccounts)
      .where(eq(socialAccounts.centrifugeSubscribed, true)),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(socialAccounts)
      .where(isNotNull(socialAccounts.centrifugeId)),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(centrifugeBlocklist)
      .where(eq(centrifugeBlocklist.reason, "deleted")),
    db
      .select({
        key: centrifugeSyncState.key,
        value: centrifugeSyncState.value,
      })
      .from(centrifugeSyncState)
      .where(like(centrifugeSyncState.key, "apply_error:%"))
      .orderBy(desc(centrifugeSyncState.updatedAt))
      .limit(20),
    parkedByTypeName(),
    getState(BOOTSTRAP_KEYS.progress),
    getContentRefsStatus(),
  ]);

  let bootstrap: CentrifugeStatus["bootstrap"];
  try {
    bootstrap = bootstrapRaw ? JSON.parse(bootstrapRaw) : undefined;
  } catch {
    bootstrap = undefined;
  }

  const outbox = { pending: 0, failed: 0, conflict: 0 };
  for (const r of outboxRows) {
    if (r.status === "pending") outbox.pending = r.count;
    else if (r.status === "failed") outbox.failed = r.count;
    else if (r.status === "conflict") outbox.conflict = r.count;
  }

  const mediaJobs = { pending: 0, failed: 0 };
  for (const r of mediaJobRows) {
    if (r.status === "pending") mediaJobs.pending = r.count;
    else if (r.status === "failed") mediaJobs.failed = r.count;
  }

  const applyErrors: Array<{ seq: number; hash: string; message: string }> = [];
  for (const row of applyErrorRows) {
    const seqStr = row.key.slice("apply_error:".length);
    const seq = Number(seqStr);
    try {
      const parsed = JSON.parse(row.value) as { hash?: unknown; message?: unknown };
      applyErrors.push({
        seq: Number.isFinite(seq) ? seq : 0,
        hash: typeof parsed.hash === "string" ? parsed.hash : "",
        message: typeof parsed.message === "string" ? parsed.message : row.value,
      });
    } catch {
      applyErrors.push({
        seq: Number.isFinite(seq) ? seq : 0,
        hash: "",
        message: row.value,
      });
    }
  }

  return {
    enabled: true,
    reachable,
    nickname: nickname ?? undefined,
    shareMode: shareMode ?? undefined,
    pullMode: pullMode ?? undefined,
    summariesEnabled: summariesEnabledRaw !== null ? summariesEnabledRaw === "true" : undefined,
    url: cfg.url,
    instanceUuid: cfg.instanceUuid,
    lastPulledSeq,
    outbox,
    lastPushError,
    lastPullError,
    failingSince,
    applyErrors,
    subscribedCount: subscribedRes[0]?.count ?? 0,
    sharedCount: sharedRes[0]?.count ?? 0,
    mediaJobs,
    analysis: {
      skippedExisting,
      openClaims,
      pushed,
    },
    parked,
    deletedCount: deletedRes[0]?.count ?? 0,
    hideBannedResults: hideBannedRaw === "true",
    bootstrap,
    bootstrapJob: bootstrapJobStatus(),
    contentRefs,
  };
}
