import { verify } from "node:crypto";
import type { z } from "zod";
import {
  canonicalize,
  keysResponseSchema,
  unsignedAlertFields,
  type Alert,
  type KeysResponse,
  type StoredCommit,
} from "@centrifuge/protocol";
import { toPublicKeyObject, verifyCommit } from "@centrifuge/protocol/node";
import { cfRequest } from "./transport";

const KEY_CACHE_TTL_MS = 10 * 60 * 1000;

type CachedKeys = {
  keys: KeysResponse["keys"];
  fetchedAt: number;
};

const keyCache = new Map<string, CachedKeys>();

export function clearKeyCache(): void {
  keyCache.clear();
}

async function getInstanceKeys(authorInstance: string): Promise<KeysResponse["keys"]> {
  const isServer = authorInstance === "centrifuge" || authorInstance === "server";
  const cacheKey = isServer ? "__server__" : authorInstance;
  const cached = keyCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < KEY_CACHE_TTL_MS) {
    return cached.keys;
  }

  const path = isServer
    ? "/v1/server-key"
    : `/v1/instances/${encodeURIComponent(authorInstance)}/keys`;

  const res = await cfRequest<KeysResponse>("GET", path, {
    schema: keysResponseSchema as unknown as z.ZodType<KeysResponse>,
  });

  keyCache.set(cacheKey, { keys: res.keys, fetchedAt: Date.now() });
  return res.keys;
}

function isRevokedAt(revokedAt: string | null, timestampIso: string): boolean {
  if (!revokedAt) return false;
  const revokedMs = Date.parse(revokedAt);
  const tsMs = Date.parse(timestampIso);
  if (!Number.isFinite(revokedMs) || !Number.isFinite(tsMs)) return false;
  return revokedMs <= tsMs;
}

/**
 * Verifies hash and signature. Keys come from GET /v1/instances/:uuid/keys (cached 10 min,
 * including revoked keys with dates) and GET /v1/server-key for authorInstance "centrifuge" / "server".
 * A commit signed by a key revoked before its createdAt fails.
 */
export async function verifyPulledCommit(
  c: StoredCommit,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let keys: KeysResponse["keys"];
  try {
    keys = await getInstanceKeys(c.authorInstance);
  } catch (err) {
    return {
      ok: false,
      reason: `key_fetch_failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (keys.length === 0) {
    return { ok: false, reason: "no_keys_for_author" };
  }

  let sawRevokedMatch = false;
  let lastReason = "bad_signature";

  for (const key of keys) {
    const res = verifyCommit(c, key.publicKey);
    if (!res.ok) {
      if (res.reason === "hash_mismatch") {
        return { ok: false, reason: "hash_mismatch" };
      }
      lastReason = res.reason;
      continue;
    }

    if (isRevokedAt(key.revokedAt, c.createdAt)) {
      sawRevokedMatch = true;
      continue;
    }

    return { ok: true };
  }

  return {
    ok: false,
    reason: sawRevokedMatch ? "key_revoked_before_commit" : lastReason,
  };
}

/**
 * Verifies an alert's signature against GET /v1/server-key (cached 10 min).
 */
export async function verifyAlert(alert: Alert): Promise<boolean> {
  if (!alert.signature) return false;
  let keys: KeysResponse["keys"];
  try {
    keys = await getInstanceKeys("centrifuge");
  } catch {
    return false;
  }

  const unsigned = unsignedAlertFields(alert);
  const payload = Buffer.from(canonicalize(unsigned), "utf8");
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(alert.signature, "base64");
  } catch {
    return false;
  }

  for (const key of keys) {
    if (isRevokedAt(key.revokedAt, alert.createdAt)) continue;
    try {
      const pub = toPublicKeyObject(key.publicKey);
      if (verify(null, payload, pub, sigBytes)) {
        return true;
      }
    } catch {
      // Try next key
    }
  }
  return false;
}
