import { createPublicKey } from "node:crypto";
import type { z } from "zod";
import { handshakeResponseSchema, parseConnectionString, type HandshakeResponse } from "@centrifuge/protocol";
import { toPrivateKeyObject } from "@centrifuge/protocol/node";
import { db } from "../db";
import {
  centrifugeConfigSource,
  getCentrifugeConfig,
  getStoredCentrifugeSettings,
  setStoredCentrifugeSettings,
  validateCentrifugeEndpoint,
  type CentrifugeConfig,
  type CentrifugeConfigSource,
  type StoredCentrifugeSettings,
} from "./config";
import { STATE_KEYS, getState, setState } from "./state";
import { cfRequest } from "./transport";

/**
 * The endpoint saved on /settings/centrifuge lives in centrifuge_sync_state next to the sync cursors.
 * DECISION: the private key is stored as plain text, the same as it is in `.env`; PRM has no secret store.
 * It is never sent back to the browser.
 */
export const CONFIG_KEYS = {
  enabled: "config_enabled",
  url: "config_url",
  instanceUuid: "config_instance_uuid",
  privateKey: "config_private_key",
  pullIntervalMs: "config_pull_interval_ms",
  pushIntervalMs: "config_push_interval_ms",
  /** "<url> <instance uuid>" of the endpoint the sync cursors belong to. Kept when the endpoint is removed. */
  syncedEndpoint: "config_synced_endpoint",
} as const;

function endpointKey(p: { url: string; instanceUuid: string }): string {
  return `${p.url.replace(/\/+$/, "")} ${p.instanceUuid}`;
}

/** Remembers which server and instance the cursors belong to. startCentrifuge calls this for env and saved endpoints. */
export async function recordSyncedEndpoint(cfg: { url: string; instanceUuid: string }): Promise<void> {
  if (!(await getState(CONFIG_KEYS.syncedEndpoint))) {
    await setState(CONFIG_KEYS.syncedEndpoint, endpointKey(cfg));
  }
}

/** Sync state that belongs to one Centrifuge server. Cleared when the endpoint moves to another server or instance. */
const ENDPOINT_STATE_KEYS = [
  STATE_KEYS.lastPulledSeq,
  STATE_KEYS.lastAlertId,
  STATE_KEYS.nickname,
  STATE_KEYS.shareMode,
  STATE_KEYS.pullMode,
  STATE_KEYS.summariesEnabled,
  STATE_KEYS.serverPublicKey,
  STATE_KEYS.lastPushError,
  STATE_KEYS.lastPullError,
  STATE_KEYS.failingSince,
] as const;

