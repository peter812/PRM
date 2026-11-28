// Helpers for background sweeps that make many Centrifuge calls. Centrifuge limits each instance to
// RATE_READ_PER_MIN calls a minute across every /v1 route (1200 by default), shared with the pull
// worker and media jobs, and answers 429 with a Retry-After once the minute's budget is spent.
import { CentrifugeHttpError } from "./transport";

const MAX_TRIES = 6;

export function isRateLimited(err: unknown): err is CentrifugeHttpError {
  return err instanceof CentrifugeHttpError && err.status === 429;
}

/** How long Centrifuge asked us to wait, from the error's details; a minute when it didn't say. */
function retryAfterMs(err: CentrifugeHttpError): number {
  const d = err.details as { retryAfterSeconds?: unknown } | undefined;
  const s = typeof d?.retryAfterSeconds === "number" && d.retryAfterSeconds > 0 ? d.retryAfterSeconds : 60;
  return Math.min(s, 120) * 1000 + Math.floor(Math.random() * 1000);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `fn`, waiting out a 429 and trying again. Rethrows the 429 after MAX_TRIES. */
export async function withRateLimitRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimited(err) || attempt >= MAX_TRIES) throw err;
      await sleep(retryAfterMs(err));
    }
  }
}

/**
 * Spaces calls at most `perSecond` a second across every caller of the returned function, so a
 * sweep leaves most of the per-minute budget to the regular workers.
 */
export function pacer(perSecond: number): () => Promise<void> {
  const gap = 1000 / perSecond;
  let nextAt = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, nextAt);
    nextAt = at + gap;
    if (at > now) await sleep(at - now);
  };
}
