import fs from 'fs';
import dotenv from 'dotenv';

if (!fs.existsSync('/.dockerenv')) {
  dotenv.config({ override: true });
}
import express, { type Request, Response, NextFunction } from "express";
import compression from "compression";
import { setupAuth } from "./auth";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { initializeDatabase } from "./db-init";
import { startTaskWorker } from "./task-worker";
import { syncFaceCropStorage } from "./prm-s3";
import { startOsintScanRunner } from "./osint-scan-queue";
import { startSummaryRunner } from "./summary-queue";
import { startStoriesScheduler } from "./stories-scheduler";
import { startFaceAutoAssignScheduler } from "./recognition";
import { startFaceClusteringScheduler } from "./face-clusters";
import { startBackupScheduler } from "./backup-scheduler";
import { startCentrifuge } from "./centrifuge";
import { storage } from "./storage";
import { rateLimitMiddleware } from "./middleware/rate-limit";
import { etagMiddleware } from "./middleware/etag-cache";
import { prmS3DirectMiddleware } from "./middleware/prm-s3-direct";
import { requestIdMiddleware } from "./middleware/request-id";

const app = express();

// Node's requestTimeout is server-wide and raised to an hour below for scan bundles; every
// other request still gets Node's 5-minute default to finish sending its body.
const SCAN_UPLOAD = /^\/api\/v1\/tracking\/jobs\/[^/]+\/scan$/;
app.use((req, res, next) => {
  if (req.method === "POST" && SCAN_UPLOAD.test(req.path)) return next();
  const timer = setTimeout(() => {
    if (!req.complete) req.socket.destroy();
  }, 5 * 60_000);
  const clear = () => clearTimeout(timer);
  res.on("finish", clear);
  res.on("close", clear);
  next();
});

// --- Upgrade #10: Response compression (gzip/br) ---
// Compress responses with body size >= 1KB, but skip streaming endpoints
// (compression buffers the full response which defeats chunked streaming).
app.use(compression({
  threshold: 1024,
  filter: (req, res) => {
    if (req.path.endsWith("/stream")) return false;
    return compression.filter(req, res);
  },
}));

// Tracking scan bundles can be up to 100MB; keep the high limit scoped to that route
// while protecting all other endpoints with a safe 5MB default and no rawBody buffer duplication.
const scanJsonParser = express.json({ limit: '100mb' });
const defaultJsonParser = express.json({ limit: '5mb' });
app.use((req, res, next) => {
  if (req.method === "POST" && SCAN_UPLOAD.test(req.path)) {
    return scanJsonParser(req, res, next);
  }
  return defaultJsonParser(req, res, next);
});
app.use(express.urlencoded({ limit: '5mb', extended: false }));

// --- Upgrade #8 (partial): Request ID middleware ---
app.use(requestIdMiddleware);

// --- Upgrade #4: ETag / If-None-Match caching ---
app.use(etagMiddleware);

// Middleware to bypass auth if DISABLE_AUTH is set.
// Guarded to non-production environments so a stray DISABLE_AUTH=true in
// production can never bypass authentication. Registered before setupAuth so
// the /api/user route it defines sees the mock user too; passport's
// initialize/session leave an already-set req.user alone.
app.use((req, res, next) => {
  if (process.env.DISABLE_AUTH === 'true' && process.env.NODE_ENV !== 'production') {
    // Mock authenticated user for development
    if (!(req as any).user) {
      (req as any).user = { id: 1, username: 'dev', name: 'Developer', nickname: 'Dev' };
    }
  }
  next();
});

// Setup auth after body parsers
setupAuth(app);

// --- Upgrade #3: Rate limiting headers (after setupAuth so req.isAuthenticated/req.user is available) ---
app.use(rateLimitMiddleware);

function isTooLargeForPreview(val: any, depth = 0): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === "string") return val.length > 60;
  if (typeof val !== "object") return false;
  if (depth > 2) return true;
  if (Array.isArray(val)) {
    if (val.length > 5) return true;
    return val.some(item => isTooLargeForPreview(item, depth + 1));
  }
  const keys = Object.keys(val);
  if (keys.length > 5) return true;
  return keys.some(k => isTooLargeForPreview(val[k], depth + 1));
}

function getJsonPreview(obj: any): string {
  if (obj === null || obj === undefined) return "null";
  if (typeof obj !== "object") return String(obj);
  if (Array.isArray(obj)) {
    return `[Array(${obj.length})]`;
  }
  const keys = Object.keys(obj);
  if (keys.length > 3) {
    return `{ ${keys.slice(0, 3).map(k => `"${k}":...`).join(", ")}, ... (${keys.length} keys) }`;
  }
  if (keys.some(k => isTooLargeForPreview(obj[k], 1))) {
    return `{ ${keys.map(k => `"${k}":...`).join(", ")} }`;
  }
  try {
    const str = JSON.stringify(obj);
    if (str.length > 60) {
      return `{ ${keys.map(k => `"${k}":...`).join(", ")} }`;
    }
    return str;
  } catch (e) {
    return "{Object}";
  }
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${getJsonPreview(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
    capturedJsonResponse = undefined;
  });

  next();
});

// PRM-S3 direct mode: presigned public URLs in JSON responses (see middleware).
app.use(prmS3DirectMiddleware);

(async () => {
  // Initialize database (reset if no users exist)
  await initializeDatabase();

  const server = await registerRoutes(app);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message =
      status >= 500 && process.env.NODE_ENV === "production"
        ? "Internal Server Error"
        : err.message || "Internal Server Error";
    const requestId = (_req as any).requestId || `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    console.error(`[Error] ${requestId} -`, err);

    if (!res.headersSent) {
      if (_req.path.startsWith("/api")) {
        res.status(status).json({
          error: {
            code: status === 404 ? "NOT_FOUND" : status === 401 ? "UNAUTHORIZED" : "INTERNAL_ERROR",
            message,
            details: {},
            request_id: requestId,
          },
        });
      } else {
        res.status(status).json({ message });
      }
    }
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  // A deep scan's bundle (POST /api/v1/tracking/jobs/:id/scan) can be a few hundred MB; Node's
  // 5-minute default would cut slow uploads off. The timeout is server-wide, so the middleware
  // at the top puts the 5 minutes back on every other route.
  server.requestTimeout = 60 * 60_000;
  const isWindows = process.platform === 'win32';
  server.listen({
    port,
    host: "0.0.0.0",
    ...(!isWindows && { reusePort: true }),
  }, () => {
    log(`serving on port ${port}`);
    // PRM-compute reads the face-crop bucket from app_settings; make sure the
    // resolved PRM-S3 config is there and compute has loaded it.
    void syncFaceCropStorage();
    startTaskWorker();
    startOsintScanRunner();
    startSummaryRunner();
    startStoriesScheduler();
    startFaceAutoAssignScheduler();
    startFaceClusteringScheduler();
    startBackupScheduler();
    void startCentrifuge();
    // Daily social account totals for the Stats dialog; a restart just refreshes today's row.
    const snapshotAccountStats = () =>
      storage.recordSocialAccountDailyStats().catch((err) => log(`[AccountStats] snapshot failed: ${err?.message ?? err}`));
    void snapshotAccountStats();
    setInterval(snapshotAccountStats, 24 * 60 * 60 * 1000);
  });
})();
