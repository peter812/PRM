import type { z } from "zod";
import { handshakeResponseSchema, type HandshakeResponse } from "@centrifuge/protocol";
import { centrifugeEnabled } from "./config";
import { STATE_KEYS, setState } from "./state";
import { cfRequest } from "./transport";

const HANDSHAKE_TTL_MS = 5 * 60 * 1000;

let cached: { value: HandshakeResponse; fetchedAt: number } | null = null;

/** POST /v1/handshake (empty body), cached for 5 minutes. Returns null when Centrifuge is disabled. */
export async function getHandshake(force = false): Promise<HandshakeResponse | null> {
  if (!centrifugeEnabled()) return null;

  if (!force && cached && Date.now() - cached.fetchedAt < HANDSHAKE_TTL_MS) {
    return cached.value;
  }

  const res = await cfRequest<HandshakeResponse>("POST", "/v1/handshake", {
    schema: handshakeResponseSchema as unknown as z.ZodType<HandshakeResponse>,
  });

  cached = { value: res, fetchedAt: Date.now() };

  await Promise.all([
    setState(STATE_KEYS.nickname, res.nickname),
    setState(STATE_KEYS.shareMode, res.shareMode),
    setState(STATE_KEYS.pullMode, res.pullMode),
    setState(STATE_KEYS.summariesEnabled, String(res.summariesEnabled)),
    setState(STATE_KEYS.serverPublicKey, res.serverPublicKey),
  ]);

  return res;
}

/** Forgets the cached handshake (the endpoint changed). */
export function clearHandshakeCache(): void {
  cached = null;
}

export const resetHandshakeCacheForTests = clearHandshakeCache;
