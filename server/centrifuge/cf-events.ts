import { and, eq, sql } from "drizzle-orm";
import type { Alert } from "@centrifuge/protocol";
import { events, type EventLogEntry } from "@shared/schema";
import { db } from "../db";
import { logEntry, nextStepsXml } from "../events";
import { notifySms } from "../sms";
import { STATE_KEYS, getState, setState } from "./state";

export const CF_EVENT_TYPES = {
  alert: "centrifuge_alert",
  usernameReleased: "centrifuge_ban_username_released",
  bannedMerged: "centrifuge_banned_account_merged",
  unmerge: "centrifuge_unmerge",
  syncFailing: "centrifuge_sync_failing",
} as const;

const ONE_HOUR_MS = 60 * 60 * 1000;

export async function raiseAlertEvent(alert: Alert): Promise<string> {
  const [existing] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.type, CF_EVENT_TYPES.alert),
        sql`${events.log}->0->>'alertId' = ${alert.id}`,
      ),
    )
    .limit(1);

  if (existing) return existing.id;

  const firstEntry = {
    ...logEntry("created", { note: alert.body, data: { alertId: alert.id, link: alert.link, kind: alert.kind } }),
    alertId: alert.id,
  } as EventLogEntry;

  const steps = alert.link
    ? nextStepsXml(`Review Centrifuge alert: ${alert.link}`)
    : undefined;

  const [created] = await db
    .insert(events)
    .values({
      type: CF_EVENT_TYPES.alert,
      category: "application",
      severity: alert.severity,
      title: alert.title,
      subTitle: alert.body,
      log: [firstEntry],
      nextSteps: steps,
    })
    .returning({ id: events.id });

  notifySms(alert.severity, "centrifuge", alert.title);
  return created.id;
}

export async function markAlertEventAcknowledged(alertId: string): Promise<void> {
  const [existing] = await db
    .select({ id: events.id, log: events.log })
    .from(events)
    .where(
      and(
        eq(events.type, CF_EVENT_TYPES.alert),
        sql`${events.log}->0->>'alertId' = ${alertId}`,
      ),
    )
    .limit(1);

  if (!existing) return;

  const now = new Date();
  await db
    .update(events)
    .set({
      acknowledgedAt: now,
      updatedAt: now,
      log: [...existing.log, logEntry("acknowledged", { note: "Alert expired" })],
    })
    .where(eq(events.id, existing.id));
}

export async function raiseUsernameReleasedEvent(p: {
  username: string;
  bannedAccountId: string;
  newAccountId: string;
}): Promise<string> {
  const [created] = await db
    .insert(events)
    .values({
      type: CF_EVENT_TYPES.usernameReleased,
      category: "application",
      severity: "change",
      title: `@${p.username} now belongs to a different account`,
      subTitle: "Username released after ban",
      socialAccountIds: [p.newAccountId],
      log: [logEntry("created", { data: p })],
      nextSteps: nextStepsXml(`Open new account /social-accounts/${p.newAccountId}`),
    })
    .returning({ id: events.id });

  notifySms("change", "centrifuge", `@${p.username} now belongs to a different account`);
  return created.id;
}

export async function raiseBannedMergedEvent(p: {
  bannedAccountId: string;
  survivorAccountId: string;
}): Promise<string> {
  const [created] = await db
    .insert(events)
    .values({
      type: CF_EVENT_TYPES.bannedMerged,
      category: "application",
      severity: "change",
      title: "A banned account was merged on Centrifuge",
      socialAccountIds: [p.bannedAccountId, p.survivorAccountId],
      log: [logEntry("created", { data: p })],
      nextSteps: nextStepsXml(`Inspect survivor account /social-accounts/${p.survivorAccountId}`),
    })
    .returning({ id: events.id });

  notifySms("change", "centrifuge", "banned account merged");
  return created.id;
}