function numOrNull(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Reads the saved endpoint into memory. Called at startup and after every save. */
export async function loadCentrifugeSettings(): Promise<StoredCentrifugeSettings | null> {
  const [enabled, url, instanceUuid, privateKey, pull, push] = await Promise.all([
    getState(CONFIG_KEYS.enabled),
    getState(CONFIG_KEYS.url),
    getState(CONFIG_KEYS.instanceUuid),
    getState(CONFIG_KEYS.privateKey),
    getState(CONFIG_KEYS.pullIntervalMs),
    getState(CONFIG_KEYS.pushIntervalMs),
  ]);
  const anything = [enabled, url, instanceUuid, privateKey, pull, push].some((v) => v !== null);
  const s: StoredCentrifugeSettings | null = anything
    ? {
        enabled: enabled === "true",
        url: url ?? "",
        instanceUuid: instanceUuid ?? "",
        privateKey: privateKey ?? "",
        pullIntervalMs: numOrNull(pull),
        pushIntervalMs: numOrNull(push),
      }
    : null;
  setStoredCentrifugeSettings(s);
  return s;
}

/** `ed25519:<base64 SPKI>` for a private key, or null when the key doesn't parse. Register this on the Centrifuge admin. */
export function publicKeyFor(privateKey: string): string | null {
  if (!privateKey) return null;
  try {
    const der = createPublicKey(toPrivateKeyObject(privateKey)).export({ type: "spki", format: "der" });
    return `ed25519:${Buffer.from(der).toString("base64")}`;
  } catch {
    return null;
  }
}

export interface CentrifugeEndpointView {
  source: CentrifugeConfigSource;
  /** false when the source is env (edit .env and restart instead). */
  editable: boolean;
  enabled: boolean;
  url: string;
  instanceUuid: string;
  hasPrivateKey: boolean;
  publicKey: string | null;
  pullIntervalMs: number;
  pushIntervalMs: number;
  /** Why the endpoint in use can't be built (incomplete or invalid), if it can't. */
  error: string | null;
}

/** What the settings page shows. Never includes the private key. */
export function describeEndpoint(): CentrifugeEndpointView {
  const source = centrifugeConfigSource();
  let error: string | null = null;
  let cfg: CentrifugeConfig | null = null;
  try {
    cfg = getCentrifugeConfig();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  if (source === "env") {
    return {
      source,
      editable: false,
      enabled: true,
      url: cfg?.url ?? "",
      instanceUuid: cfg?.instanceUuid ?? "",
      hasPrivateKey: Boolean(cfg?.privateKey),
      publicKey: cfg ? publicKeyFor(cfg.privateKey) : null,
      pullIntervalMs: cfg?.pullIntervalMs ?? 60_000,
      pushIntervalMs: cfg?.pushIntervalMs ?? 5_000,
      error,
    };
  }

  const s = getStoredCentrifugeSettings();
  return {
    source,
    editable: true,
    enabled: s?.enabled ?? false,
    url: s?.url ?? "",
    instanceUuid: s?.instanceUuid ?? "",
    hasPrivateKey: Boolean(s?.privateKey),
    publicKey: s ? publicKeyFor(s.privateKey) : null,
    pullIntervalMs: s?.pullIntervalMs ?? 60_000,
    pushIntervalMs: s?.pushIntervalMs ?? 5_000,
    error,
  };
}

export interface EndpointInput {
  enabled?: boolean;
  /** centrifuge://<uuid>:<key>@host. Wins over url/instanceUuid/privateKey when given. */
  connectionString?: string;
  url?: string;
  instanceUuid?: string;
  /** Leave out (or empty) to keep the saved key. */
  privateKey?: string;
  pullIntervalMs?: number;
  pushIntervalMs?: number;
}

export class EndpointInputError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "EndpointInputError";
  }
}

