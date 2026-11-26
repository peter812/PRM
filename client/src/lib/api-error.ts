export interface ParsedApiError {
  status: number | null;
  code: string | null;
  message: string;
}

/**
 * Parses errors thrown by `apiRequest` / `getQueryFn` (`"${status}: ${body}"`)
 * as well as plain `Error` instances and unknown thrown values.
 */
export function parseApiError(err: unknown): ParsedApiError {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";

  const match = raw.match(/^(\d{3}): ([\s\S]*)$/);
  if (!match) {
    return {
      status: null,
      code: null,
      message: raw,
    };
  }

  const status = Number(match[1]);
  const rawBody = match[2];

  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const body = parsed as Record<string, unknown>;
      const code = typeof body.code === "string" ? body.code : null;
      const candidate = body.error ?? body.message ?? body.code ?? rawBody;
      const message =
        typeof candidate === "string"
          ? candidate || rawBody
          : JSON.stringify(candidate);

      return {
        status,
        code,
        message,
      };
    }
  } catch {
    // Non-JSON response body; fall through to rawBody.
  }

  return {
    status,
    code: null,
    message: rawBody,
  };
}

/**
 * Extracts a human-readable error message from an unknown error,
 * falling back to `fallback` if no non-empty message can be derived.
 */
export function getApiErrorMessage(
  err: unknown,
  fallback = "An error occurred",
): string {
  const { message } = parseApiError(err);
  return message.trim().length > 0 ? message : fallback;
}
