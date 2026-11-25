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
import { centrifugeEnabled } from "../centrifuge/config";
import { pullNow } from "../centrifuge/pull-worker";
import { pushNow, retryFailed } from "../centrifuge/push-worker";
import { STATE_KEYS, setState } from "../centrifuge/state";
import { getStatus } from "../centrifuge/status";
import { trackLocally } from "../centrifuge/subscriptions";
import { CentrifugeHttpError, CentrifugeUnreachableError } from "../centrifuge/transport";

const pageQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const postsQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  kind: z.enum(["posts", "stories"]).optional(),
});

const settingsBodySchema = z.object({
  hideBannedResults: z.boolean().optional(),
});

const mediaUrlsBodySchema = z.object({
  sha256s: z.array(z.string().regex(/^[0-9a-f]{64}$/i)),
  endpoint: z.enum(["internal", "public"]).optional(),
});

function requireCentrifugeEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!centrifugeEnabled()) {
    res.status(404).json({ code: "centrifuge_disabled" });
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
  if (err instanceof CentrifugeUnreachableError) {
    res.status(503).json({ code: "centrifuge_unreachable", message: err.message });
    return;
  }
  console.error("[Centrifuge route error]", err);
  res.status(500).json({ code: "internal_error", message: err instanceof Error ? err.message : "Internal error" });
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
      await pushNow();
      res.json(await getStatus());
    }),
  );

  app.post(
    "/api/centrifuge/sync/pull",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (_req, res) => {
      await pullNow();
      res.json(await getStatus());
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
      const localId = await trackLocally(idParsed.data);
      res.json({ localId });
    }),
  );

  app.get(
    "/api/centrifuge/analysis/:id/history",
    requireAuth,
    requireCentrifugeEnabled,
    wrap(async (req, res) => {
      const idParsed = uuidSchema.safeParse(req.params.id);
      if (!idParsed.success) return sendValidationError(res, idParsed.error);
      res.json(await centrifugeClient.analysisHistory(idParsed.data));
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