export async function raiseUnmergeEvent(p: {
  accountIds: [string, string];
  adminUsername: string;
  mergeHash: string;
}): Promise<string> {
  const [created] = await db
    .insert(events)
    .values({
      type: CF_EVENT_TYPES.unmerge,
      category: "application",
      severity: "change",
      title: "Merge undone on Centrifuge",
      subTitle: `by admin ${p.adminUsername}`,
      socialAccountIds: p.accountIds,
      log: [logEntry("created", { data: p })],
      nextSteps: nextStepsXml("Review the unmerged accounts and re-check any combined data"),
    })
    .returning({ id: events.id });

  notifySms("change", "centrifuge", `merge undone by ${p.adminUsername}`);
  return created.id;
}

/** Call on every push/pull failure. Raises the Event once failures have lasted > 1 h, then appends each new error to its log. */
export async function noteSyncFailure(kind: "push" | "pull", message: string): Promise<void> {
  const errKey = kind === "push" ? STATE_KEYS.lastPushError : STATE_KEYS.lastPullError;
  await setState(errKey, message);

  let failingSince = await getState(STATE_KEYS.failingSince);
  const now = new Date();
  if (!failingSince) {
    failingSince = now.toISOString();
    await setState(STATE_KEYS.failingSince, failingSince);
    return;
  }

  const elapsed = now.getTime() - Date.parse(failingSince);
  if (!Number.isFinite(elapsed) || elapsed < ONE_HOUR_MS) {
    return;
  }

  const openEventId = await getState(STATE_KEYS.syncFailingEventId);
  if (!openEventId) {
    const [created] = await db
      .insert(events)
      .values({
        type: CF_EVENT_TYPES.syncFailing,
        category: "application",
        severity: "critical",
        title: "Centrifuge sync is failing",
        subTitle: `${kind} sync failing for over 1 hour`,
        log: [logEntry("created", { note: `[${kind}] ${message}` })],
        nextSteps: nextStepsXml("Check Centrifuge status and errors at /settings/centrifuge"),
      })
      .returning({ id: events.id });
    await setState(STATE_KEYS.syncFailingEventId, created.id);
    notifySms("critical", "centrifuge", `failing to ${kind}`);
    return;
  }

  const [existing] = await db
    .select({ id: events.id, log: events.log })
    .from(events)
    .where(eq(events.id, openEventId))
    .limit(1);

  if (existing) {
    await db
      .update(events)
      .set({
        updatedAt: now,
        log: [...existing.log, logEntry("error", { note: `[${kind}] ${message}` })],
      })
      .where(eq(events.id, existing.id));
  }
}

/** Call on every push/pull success. If a sync-failing Event is open, append "Sync recovered" and forget it. */
export async function noteSyncSuccess(kind: "push" | "pull"): Promise<void> {
  const errKey = kind === "push" ? STATE_KEYS.lastPushError : STATE_KEYS.lastPullError;
  await setState(errKey, null);
  await setState(kind === "push" ? STATE_KEYS.lastPushAt : STATE_KEYS.lastPullAt, new Date().toISOString());

  const otherErrKey = kind === "push" ? STATE_KEYS.lastPullError : STATE_KEYS.lastPushError;
  const otherErr = await getState(otherErrKey);
  if (otherErr !== null) {
    return;
  }

  await setState(STATE_KEYS.failingSince, null);

  const openEventId = await getState(STATE_KEYS.syncFailingEventId);
  if (!openEventId) return;

  const [existing] = await db
    .select({ id: events.id, log: events.log })
    .from(events)
    .where(eq(events.id, openEventId))
    .limit(1);

  if (existing) {
    const now = new Date();
    await db
      .update(events)
      .set({
        updatedAt: now,
        log: [...existing.log, logEntry("recovered", { note: "Sync recovered" })],
      })
      .where(eq(events.id, existing.id));
  }

  await setState(STATE_KEYS.syncFailingEventId, null);
  notifySms("critical", "centrifuge", "sync recovered");
}
