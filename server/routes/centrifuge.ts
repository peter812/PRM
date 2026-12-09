import type { Express, NextFunction, Request, Response } from "express";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  accountCommitsQuerySchema,
  accountLookupQuerySchema,
  accountSearchQuerySchema,
  sha256HexSchema,
  uuidSchema,
} from "@centrifuge/protocol";
import { centrifugeBlocklist } from "@shared/schema";
import { requireAuth } from "../auth";
import { db } from "../db";
import { centrifugeClient } from "../centrifuge-client";
import { registerBanRoutes } from "../centrifuge/bans-routes";
import { bootstrapJobStatus, startBootstrapJob, stopBootstrapJob } from "../centrifuge/bootstrap-job";
import { getHandshake } from "../centrifuge/handshake";
import { centrifugeConfigSource, centrifugeEnabled, getCentrifugeConfig } from "../centrifuge/config";
import { restartCentrifuge } from "../centrifuge/index";
import { PULL_POLICIES, SEND_POLICIES, getPolicies, setPolicies } from "../centrifuge/policies";
import { pullNow } from "../centrifuge/pull-worker";
import { pushNow, retryFailed } from "../centrifuge/push-worker";
import { claimAllCommits, deleteOthersCommits } from "../centrifuge/reset-sync";
import {
  EndpointInputError,
  clearEndpoint,
  describeEndpoint,
  isEndpointChange,
  mergeEndpoint,
  saveEndpoint,
  testEndpoint,
  validateEndpoint,
} from "../centrifuge/settings";
import { STATE_KEYS, setState } from "../centrifuge/state";
import { getStatus } from "../centrifuge/status";
import { TrackBannedError, trackLocally } from "../centrifuge/subscriptions";
import { CentrifugeHttpError, CentrifugeUnreachableError, CentrifugeUrlBlockedError } from "../centrifuge/transport";

const pageQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const postsQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  kind: z.enum(["posts", "stories"]).optional(),
});

/** POST /api/centrifuge/bootstrap/start. `restart` forgets earlier progress and starts from the first account. */
const bootstrapStartBodySchema = z.object({
  restart: z.boolean().optional(),
});

const settingsBodySchema = z.object({
  hideBannedResults: z.boolean().optional(),
});

/** PUT /api/centrifuge/policies. Missing fields keep the saved values. */
const policiesBodySchema = z.object({
  send: z.enum(SEND_POLICIES).optional(),
  pull: z.enum(PULL_POLICIES).optional(),
});

const intervalSchema = z.number().int().min(1_000).max(24 * 60 * 60 * 1000);

/** PUT /api/centrifuge/config and POST /api/centrifuge/config/test. Missing fields keep the saved values. */
const endpointBodySchema = z.object({
  enabled: z.boolean().optional(),
  connectionString: z.string().max(4000).optional(),
  url: z.string().max(2000).optional(),
  instanceUuid: z.string().max(100).optional(),
  privateKey: z.string().max(4000).optional(),
  pullIntervalMs: intervalSchema.optional(),
  pushIntervalMs: intervalSchema.optional(),
  /** Required to move to a different server or instance once PRM has pulled from the current one. */
  confirmEndpointChange: z.boolean().optional(),
});

function requireEditableConfig(_req: Request, res: Response, next: NextFunction): void {
  if (centrifugeConfigSource() === "env") {
    res.status(409).json({
      code: "config_from_env",
      message: "Centrifuge is configured in .env (CENTRIFUGE_ENABLED=true). Edit .env and restart PRM to change it.",
    });
    return;
  }
  next();
}

const mediaUrlsBodySchema = z.object({
  sha256s: z.array(z.string().regex(/^[0-9a-f]{64}$/i)).min(1).max(500),
  endpoint: z.enum(["internal", "public"]).optional(),
});

function requireCentrifugeEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!centrifugeEnabled()) {
    res.status(404).json({ code: "centrifuge_disabled" });
    return;
  }
  next();
}

