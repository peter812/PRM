import { z } from "zod";
import { parseConnectionString } from "@centrifuge/protocol";

export interface CentrifugeConfig {
  enabled: boolean;
  url: string; // data port base, no trailing slash, e.g. https://centrifuge.example.com
  instanceUuid: string;
  privateKey: string; // "ed25519:<base64>"
  pullIntervalMs: number; // default 60_000
  pushIntervalMs: number; // default 5_000
}

const positiveIntSchema = z.coerce.number().int().positive();

const enabledFieldsSchema = z.object({
  url: z.string().url("CENTRIFUGE_URL must be a valid URL"),
  instanceUuid: z.string().uuid("CENTRIFUGE_INSTANCE_UUID must be a valid UUID"),
  privateKey: z
    .string()
    .refine((v) => v.startsWith("ed25519:") && v.length > "ed25519:".length, {
      message: "CENTRIFUGE_PRIVATE_KEY must start with 'ed25519:'",
    }),
  pullIntervalMs: positiveIntSchema,
  pushIntervalMs: positiveIntSchema,
});

let cachedConfig: CentrifugeConfig | null = null;

/**
 * Where the connection comes from.
 * DECISION: `.env` wins when CENTRIFUGE_ENABLED=true (deploys that already use it keep working, and the
 * settings page shows it read-only). Otherwise the endpoint saved on /settings/centrifuge applies.
 */
export type CentrifugeConfigSource = "env" | "settings";

/** The endpoint saved on the settings page (centrifuge_sync_state config_* keys), held in memory. */
export interface StoredCentrifugeSettings {
  enabled: boolean;
  url: string;
  instanceUuid: string;
  privateKey: string;
  pullIntervalMs: number | null;
  pushIntervalMs: number | null;
}

let storedSettings: StoredCentrifugeSettings | null = null;

export function centrifugeConfigSource(): CentrifugeConfigSource {
  return process.env.CENTRIFUGE_ENABLED === "true" ? "env" : "settings";
}

/** Replaces the in-memory copy of the saved endpoint (settings.ts calls this on load and save). */
export function setStoredCentrifugeSettings(s: StoredCentrifugeSettings | null): void {
  storedSettings = s;
  cachedConfig = null;
}

export function getStoredCentrifugeSettings(): StoredCentrifugeSettings | null {
  return storedSettings;
}

/** true when CENTRIFUGE_ENABLED === "true", or when the saved endpoint is switched on. Never throws. */
export function centrifugeEnabled(): boolean {
  if (centrifugeConfigSource() === "env") return true;
  return storedSettings?.enabled === true;
}

/** Validates a full endpoint. Throws a zod error naming the bad field. */
export function validateCentrifugeEndpoint(p: {
  url: string;
  instanceUuid: string;
  privateKey: string;
  pullIntervalMs: number;
  pushIntervalMs: number;
}): CentrifugeConfig {
  const v = enabledFieldsSchema.parse(p);
  return { enabled: true, ...v, url: v.url.replace(/\/+$/, "") };
}

/**
 * The connection in use: `.env` (CENTRIFUGE_CONNECTION wins over the three separate keys) or the
 * saved endpoint. Cached. Throws a clear Error when enabled but incomplete.
 */
export function getCentrifugeConfig(): CentrifugeConfig {
  if (cachedConfig) return cachedConfig;
  if (centrifugeConfigSource() === "settings") {
    const s = storedSettings;
    const pullIntervalMs = s?.pullIntervalMs ?? 60_000;
    const pushIntervalMs = s?.pushIntervalMs ?? 5_000;
    if (!s?.enabled) {
      cachedConfig = { enabled: false, url: "", instanceUuid: "", privateKey: "", pullIntervalMs, pushIntervalMs };
      return cachedConfig;
    }
    cachedConfig = validateCentrifugeEndpoint({ url: s.url, instanceUuid: s.instanceUuid, privateKey: s.privateKey, pullIntervalMs, pushIntervalMs });
    return cachedConfig;
  }

  const enabled = centrifugeEnabled();
  const pullIntervalMs = process.env.CENTRIFUGE_PULL_INTERVAL_MS
    ? positiveIntSchema.parse(process.env.CENTRIFUGE_PULL_INTERVAL_MS)
    : 60_000;
  const pushIntervalMs = process.env.CENTRIFUGE_PUSH_INTERVAL_MS
    ? positiveIntSchema.parse(process.env.CENTRIFUGE_PUSH_INTERVAL_MS)
    : 5_000;

  if (!enabled) {
    cachedConfig = {
      enabled: false,
      url: "",
      instanceUuid: "",
      privateKey: "",
      pullIntervalMs,
      pushIntervalMs,
    };
    return cachedConfig;
  }

  let url = "";
  let instanceUuid = "";
  let privateKey = "";

  const conn = process.env.CENTRIFUGE_CONNECTION?.trim();
  if (conn) {
    const parsed = parseConnectionString(conn);
    url = parsed.dataUrl.replace(/\/+$/, "");
    instanceUuid = parsed.instanceUuid;
    privateKey = parsed.privateKey;
  } else {
    const missing: string[] = [];
    if (!process.env.CENTRIFUGE_URL?.trim()) missing.push("CENTRIFUGE_URL");
    if (!process.env.CENTRIFUGE_INSTANCE_UUID?.trim()) missing.push("CENTRIFUGE_INSTANCE_UUID");
    if (!process.env.CENTRIFUGE_PRIVATE_KEY?.trim()) missing.push("CENTRIFUGE_PRIVATE_KEY");
    if (missing.length > 0) {
      throw new Error(
        `CENTRIFUGE_ENABLED=true but Centrifuge config is incomplete: provide CENTRIFUGE_CONNECTION or set ${missing.join(", ")}`,
      );
    }
    url = process.env.CENTRIFUGE_URL!.trim().replace(/\/+$/, "");
    instanceUuid = process.env.CENTRIFUGE_INSTANCE_UUID!.trim();
    privateKey = process.env.CENTRIFUGE_PRIVATE_KEY!.trim();
  }

  const validated = enabledFieldsSchema.parse({
    url,
    instanceUuid,
    privateKey,
    pullIntervalMs,
    pushIntervalMs,
  });

  cachedConfig = {
    enabled: true,
    url: validated.url.replace(/\/+$/, ""),
    instanceUuid: validated.instanceUuid,
    privateKey: validated.privateKey,
    pullIntervalMs: validated.pullIntervalMs,
    pushIntervalMs: validated.pushIntervalMs,
  };
  return cachedConfig;
}

/** Tests only: clears the cache. */
export function resetCentrifugeConfigForTests(): void {
  cachedConfig = null;
  storedSettings = null;
}
