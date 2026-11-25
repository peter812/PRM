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

/** true only when CENTRIFUGE_ENABLED === "true". Never throws. */
export function centrifugeEnabled(): boolean {
  return process.env.CENTRIFUGE_ENABLED === "true";
}

/**
 * Reads env once and caches it. CENTRIFUGE_CONNECTION wins over the three separate keys.
 * Throws a clear Error when enabled but incomplete.
 */
export function getCentrifugeConfig(): CentrifugeConfig {
  if (cachedConfig) return cachedConfig;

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
}