/** Rewriting commit ownership races the push/pull workers, so it only runs while Centrifuge is off. */
function requireCentrifugeDisabled(_req: Request, res: Response, next: NextFunction): void {
  if (centrifugeEnabled()) {
    res.status(409).json({ code: "centrifuge_connected", message: "Disconnect Centrifuge first." });
    return;
  }
  next();
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof CentrifugeHttpError) {
    res.status(err.status).json({
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
    return;
  }
  console.error("[Centrifuge route error]", err);
  if (err instanceof CentrifugeUnreachableError) {
    res.status(503).json({ code: "centrifuge_unreachable", message: err instanceof CentrifugeUrlBlockedError ? err.message : "Could not reach Centrifuge." });
    return;
  }
  res.status(500).json({ code: "internal_error", message: "Internal error" });
}

function wrap(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    handler(req, res).catch((err) => handleError(res, err));
  };
}

function sendValidationError(res: Response, error: z.ZodError): void {
  res.status(400).json({ code: "validation_failed", details: error.flatten() });
}

export function registerCentrifugeRoutes(app: Express): void {
  app.get(
    "/api/centrifuge/status",
    requireAuth,
    wrap(async (_req, res) => {
      const status = await getStatus();
      res.json(status);
    }),
  );

  app.post(
    "/api/centrifuge/sync/push",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (_req, res) => {
      const stats = await pushNow();
      res.json({ ...(await getStatus()), ...stats });
    }),
  );

  app.post(
    "/api/centrifuge/sync/pull",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (_req, res) => {
      const { applied } = await pullNow();
      res.json({ ...(await getStatus()), applied });
    }),
  );

  app.post(
    "/api/centrifuge/sync/retry-failed",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (_req, res) => {
      const retried = await retryFailed();
      res.json({ retried });
    }),
  );

  // Bootstrap (sub-plan 26), run inside the app. Progress is in GET /api/centrifuge/status (bootstrap, bootstrapJob).
  app.post(
    "/api/centrifuge/bootstrap/start",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const parsed = bootstrapStartBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendValidationError(res, parsed.error);
      if (bootstrapJobStatus().state !== "idle") {
        res.status(409).json({ code: "bootstrap_running", message: "The bootstrap is already running." });
        return;
      }
      // Fail fast with a clear message instead of starting a run that can only stall.
      if (!(await getHandshake(true))) {
        res.status(503).json({ code: "centrifuge_unreachable", message: "Centrifuge did not answer the handshake." });
        return;
      }
      if (!startBootstrapJob({ restart: parsed.data.restart })) {
        res.status(409).json({ code: "bootstrap_running", message: "The bootstrap is already running." });
        return;
      }
      res.status(202).json(bootstrapJobStatus());
    }),
  );

  app.post(
    "/api/centrifuge/bootstrap/stop",
    requireAuth,
    wrap(async (_req, res) => {
      stopBootstrapJob();
      res.json(bootstrapJobStatus());
    }),
  );

  app.put(
    "/api/centrifuge/settings",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const parsed = settingsBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);

      if (parsed.data.hideBannedResults !== undefined) {
        await setState(
          STATE_KEYS.hideBannedResults,
          parsed.data.hideBannedResults ? "true" : "false",
        );
      }

      res.json(await getStatus());
    }),
  );

  // Policies (/settings/centrifuge). These work while Centrifuge is off, so they can be set before switching it on.
  app.get(
    "/api/centrifuge/policies",
    requireAuth,
    wrap(async (_req, res) => {
      res.json(await getPolicies());
    }),
  );

  app.put(
    "/api/centrifuge/policies",
    requireAuth,
    wrap(async (req, res) => {
      const parsed = policiesBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendValidationError(res, parsed.error);
      const before = await getPolicies();
      await setPolicies(parsed.data);
      const after = await getPolicies();

      // Leaving "none" starts the paused worker straight away instead of at its next tick.
      if (centrifugeEnabled()) {
        if (before.send === "none" && after.send !== "none") void pushNow().catch(() => undefined);
        if (before.pull === "none" && after.pull !== "none") void pullNow().catch(() => undefined);
      }
      res.json(after);
    }),
  );

  // Commit ownership (/settings/centrifuge). Only while Centrifuge is off.
  app.post(
    "/api/centrifuge/commits/claim-all",
    requireAuth,
    requireCentrifugeDisabled,
    wrap(async (_req, res) => {
      res.json(await claimAllCommits());
    }),
  );

  app.post(
    "/api/centrifuge/commits/delete-others",
    requireAuth,
    requireCentrifugeDisabled,
    wrap(async (_req, res) => {
      res.json(await deleteOthersCommits());
    }),
  );

  // Endpoint settings (/settings/centrifuge). These work while Centrifuge is off.
  app.get(
    "/api/centrifuge/config",
    requireAuth,
    wrap(async (_req, res) => {
      res.json(describeEndpoint());
    }),
  );

  app.post(
    "/api/centrifuge/config/test",
    requireAuth,
    wrap(async (req, res) => {
      const parsed = endpointBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendValidationError(res, parsed.error);
      try {
        // With nothing new typed in, test what is in use (env or saved).
        const cfg =
          centrifugeConfigSource() === "env"
            ? getCentrifugeConfig()
            : validateEndpoint({ ...mergeEndpoint(parsed.data), enabled: true });
        const hs = await testEndpoint(cfg);
        res.json({
          ok: true,
          nickname: hs.nickname,
          shareMode: hs.shareMode,
          pullMode: hs.pullMode,
        });
      } catch (err) {
        if (err instanceof EndpointInputError) {
          res.status(400).json({ code: err.code, message: err.message });
          return;
        }
        if (err instanceof CentrifugeHttpError) {
          // 401/403 here means the key or instance is wrong, not that the PRM user is signed out.
          const safeMessage = err.code.startsWith("HTTP_")
            ? `Upstream returned HTTP ${err.status}`
            : err.message;
          res.json({ ok: false, code: err.code, status: err.status, message: safeMessage });
          return;
        }
        if (err instanceof CentrifugeUrlBlockedError) {
          res.json({ ok: false, code: "centrifuge_url_blocked", message: err.message });
          return;
        }
        if (err instanceof CentrifugeUnreachableError) {
          res.json({ ok: false, code: "centrifuge_unreachable", message: "Could not reach the Centrifuge endpoint." });
          return;
        }
        throw err;
      }
    }),
  );

  app.put(
    "/api/centrifuge/config",
    requireAuth,
    requireEditableConfig,
    wrap(async (req, res) => {
      const parsed = endpointBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      const { confirmEndpointChange, ...input } = parsed.data;

      let next;
      try {
        next = mergeEndpoint(input);
        // Turned on, it must be complete. Turned off, an empty endpoint may be saved, but not a broken one.
        const anyGiven = Boolean(next.url || next.instanceUuid || next.privateKey);
        if (next.enabled || anyGiven) validateEndpoint(next);
      } catch (err) {
        if (err instanceof EndpointInputError) {
          res.status(400).json({ code: err.code, message: err.message });
          return;
        }
        throw err;
      }

      const change = await isEndpointChange(next);
      if (change && !confirmEndpointChange) {
        res.status(409).json({
          code: "endpoint_change_needs_confirm",
          message:
            "This is a different Centrifuge server or instance from the one PRM has synced with. Saving resets the sync cursors.",
        });
        return;
      }

      await saveEndpoint(next, { resetSyncState: change });
      await restartCentrifuge();
      res.json(describeEndpoint());
    }),
  );

  app.delete(
    "/api/centrifuge/config",
    requireAuth,
    requireEditableConfig,
    wrap(async (_req, res) => {
      await clearEndpoint();
      await restartCentrifuge();
      res.json(describeEndpoint());
    }),
  );

  // Register search and lookup before :id
  app.get(
    "/api/centrifuge/accounts/search",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const parsed = accountSearchQuerySchema.safeParse(req.query);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      res.json(await centrifugeClient.search(parsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/lookup",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const parsed = accountLookupQuerySchema.safeParse(req.query);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      const account = await centrifugeClient.lookup(parsed.data);
      if (!account) {
        res.status(404).json({ code: "not_found" });
        return;
      }
      res.json(account);
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      const account = await centrifugeClient.account(idParsed.data);
      if (!account) {
        res.status(404).json({ code: "not_found" });
        return;
      }
      res.json(account);
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/followers",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      const queryParsed = pageQuerySchema.safeParse(req.query);
      if (!queryParsed.success) return sendValidationError(res, queryParsed.error);
      res.json(await centrifugeClient.followers(idParsed.data, queryParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/following",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      const queryParsed = pageQuerySchema.safeParse(req.query);
      if (!queryParsed.success) return sendValidationError(res, queryParsed.error);
      res.json(await centrifugeClient.following(idParsed.data, queryParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/posts",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      const queryParsed = postsQuerySchema.safeParse(req.query);
      if (!queryParsed.success) return sendValidationError(res, queryParsed.error);
      res.json(await centrifugeClient.posts(idParsed.data, queryParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/highlights",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      res.json(await centrifugeClient.highlights(idParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/images",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      res.json(await centrifugeClient.images(idParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/commits",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      const queryParsed = accountCommitsQuerySchema.safeParse(req.query);
      if (!queryParsed.success) return sendValidationError(res, queryParsed.error);
      res.json(await centrifugeClient.commits(idParsed.data, queryParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/accounts/:id/merges",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      res.json(await centrifugeClient.merges(idParsed.data));
    }),
  );

  app.get(
    "/api/centrifuge/merges/:hash",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const hashParsed = sha256HexSchema.safeParse(req.params.hash);
      if (!hashParsed.success) return sendValidationError(res, hashParsed.error);
      const merge = await centrifugeClient.merge(hashParsed.data);
      if (!merge) {
        res.status(404).json({ code: "not_found" });
        return;
      }
      res.json(merge);
    }),
  );

  app.post(
    "/api/centrifuge/accounts/:id/track",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      try {
        const localId = await trackLocally(idParsed.data);
        res.json({ localId });
      } catch (err) {
        if (err instanceof TrackBannedError) {
          res.status(403).json({ code: "banned", message: "This account is banned on this instance." });
          return;
        }
        throw err;
      }
    }),
  );

  app.post(
    "/api/centrifuge/media/urls",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const parsed = mediaUrlsBodySchema.safeParse(req.body);
      if (!parsed.success) return sendValidationError(res, parsed.error);
      const urls = await centrifugeClient.mediaUrls(parsed.data.sha256s, parsed.data.endpoint);
      res.json({ urls });
    }),
  );

  app.get(
    "/api/centrifuge/deleted",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (_req, res) => {
      const rows = await db
        .select()
        .from(centrifugeBlocklist)
        .where(eq(centrifugeBlocklist.reason, "deleted"))
        .orderBy(desc(centrifugeBlocklist.createdAt));
      res.json(rows);
    }),
  );

  app.post(
    "/api/centrifuge/deleted/:id/restore",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);

      const [row] = await db
        .select()
        .from(centrifugeBlocklist)
        .where(
          and(
            eq(centrifugeBlocklist.id, idParsed.data),
            eq(centrifugeBlocklist.reason, "deleted"),
          ),
        )
        .limit(1);

      if (!row) {
        res.status(404).json({ code: "not_found" });
        return;
      }

      await db.delete(centrifugeBlocklist).where(eq(centrifugeBlocklist.id, row.id));
      let localId: string | null = null;
      if (row.centrifugeId) {
        localId = (await trackLocally(row.centrifugeId)) || null;
      }
      res.json({ localId });
    }),
  );

  // Sub-plan 24 adds ban routes below this line via registerBanRoutes(app).
  registerBanRoutes(app);
}
