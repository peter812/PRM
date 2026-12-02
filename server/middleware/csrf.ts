import type { Request, Response, NextFunction } from "express";

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function extractOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getAllowedOrigins(req: Request): Set<string> {
  const allowed = new Set<string>();

  const host = req.get("host")?.trim();
  if (host) {
    const protocol = req.protocol === "https" ? "https" : "http";
    try {
      const parsed = new URL(`${protocol}://${host}`);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        allowed.add(parsed.origin);
      }
    } catch {
      // Ignore malformed Host header
    }
  }

  for (const envUrl of [process.env.APP_BASE_URL, process.env.PUBLIC_URL]) {
    const trimmed = envUrl?.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        allowed.add(parsed.origin);
      }
    } catch {
      // Ignore malformed configured URL
    }
  }

  return allowed;
}

/**
 * CSRF protection for cookie-authenticated state-changing requests under /api.
 * Rejects cross-site / cross-origin POST, PUT, PATCH, and DELETE requests
 * based on Sec-Fetch-Site and Origin/Referer headers, while skipping
 * unauthenticated requests. Token-auth routes (e.g. /api/mcp) are public
 * paths in auth-setup.ts and never reach this check.
 */
export function csrfOriginCheck(req: Request, res: Response, next: NextFunction): void {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  if (typeof req.isAuthenticated === "function" && !req.isAuthenticated()) {
    next();
    return;
  }

  const secFetchSite = req.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    res.status(403).json({ error: "Cross-site request blocked" });
    return;
  }

  const rawOrigin = req.get("origin");
  const rawReferer = req.get("referer");
  const headerToCheck = rawOrigin !== undefined ? rawOrigin : rawReferer;

  if (headerToCheck === undefined) {
    if (secFetchSite !== "same-origin" && secFetchSite !== "none") {
      res.status(403).json({ error: "Missing request origin" });
      return;
    }
    next();
    return;
  }

  const requestOrigin = extractOrigin(headerToCheck);
  if (!requestOrigin) {
    res.status(403).json({ error: "Invalid request origin" });
    return;
  }

  const allowedOrigins = getAllowedOrigins(req);
  if (!allowedOrigins.has(requestOrigin)) {
    res.status(403).json({ error: "Cross-origin request blocked" });
    return;
  }

  next();
}
