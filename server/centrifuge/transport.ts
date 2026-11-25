import { z } from "zod";
import { errorBodySchema } from "@centrifuge/protocol";
import { signRequest } from "@centrifuge/protocol/node";
import { getCentrifugeConfig, type CentrifugeConfig } from "./config";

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

  const timeoutMs = opts.timeoutMs ?? 30_000;
  let res: Response;
  try {
    res = await fetch(`${cfg.url}${pathWithQuery}`, {
      method,
      headers,
      body: bodyBytes,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CentrifugeUnreachableError(`Centrifuge request failed (${method} ${pathWithQuery}): ${msg}`, {
      cause: err,
    });
  }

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
      if (rawText) message = rawText;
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

  try {
    return await fetch(`${cfg.url}${pathWithQuery}`, {
      method: "GET",
      headers: {
        ...headers,
        Accept: "text/event-stream",
      },
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CentrifugeUnreachableError(`Centrifuge SSE stream failed: ${msg}`, { cause: err });
  }
}
