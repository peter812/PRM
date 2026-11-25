import { eq } from "drizzle-orm";
import { centrifugeSyncState } from "@shared/schema";
import { db } from "../db";
import type { DbExec } from "./db-exec";

export const STATE_KEYS = {
  lastPulledSeq: "last_pulled_seq",
  lastAlertId: "last_alert_id",
  nickname: "nickname",
  shareMode: "share_mode",
  pullMode: "pull_mode",
  summariesEnabled: "summaries_enabled",
  serverPublicKey: "server_public_key",
  lastPushError: "last_push_error",
  lastPullError: "last_pull_error",
  lastPushAt: "last_push_at",
  lastPullAt: "last_pull_at",
  failingSince: "failing_since",
  hideBannedResults: "hide_banned_results",
  syncFailingEventId: "sync_failing_event_id",
} as const;

export async function getState(key: string, exec: DbExec = db): Promise<string | null> {
  const [row] = await exec
    .select({ value: centrifugeSyncState.value })
    .from(centrifugeSyncState)
    .where(eq(centrifugeSyncState.key, key))
    .limit(1);
  return row ? row.value : null;
}

export async function setState(key: string, value: string | null, exec: DbExec = db): Promise<void> {
  if (value === null) {
    await exec.delete(centrifugeSyncState).where(eq(centrifugeSyncState.key, key));
    return;
  }
  await exec
    .insert(centrifugeSyncState)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: centrifugeSyncState.key,
      set: { value, updatedAt: new Date() },
    });
}

export async function getNumberState(key: string, fallback: number, exec: DbExec = db): Promise<number> {
  const raw = await getState(key, exec);
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}
