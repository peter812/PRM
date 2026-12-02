// SMS alerts through an Android phone running SMS Gateway for Android
// (https://github.com/capcom6/android-sms-gateway), in its Local Server mode.
// Event producers call notifySms(severity, "{affected resource}", "{status message}");
// nothing is sent until the address, login and target number are all set, and
// events below the minimum severity (default: above info) are skipped.
import { EVENT_SEVERITIES, type EventSeverity } from "@shared/schema";
import { assertSafeServiceUrl } from "./utils/ssrf";
import { storage } from "./storage";

export const SMS_SETTING_KEYS = {
  address: "sms_gateway_address",
  username: "sms_gateway_username",
  password: "sms_gateway_password",
  phone: "sms_target_phone",
  minSeverity: "sms_min_severity",
} as const;

/** Events below this severity send no SMS unless the setting says otherwise. */
export const SMS_DEFAULT_MIN_SEVERITY: EventSeverity = "change";

/** "192.168.1.5" → "http://192.168.1.5:8080"; a scheme or port given is kept. */
function gatewayUrl(address: string): string {
  const withScheme = /^https?:\/\//i.test(address) ? address : `http://${address}`;
  const url = new URL(withScheme);
  if (!url.port && !/^https?:\/\/[^/]+:\d+/i.test(withScheme)) url.port = "8080";
  return url.origin;
}

/** Send one SMS now. Throws when unconfigured or the gateway refuses it. */
export async function sendSms(text: string): Promise<void> {
  const { address: a, username: u, password: pw, phone: ph } = SMS_SETTING_KEYS;
  const [address, username, password, phone] = await Promise.all([a, u, pw, ph].map((k) => storage.getAppSetting(k)));
  if (!address || !username || !password || !phone) throw new Error("SMS gateway is not configured");

  const baseUrl = gatewayUrl(address);
  await assertSafeServiceUrl(baseUrl, "SMS gateway address");

  const res = await fetch(`${baseUrl}/message`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    },
    body: JSON.stringify({ textMessage: { text }, phoneNumbers: [phone] }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error", // a redirect would replay Basic auth credentials to another host
  });
  if (!res.ok) throw new Error(`SMS gateway answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function meetsMinSeverity(severity: EventSeverity): Promise<boolean> {
  const setting = (await storage.getAppSetting(SMS_SETTING_KEYS.minSeverity)) as EventSeverity | null;
  const min = setting && EVENT_SEVERITIES.includes(setting) ? setting : SMS_DEFAULT_MIN_SEVERITY;
  return EVENT_SEVERITIES.indexOf(severity) >= EVENT_SEVERITIES.indexOf(min);
}

/**
 * Fire-and-forget event SMS: "{resource} - {status}", sent only when the event's
 * severity reaches the minimum setting. Never throws; silent when SMS isn't set up.
 */
export function notifySms(severity: EventSeverity, resource: string, status: string): void {
  meetsMinSeverity(severity)
    .then((ok) => (ok ? sendSms(`${resource} - ${status}`) : undefined))
    .catch((e: Error) => {
      if (e.message !== "SMS gateway is not configured") console.warn("[sms]", e.message);
    });
}