/** Merges the input over the saved endpoint. Doesn't validate. */
export function mergeEndpoint(input: EndpointInput): StoredCentrifugeSettings {
  const saved = getStoredCentrifugeSettings();
  let url = input.url?.trim() ?? saved?.url ?? "";
  let instanceUuid = input.instanceUuid?.trim() ?? saved?.instanceUuid ?? "";
  let privateKey = input.privateKey?.trim() || saved?.privateKey || "";

  const conn = input.connectionString?.trim();
  if (conn) {
    try {
      const parsed = parseConnectionString(conn);
      url = parsed.dataUrl;
      instanceUuid = parsed.instanceUuid;
      privateKey = parsed.privateKey;
    } catch (err) {
      throw new EndpointInputError(
        "invalid_connection_string",
        `That connection string doesn't parse: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    enabled: input.enabled ?? saved?.enabled ?? false,
    url: url.replace(/\/+$/, ""),
    instanceUuid,
    privateKey,
    pullIntervalMs: input.pullIntervalMs ?? saved?.pullIntervalMs ?? null,
    pushIntervalMs: input.pushIntervalMs ?? saved?.pushIntervalMs ?? null,
  };
}

/** Full validation of an endpoint, including that the key is a real Ed25519 private key. */
export function validateEndpoint(s: StoredCentrifugeSettings): CentrifugeConfig {
  let cfg: CentrifugeConfig;
  try {
    cfg = validateCentrifugeEndpoint({
      url: s.url,
      instanceUuid: s.instanceUuid,
      privateKey: s.privateKey,
      pullIntervalMs: s.pullIntervalMs ?? 60_000,
      pushIntervalMs: s.pushIntervalMs ?? 5_000,
    });
  } catch (err) {
    const issues = (err as z.ZodError).issues;
    const message = issues?.length
      ? issues.map((i) => i.message.replace(/^CENTRIFUGE_[A-Z_]+ /, `${String(i.path[0])} `)).join("; ")
      : err instanceof Error
        ? err.message
        : String(err);
    throw new EndpointInputError("invalid_endpoint", message);
  }
  if (!publicKeyFor(cfg.privateKey)) {
    throw new EndpointInputError("invalid_endpoint", "privateKey is not a valid ed25519 private key");
  }
  return cfg;
}

/** Signed handshake against a candidate endpoint. Stores nothing. Throws CentrifugeHttpError / CentrifugeUnreachableError. */
export async function testEndpoint(cfg: CentrifugeConfig): Promise<HandshakeResponse> {
  return cfRequest<HandshakeResponse>("POST", "/v1/handshake", {
    schema: handshakeResponseSchema as unknown as z.ZodType<HandshakeResponse>,
    timeoutMs: 15_000,
    config: cfg,
  });
}

/**
 * True when saving `next` would point PRM at a different server or instance than the one it has synced with.
 * The cursors (last pulled seq, alert id) and handshake facts belong to the old one.
 */
export async function isEndpointChange(next: StoredCentrifugeSettings): Promise<boolean> {
  if (!next.url || !next.instanceUuid) return false;
  const synced = await getState(CONFIG_KEYS.syncedEndpoint);
  if (!synced || synced === endpointKey(next)) return false;
  return (await getState(STATE_KEYS.lastPulledSeq)) !== null;
}

/**
 * Saves the endpoint and reloads it into memory. With `resetSyncState`, clears the cursors and handshake facts too
 * (DECISION: outbox rows and the Centrifuge ids on local rows are kept; the new server rejects what it doesn't know
 * and those rows show under Apply errors / failed pushes).
 */
export async function saveEndpoint(s: StoredCentrifugeSettings, opts: { resetSyncState: boolean }): Promise<void> {
  await db.transaction(async (tx) => {
    await setState(CONFIG_KEYS.enabled, s.enabled ? "true" : "false", tx);
    await setState(CONFIG_KEYS.url, s.url || null, tx);
    await setState(CONFIG_KEYS.instanceUuid, s.instanceUuid || null, tx);
    await setState(CONFIG_KEYS.privateKey, s.privateKey || null, tx);
    await setState(CONFIG_KEYS.pullIntervalMs, s.pullIntervalMs ? String(s.pullIntervalMs) : null, tx);
    await setState(CONFIG_KEYS.pushIntervalMs, s.pushIntervalMs ? String(s.pushIntervalMs) : null, tx);
    if (opts.resetSyncState) {
      for (const key of ENDPOINT_STATE_KEYS) await setState(key, null, tx);
      await setState(CONFIG_KEYS.syncedEndpoint, s.url && s.instanceUuid ? endpointKey(s) : null, tx);
    }
  });
  await loadCentrifugeSettings();
}

/**
 * Forgets the saved endpoint and its error state. Synced records and the cursors stay, so adding the same endpoint
 * back carries on where it stopped; adding a different one asks to reset them (isEndpointChange).
 */
export async function clearEndpoint(): Promise<void> {
  await db.transaction(async (tx) => {
    for (const [name, key] of Object.entries(CONFIG_KEYS)) {
      if (name !== "syncedEndpoint") await setState(key, null, tx);
    }
    for (const key of [STATE_KEYS.lastPushError, STATE_KEYS.lastPullError, STATE_KEYS.failingSince]) {
      await setState(key, null, tx);
    }
  });
  await loadCentrifugeSettings();
}
