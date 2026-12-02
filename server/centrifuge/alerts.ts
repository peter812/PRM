import { z } from "zod";
import { alertsResponseSchema, type AlertsResponse } from "@centrifuge/protocol";
import { log } from "../vite";
import { markAlertEventAcknowledged, raiseAlertEvent } from "./cf-events";
import { centrifugeEnabled } from "./config";
import { STATE_KEYS, getState, setState } from "./state";
import { cfRequest } from "./transport";
import { verifyAlert } from "./verify";

const ackResponseSchema = z.object({ ok: z.boolean() }).passthrough();

/**
 * GET /v1/alerts?after=<last_alert_id>; raises an Event per alert (cf-events.raiseAlertEvent, idempotent);
 * stores the newest id. Expired alerts (expiresAt in the past) → markAlertEventAcknowledged.
 */
export async function pollAlerts(): Promise<number> {
  if (!centrifugeEnabled()) return 0;

  const after = await getState(STATE_KEYS.lastAlertId);
  const res = await cfRequest<AlertsResponse>("GET", "/v1/alerts", {
    query: after ? { after } : undefined,
    schema: alertsResponseSchema as unknown as z.ZodType<AlertsResponse>,
  });

  let processed = 0;
  let newestId: string | null = null;

  for (const alert of res.alerts) {
    // Advance past a bad alert too, or it is re-fetched and logged every poll.
    newestId = alert.id;
    const valid = await verifyAlert(alert);
    if (!valid) {
      log(`[Centrifuge alerts] dropping alert ${alert.id}: invalid signature`);
      continue;
    }

    await raiseAlertEvent(alert);

    if (alert.expiresAt) {
      const expMs = Date.parse(alert.expiresAt);
      if (Number.isFinite(expMs) && expMs <= Date.now()) {
        await markAlertEventAcknowledged(alert.id);
      }
    }

    processed += 1;
  }

  if (newestId) {
    await setState(STATE_KEYS.lastAlertId, newestId);
  }

  return processed;
}

export async function ackAlert(alertId: string): Promise<void> {
  if (!centrifugeEnabled()) return;
  await cfRequest("POST", `/v1/alerts/${encodeURIComponent(alertId)}/ack`, {
    schema: ackResponseSchema,
  });
}
