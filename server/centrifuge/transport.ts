import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { Agent } from "undici";
import { z } from "zod";
import { errorBodySchema } from "@centrifuge/protocol";
import { signRequest } from "@centrifuge/protocol/node";
import {
  allowPrivateCentrifugeUrl,
  getCentrifugeConfig,
  isPrivateOrReservedIp,
  validateCentrifugeUrlError,
  type CentrifugeConfig,
} from "./config";

export class CentrifugeHttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "CentrifugeHttpError";
  }
}

export class CentrifugeUnreachableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CentrifugeUnreachableError";
  }
}

/** The SSRF guard refused the endpoint URL. Its message is ours (no upstream text), safe to show. */
export class CentrifugeUrlBlockedError extends CentrifugeUnreachableError {}

/**
 * SSRF guard, checked where the socket connects (so DNS rebinding can't slip past an earlier check): no private /
 * loopback / link-local address unless allowPrivateCentrifugeUrl(). IP literals skip lookup; the URL check covers those.
 */
const cfDispatcher = new Agent({
  connect: {
    lookup(hostname, options, cb) {
      dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
        if (err) return cb(err, "", 0);
        if (!allowPrivateCentrifugeUrl() && (addrs.length === 0 || addrs.some((a) => isPrivateOrReservedIp(a.address)))) {
          return cb(new CentrifugeUrlBlockedError("Centrifuge URL resolved to a disallowed private/loopback/link-local IP"), "", 0);
        }
        if (options.all) (cb as unknown as (e: null, a: LookupAddress[]) => void)(null, addrs);
        else cb(null, addrs[0].address, addrs[0].family);
      });
    },
  },
});

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * fetch through the SSRF guard, no redirects. The URL check (http(s), no credentials, no private host name or IP
 * literal unless allowed) and a refused address throw CentrifugeUrlBlockedError; other failures throw `fail(err)`.
 */
export async function guardedFetch(url: string, init: RequestInit, fail: (err: unknown) => Error): Promise<Response> {
  const blocked = validateCentrifugeUrlError(url);
  if (blocked) throw new CentrifugeUrlBlockedError(blocked);
  try {
    return await fetch(url, { ...init, redirect: "error", dispatcher: cfDispatcher } as RequestInit);
  } catch (err) {
    throw err instanceof Error && err.cause instanceof CentrifugeUrlBlockedError ? err.cause : fail(err);
  }
}

function buildPathWithQuery(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  if (!path.startsWith("/v1/")) {
    throw new Error(`Centrifuge path must start with '/v1/': got '${path}'`);
  }
  if (!query) return path;

  const entries = Object.entries(query)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  if (entries.length === 0) return path;

  const qs = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}${qs}`;
}

/**
 * Signed request to the data port (B5). Body is JSON-stringified once and those exact bytes are signed and sent.
 * Parses the response with `schema`. Non-2xx -> CentrifugeHttpError from the error body.
 * Network error or timeout -> CentrifugeUnreachableError.
 */
export async function cfRequest<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  opts: {
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    schema: z.ZodType<T>;
    timeoutMs?: number;
    /** Sign and send with this endpoint instead of the one in use (the settings page's Test connection). */
    config?: CentrifugeConfig;
  },
): Promise<T> {
  const cfg = opts.config ?? getCentrifugeConfig();
  if (!cfg.enabled) {
    throw new Error("Centrifuge is disabled");
  }

  const pathWithQuery = buildPathWithQuery(path, opts.query);
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const bodyBytes = bodyStr !== undefined ? Buffer.from(bodyStr, "utf8") : undefined;

  const signedHeaders = signRequest({
    method,
    pathWithQuery,
    body: bodyBytes,
    instanceUuid: cfg.instanceUuid,
    privateKey: cfg.privateKey,
  });

  const headers: Record<string, string> = { ...signedHeaders };
  if (bodyBytes !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await guardedFetch(
    `${cfg.url}${pathWithQuery}`,
    { method, headers, body: bodyBytes, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) },
    (err) => new CentrifugeUnreachableError(`Centrifuge request failed (${method} ${pathWithQuery}): ${errText(err)}`, { cause: err }),
  );

  const rawText = await res.text();
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = res.statusText || `HTTP ${res.status}`;
    let details: unknown = undefined;
    try {
      const parsedJson = JSON.parse(rawText);
      const parsedErr = errorBodySchema.safeParse(parsedJson);
      if (parsedErr.success) {
        code = parsedErr.data.error.code;
        message = parsedErr.data.error.message;
        details = parsedErr.data.error.details;
      }
    } catch {
      // Do not reflect raw non-JSON upstream error bodies
    }
    throw new CentrifugeHttpError(res.status, code, message, details);
  }

  const json = rawText ? JSON.parse(rawText) : {};
  return opts.schema.parse(json);
}

/** Opens GET /v1/events with signed headers and returns the raw Response (for sub-plan 20's SSE reader). */
export async function cfOpenEventStream(signal: AbortSignal): Promise<Response> {
  const cfg = getCentrifugeConfig();
  if (!cfg.enabled) {
    throw new Error("Centrifuge is disabled");
  }

  const pathWithQuery = "/v1/events";
  const headers = signRequest({
    method: "GET",
    pathWithQuery,
    instanceUuid: cfg.instanceUuid,
    privateKey: cfg.privateKey,
  });

  return guardedFetch(
    `${cfg.url}${pathWithQuery}`,
    { method: "GET", headers: { ...headers, Accept: "text/event-stream" }, signal },
    (err) => new CentrifugeUnreachableError(`Centrifuge SSE stream failed: ${errText(err)}`, { cause: err }),
  );
}
