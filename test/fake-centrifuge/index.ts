import { randomUUID, sign } from "node:crypto";
import type { Server } from "node:http";
import express, { type Request, type Response, type NextFunction } from "express";
import {
  HEADER_INSTANCE,
  SSE_ALERT,
  SSE_COMMITS,
  accountCommitsQuerySchema,
  accountLookupQuerySchema,
  accountSearchQuerySchema,
  alertsQuerySchema,
  canonicalize,
  claimRequestSchema,
  lookupRequestSchema,
  mediaRefsRequestSchema,
  mediaUrlsRequestSchema,
  pullQuerySchema,
  pushRequestSchema,
  releaseRequestSchema,
  staleQuerySchema,
  subscribeRequestSchema,
  unsignedAlertFields,
  uploadIntentRequestSchema,
  type AccountSnapshot,
  type Alert,
  type AnalysisCurrent,
  type ClaimInfo,
  type Commit,
  type HandshakeResponse,
  type MediaRefsResponse,
  type MergeResponse,
  type PushResult,
  type StoredCommit,
  type UnsignedCommit,
  type UploadIntentRequest,
} from "@centrifuge/protocol";
import {
  computeCommitHash,
  generateKeypair,
  signCommit,
  toPrivateKeyObject,
  verifyCommit,
  verifyRequest,
} from "@centrifuge/protocol/node";

export type FakeMediaRef = NonNullable<MediaRefsResponse["refs"][string]>;

export interface FakeMediaMeta {
  sha256: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  phash: string | null;
  quality: "lq" | "hq";
  ref?: string;
}

export interface FakeCentrifuge {
  url: string;
  instance: { uuid: string; privateKey: string; publicKey: string };
  other: { uuid: string; privateKey: string; nickname: string };
  serverKey: { privateKey: string; publicKey: string };
  commits: StoredCommit[];
  subscriptions: Set<string>;
  accounts: Map<string, AccountSnapshot>;
  merges: Map<string, MergeResponse>;
  handshake: {
    instanceUuid?: string;
    nickname: string;
    shareMode: HandshakeResponse["shareMode"];
    pullMode: HandshakeResponse["pullMode"];
    summariesEnabled: boolean;
    accountTypesVersion: number;
    serverPublicKey?: string;
  };
  filterBySubscription?: boolean;
  /** Next push results to return instead of accepting, consumed in order, e.g. [{ status: "conflict" }]. */
  scriptPush(results: Array<Partial<PushResult> & { status: PushResult["status"] }>): void;
  /** Next upload-intent ref outcomes, consumed in order when `ref` is present. */
  scriptUploadIntentRef(results: Array<"linked" | { refError: string }>): void;
  /**
   * Whether this fake can redeem refs, like a Centrifuge on a shared PRM-S3 with
   * a matching dedup_group. Off by default: like the real server, upload-intent
   * then answers "upload" + refError "ContentRefNotSupported" for any `ref`.
   */
  refsEnabled: boolean;
  /** Optional dynamic handler for upload-intent requests that include `ref`. */
  uploadIntentRefHandler?: (req: UploadIntentRequest) => { status: "linked" } | { status: "upload"; refError: string } | null | undefined;
  /** Adds a commit as if `other` (or the server, for unmerge) had pushed it; also emits SSE `commits`. */
  injectRemote(draft: Omit<UnsignedCommit, "authorInstance">, as?: "other" | "server"): StoredCommit;
  injectAlert(a: Omit<Alert, "id" | "signature" | "createdAt">, opts?: { signature?: string }): Alert;
  /** Abruptly drops all active SSE client connections mid-stream to test reconnects. */
  dropSseClients(): void;
  analysis: Map<string, AnalysisCurrent>;
  claims: Map<string, ClaimInfo>;
  media: Map<string, Buffer>;
  mediaMeta: Map<string, FakeMediaMeta>;
  mediaRefs: Map<string, FakeMediaRef | null>;
  mediaRefsHandler?: (sha256s: string[], aud: string) => Record<string, FakeMediaRef | null>;
  requests: Array<{ method: string; path: string; body: unknown }>;
  close(): Promise<void>;
}

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
  callerUuid?: string;
  callerNickname?: string;
}

function sendError(res: Response, status: number, code: string, message: string, details?: unknown): void {
  res.status(status).json({ error: { code, message, ...(details !== undefined ? { details } : {}) } });
}

function paginate<T>(items: T[], limit: number, cursor?: string): { items: T[]; nextCursor: string | null } {
  const offset = cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0;
  const slice = items.slice(offset, offset + limit);
  const nextCursor = offset + limit < items.length ? String(offset + limit) : null;
  return { items: slice, nextCursor };
}

function toAccountSummary(a: AccountSnapshot["account"]) {
  return {
    id: a.id,
    typeSlug: a.typeSlug,
    username: a.username,
    nickname: a.nickname,
    imageSha256: a.imageSha256,
    isPrivate: a.isPrivate,
    isStub: a.isStub,
    mergedInto: a.mergedInto,
  };
}

export async function startFakeCentrifuge(): Promise<FakeCentrifuge> {
  const startedAt = new Date().toISOString();
  const instanceKeysPair = generateKeypair();
  const otherKeysPair = generateKeypair();
  const serverKey = generateKeypair();

  const instance = { uuid: randomUUID(), ...instanceKeysPair };
  const other = { uuid: randomUUID(), privateKey: otherKeysPair.privateKey, nickname: "other-prm" };

  const knownInstances = new Map<string, { publicKey: string; nickname: string }>([
    [instance.uuid, { publicKey: instance.publicKey, nickname: "test-prm" }],
    [other.uuid, { publicKey: otherKeysPair.publicKey, nickname: other.nickname }],
    ["server", { publicKey: serverKey.publicKey, nickname: "centrifuge-server" }],
  ]);

  const commits: StoredCommit[] = [];
  const commitsByHash = new Map<string, StoredCommit>();
  const lastHashByEntity = new Map<string, string>();
  const postAccountIds = new Map<string, string>();
  const subscriptions = new Set<string>();
  const accounts = new Map<string, AccountSnapshot>();
  const merges = new Map<string, MergeResponse>();
  const analysis = new Map<string, AnalysisCurrent>();
  const claims = new Map<string, ClaimInfo>();
  const media = new Map<string, Buffer>();
  const mediaMeta = new Map<string, FakeMediaMeta>();
  const mediaRefs = new Map<string, FakeMediaRef | null>();
  const pendingUploads = new Map<string, FakeMediaMeta>();
  const alerts: Alert[] = [];
  const ackedAlerts = new Set<string>();
  const scriptedPush: Array<Partial<PushResult> & { status: PushResult["status"] }> = [];
  const scriptedUploadIntentRefs: Array<"linked" | { refError: string }> = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const sseClients = new Set<Response>();

  let nextSeq = 0;

  const handshake: FakeCentrifuge["handshake"] = {
    nickname: "test-prm",
    shareMode: "all",
    pullMode: "subscribed",
    summariesEnabled: true,
    accountTypesVersion: 1,
  };

  function resolveAccountId(c: Commit): string | null {
    if (c.entityType === "social_account") return c.entityId;
    if (c.subOf?.entityType === "social_account") return c.subOf.entityId;
    for (const op of c.ops) {
      if (op.op === "set" && (op.field === "account_id" || op.field === "accountId") && typeof op.to === "string") {
        if (c.entityType === "post") postAccountIds.set(c.entityId, op.to);
        return op.to;
      }
    }
    if (c.entityType === "post") return postAccountIds.get(c.entityId) ?? null;
    return null;
  }

  function storeCommit(c: Commit): StoredCommit {
    const seq = ++nextSeq;
    const stored: StoredCommit = {
      ...c,
      seq,
      authorNickname: knownInstances.get(c.authorInstance)?.nickname ?? "unknown",
      acceptedAt: new Date().toISOString(),
      chainPrevHash: lastHashByEntity.get(c.entityId) ?? null,
      accountId: resolveAccountId(c),
    };
    lastHashByEntity.set(c.entityId, stored.hash);
    commits.push(stored);
    commitsByHash.set(stored.hash, stored);
    return stored;
  }

  function broadcastSse(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      client.write(payload);
    }
  }

  const app = express();

  // Presigned media endpoints (no request signature required)
  app.put("/_upload/:key", express.raw({ type: "*/*", limit: "50mb" }), (req, res) => {
    const meta = pendingUploads.get(req.params.key);
    if (!meta) return sendError(res, 404, "not_found", "Upload key not found");
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? "");
    media.set(meta.sha256, buf);
    mediaMeta.set(meta.sha256, meta);
    pendingUploads.delete(req.params.key);
    res.status(200).send("");
  });

  app.get("/_media/:sha256", (req, res) => {
    const buf = media.get(req.params.sha256);
    if (!buf) return sendError(res, 404, "not_found", "Media not found");
    res.status(200).send(buf);
  });

  // /v1 JSON parsing + rawBody capture + request signature verification
  const v1 = express.Router();
  v1.use(
    express.json({
      limit: "20mb",
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );

  v1.use((req: RawBodyRequest, res: Response, next: NextFunction) => {
    requests.push({ method: req.method, path: req.originalUrl, body: req.body });
    const callerUuid = req.header(HEADER_INSTANCE);
    const entry = callerUuid ? knownInstances.get(callerUuid) : undefined;
    if (!callerUuid || !entry) {
      return sendError(res, 401, "unauthorized", "Unknown or missing instance");
    }
    const ok = verifyRequest({
      method: req.method,
      pathWithQuery: req.originalUrl,
      rawBody: req.rawBody,
      headers: req.headers as Record<string, string | undefined>,
      publicKey: entry.publicKey,
    });
    if (!ok) {
      return sendError(res, 401, "invalid_signature", "Invalid request signature");
    }
    req.callerUuid = callerUuid;
    req.callerNickname = entry.nickname;
    next();
  });

  v1.post("/handshake", (req: RawBodyRequest, res) => {
    res.json({
      instanceUuid: handshake.instanceUuid ?? req.callerUuid!,
      nickname: handshake.nickname,
      shareMode: handshake.shareMode,
      pullMode: handshake.pullMode,
      summariesEnabled: handshake.summariesEnabled,
      serverTime: new Date().toISOString(),
      accountTypesVersion: handshake.accountTypesVersion,
      serverPublicKey: handshake.serverPublicKey ?? serverKey.publicKey,
    } satisfies HandshakeResponse);
  });

  v1.post("/commits", (req: RawBodyRequest, res) => {
    const parsed = pushRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid push body", parsed.error.flatten());

    const results: PushResult[] = [];
    for (const c of parsed.data.commits) {
      if (c.hash !== computeCommitHash(c)) {
        results.push({ status: "rejected", hash: c.hash, code: "invalid_hash", message: "Commit hash mismatch" });
        continue;
      }
      const author = knownInstances.get(c.authorInstance);
      if (!author) {
        results.push({ status: "rejected", hash: c.hash, code: "author_mismatch", message: "Unknown authorInstance" });
        continue;
      }
      const verified = verifyCommit(c, author.publicKey);
      if (!verified.ok) {
        const code = verified.reason === "hash_mismatch" ? "invalid_hash" : "invalid_signature";
        results.push({ status: "rejected", hash: c.hash, code, message: verified.reason });
        continue;
      }

      if (scriptedPush.length > 0) {
        const s = scriptedPush.shift()!;
        if (s.status === "conflict") {
          const head = (s as { head?: StoredCommit }).head ?? commits.find((x) => x.entityId === c.entityId) ?? storeCommit(c);
          results.push({ status: "conflict", hash: s.hash ?? c.hash, head });
        } else if (s.status === "rejected") {
          const r = s as { code?: PushResult & { status: "rejected" } extends { code: infer C } ? C : never; message?: string };
          results.push({
            status: "rejected",
            hash: s.hash ?? c.hash,
            code: r.code ?? "not_allowed",
            message: r.message ?? "Scripted rejection",
          });
        } else if (s.status === "exists") {
          results.push({ status: "exists", hash: s.hash ?? c.hash, existingId: (s as { existingId?: string }).existingId ?? c.entityId });
        } else if (s.status === "duplicate") {
          results.push({ status: "duplicate", hash: s.hash ?? c.hash, seq: (s as { seq?: number }).seq ?? nextSeq });
        } else if (s.status === "redirected") {
          const r = s as { seq?: number; entityId?: string; redirectedFrom?: string };
          results.push({
            status: "redirected",
            hash: s.hash ?? c.hash,
            seq: r.seq ?? ++nextSeq,
            entityId: r.entityId ?? c.entityId,
            redirectedFrom: r.redirectedFrom ?? c.entityId,
          });
        } else {
          const stored = storeCommit(c);
          results.push({ status: "accepted", hash: s.hash ?? stored.hash, seq: stored.seq, entityId: stored.entityId });
        }
        continue;
      }

      const existing = commitsByHash.get(c.hash);
      if (existing) {
        results.push({ status: "duplicate", hash: c.hash, seq: existing.seq });
        continue;
      }

      const stored = storeCommit(c);
      results.push({ status: "accepted", hash: stored.hash, seq: stored.seq, entityId: stored.entityId });
    }

    res.json({ results });
  });

  v1.get("/commits", (req: RawBodyRequest, res) => {
    const parsed = pullQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "invalid_query", "Invalid pull query", parsed.error.flatten());
    const { after, limit } = parsed.data;

    const matching = commits.filter((c) => {
      if (c.seq <= after) return false;
      if (c.authorInstance === req.callerUuid) return false;
      if (fake.filterBySubscription) {
        return c.accountId !== null && subscriptions.has(c.accountId);
      }
      return true;
    });

    const page = matching.slice(0, limit);
    const hasMore = matching.length > limit;
    const nextAfter = page.length > 0 ? page[page.length - 1].seq : after;
    res.json({ commits: page, nextAfter, hasMore });
  });

  v1.post("/subscriptions", (req, res) => {
    const parsed = subscribeRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid subscribe body", parsed.error.flatten());
    const snapshots: AccountSnapshot[] = [];
    for (const id of parsed.data.accountIds) {
      subscriptions.add(id);
      const snap = accounts.get(id);
      if (snap) snapshots.push(snap);
    }
    res.json({ snapshots });
  });

  v1.delete("/subscriptions", (req, res) => {
    const parsed = subscribeRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid unsubscribe body", parsed.error.flatten());
    for (const id of parsed.data.accountIds) {
      subscriptions.delete(id);
    }
    res.json({ ok: true });
  });

  v1.get("/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    sseClients.add(res);
    res.write(`event: ${SSE_COMMITS}\ndata: ${JSON.stringify({ seq: nextSeq })}\n\n`);
    req.on("close", () => {
      sseClients.delete(res);
    });
  });

  v1.get("/alerts", (req, res) => {
    const parsed = alertsQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "invalid_query", "Invalid alerts query", parsed.error.flatten());
    const after = parsed.data.after;
    let list = alerts.filter((a) => !ackedAlerts.has(a.id));
    if (after) {
      const idx = list.findIndex((a) => a.id === after);
      list = idx >= 0 ? list.slice(idx + 1) : list.filter((a) => a.createdAt > after);
    }
    res.json({ alerts: list });
  });

  v1.post("/alerts/:id/ack", (req, res) => {
    ackedAlerts.add(req.params.id);
    res.json({ ok: true });
  });

  v1.get("/accounts/search", (req, res) => {
    const parsed = accountSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "invalid_query", "Invalid search query", parsed.error.flatten());
    const { q, type, limit, cursor } = parsed.data;
    const ql = q.toLowerCase();
    const matched = Array.from(accounts.values())
      .map((s) => s.account)
      .filter((a) => {
        if (type && a.typeSlug !== type) return false;
        if (!ql) return true;
        return (a.username?.toLowerCase().includes(ql) ?? false) || (a.nickname?.toLowerCase().includes(ql) ?? false);
      })
      .map(toAccountSummary);
    res.json(paginate(matched, limit, cursor));
  });

  v1.get("/accounts/lookup", (req, res) => {
    const parsed = accountLookupQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "invalid_query", "Invalid lookup query", parsed.error.flatten());
    const { type, pk, username } = parsed.data;
    const found = Array.from(accounts.values())
      .map((s) => s.account)
      .find((a) => a.typeSlug === type && (pk !== undefined ? a.platformUserId === pk : a.username === username));
    // Like Centrifuge: a search page, empty when nothing matches.
    res.json({ items: found ? [toAccountSummary(found)] : [], nextCursor: null });
  });

  v1.get("/accounts/:id", (req, res) => {
    const snap = accounts.get(req.params.id);
    if (!snap) return sendError(res, 404, "not_found", "Account not found");
    res.json(snap);
  });

  v1.get("/accounts/:id/followers", (_req, res) => res.json({ items: [], nextCursor: null }));
  v1.get("/accounts/:id/following", (_req, res) => res.json({ items: [], nextCursor: null }));
  v1.get("/accounts/:id/posts", (_req, res) => res.json({ items: [], nextCursor: null }));
  v1.get("/accounts/:id/highlights", (_req, res) => res.json({ highlights: [] }));
  v1.get("/accounts/:id/images", (req, res) => {
    res.json({ images: accounts.get(req.params.id)?.images ?? [] });
  });

  v1.get("/accounts/:id/commits", (req, res) => {
    const parsed = accountCommitsQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "invalid_query", "Invalid account commits query", parsed.error.flatten());
    const { includeAnalysis, limit, cursor } = parsed.data;
    const id = req.params.id;
    const matched = commits.filter(
      (c) => (c.accountId === id || c.entityId === id) && (includeAnalysis || c.entityType !== "analysis"),
    );
    res.json(paginate(matched, limit, cursor));
  });

  v1.get("/merges/:hash", (req, res) => {
    const rec = merges.get(req.params.hash);
    if (!rec) return sendError(res, 404, "not_found", "Merge not found");
    res.json(rec);
  });

  v1.get("/accounts/:id/merges", (req, res) => {
    const id = req.params.id;
    const list = Array.from(merges.values())
      .map((m) => m.merge)
      .filter((m) => m.fromId === id || m.intoId === id);
    res.json({ merges: list });
  });

  v1.post("/media/upload-intent", (req, res) => {
    const parsed = uploadIntentRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid upload intent", parsed.error.flatten());
    const { sha256, size, mime, width, height, quality, ref, phash } = parsed.data;
    if (media.has(sha256)) {
      const existing = mediaMeta.get(sha256);
      if (phash !== undefined) {
        if (existing) {
          if (existing.phash === null) existing.phash = phash;
        } else {
          mediaMeta.set(sha256, { sha256, mime, size, width, height, phash, quality });
        }
      }
      return res.json({ status: "exists" });
    }
    const meta: FakeMediaMeta = {
      sha256,
      mime,
      size,
      width,
      height,
      phash: phash ?? null,
      quality,
      ...(ref !== undefined ? { ref } : {}),
    };
    let refError: string | undefined;
    if (ref !== undefined) {
      let decision: { status: "linked" } | { status: "upload"; refError: string } | null | undefined;
      if (scriptedUploadIntentRefs.length > 0) {
        const next = scriptedUploadIntentRefs.shift()!;
        decision = next === "linked" ? { status: "linked" } : { status: "upload", refError: next.refError };
      } else if (fake.uploadIntentRefHandler) {
        decision = fake.uploadIntentRefHandler(parsed.data);
      }
      if (!decision) {
        // Default mirrors the real server: linked only when refs work here.
        decision = fake.refsEnabled ? { status: "linked" } : { status: "upload", refError: "ContentRefNotSupported" };
      }
      if (decision.status === "linked") {
        mediaMeta.set(sha256, meta);
        return res.json({ status: "linked" });
      }
      refError = decision.refError;
    }
    const key = randomUUID();
    pendingUploads.set(key, meta);
    res.json({
      status: "upload",
      url: `${fake.url}/_upload/${key}`,
      // The real server signs the checksum too: base64 of the raw 32-byte sha256.
      headers: { "content-type": mime, "x-amz-checksum-sha256": Buffer.from(sha256, "hex").toString("base64") },
      key,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      ...(refError !== undefined ? { refError } : {}),
    });
  });

  v1.post("/media/urls", (req, res) => {
    const parsed = mediaUrlsRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid media urls request", parsed.error.flatten());
    const urls: Record<string, string | null> = {};
    for (const h of parsed.data.sha256s) {
      urls[h] = media.has(h) ? `${fake.url}/_media/${h}` : null;
    }
    res.json({ urls });
  });

  v1.post("/media/refs", (req, res) => {
    const parsed = mediaRefsRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid media refs request", parsed.error.flatten());
    if (fake.mediaRefsHandler) {
      return res.json({ refs: fake.mediaRefsHandler(parsed.data.sha256s, parsed.data.aud) });
    }
    const refs: Record<string, FakeMediaRef | null> = {};
    for (const h of parsed.data.sha256s) {
      refs[h] = mediaRefs.get(h) ?? null;
    }
    res.json({ refs });
  });

  v1.post("/analysis/lookup", (req, res) => {
    const parsed = lookupRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid analysis lookup", parsed.error.flatten());
    const { targets, kinds } = parsed.data;
    const now = Date.now();
    const results = Array.from(analysis.values()).filter(
      (a) => kinds.includes(a.kind) && (targets.includes(`${a.targetType}:${a.targetId}` as never) || targets.includes(a.targetId as never)),
    );
    const activeClaims = Array.from(claims.values()).filter(
      (c) => kinds.includes(c.kind) && targets.includes(c.target) && new Date(c.expiresAt).getTime() > now,
    );
    res.json({ results, claims: activeClaims });
  });

  v1.post("/analysis/claim", (req: RawBodyRequest, res) => {
    const parsed = claimRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid analysis claim", parsed.error.flatten());
    const { target, kind, leaseMinutes } = parsed.data;
    const key = `${target}|${kind}`;
    const existingResult = analysis.get(key);
    if (existingResult) return res.json({ status: "exists", result: existingResult });
    const existingClaim = claims.get(key);
    if (existingClaim && new Date(existingClaim.expiresAt).getTime() > Date.now()) {
      return res.json({ status: "taken", claim: existingClaim });
    }
    const expiresAt = new Date(Date.now() + leaseMinutes * 60_000).toISOString();
    claims.set(key, {
      target,
      kind,
      instanceUuid: req.callerUuid!,
      nickname: req.callerNickname!,
      expiresAt,
    });
    res.json({ status: "claimed", expiresAt });
  });

  v1.delete("/analysis/claim", (req, res) => {
    const parsed = releaseRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, "invalid_request", "Invalid release claim", parsed.error.flatten());
    claims.delete(`${parsed.data.target}|${parsed.data.kind}`);
    res.json({ ok: true });
  });

  v1.get("/analysis/stale", (req, res) => {
    const parsed = staleQuerySchema.safeParse(req.query);
    if (!parsed.success) return sendError(res, 400, "invalid_query", "Invalid stale query", parsed.error.flatten());
    const { kind, limit } = parsed.data;
    const items = Array.from(analysis.values())
      .filter((a) => a.isStale && (!kind || a.kind === kind))
      .slice(0, limit)
      .map((a) => ({
        target: `${a.targetType}:${a.targetId}`,
        kind: a.kind,
        reason: "stale" as const,
        since: a.updatedAt,
      }));
    res.json({ items });
  });

  v1.get("/analysis/:id/history", (_req, res) => {
    res.json({ results: [] });
  });

  v1.get("/instances/:uuid/keys", (req, res) => {
    const entry = knownInstances.get(req.params.uuid);
    if (!entry) return sendError(res, 404, "not_found", "Instance not found");
    res.json({ keys: [{ publicKey: entry.publicKey, createdAt: startedAt, revokedAt: null }] });
  });

  v1.get("/server-key", (_req, res) => {
    res.json({ keys: [{ publicKey: serverKey.publicKey, createdAt: startedAt, revokedAt: null }] });
  });

  app.use("/v1", v1);

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind FakeCentrifuge");

  const fake: FakeCentrifuge = {
    url: `http://127.0.0.1:${addr.port}`,
    instance,
    other,
    serverKey,
    commits,
    subscriptions,
    accounts,
    merges,
    handshake,
    analysis,
    claims,
    media,
    mediaMeta,
    mediaRefs,
    refsEnabled: false,
    requests,
    scriptPush(results) {
      scriptedPush.push(...results);
    },
    scriptUploadIntentRef(results) {
      scriptedUploadIntentRefs.push(...results);
    },
    injectRemote(draft, as = "other") {
      const authorInstance = as === "server" ? "server" : other.uuid;
      const privKey = as === "server" ? serverKey.privateKey : other.privateKey;
      const signed = signCommit({ ...draft, authorInstance }, privKey);
      const stored = storeCommit(signed);
      broadcastSse(SSE_COMMITS, { seq: stored.seq });
      return stored;
    },
    injectAlert(a, opts) {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const unsigned = unsignedAlertFields({ ...a, id, createdAt });
      const signature =
        opts?.signature ??
        sign(
          null,
          Buffer.from(canonicalize(unsigned), "utf8"),
          toPrivateKeyObject(serverKey.privateKey),
        ).toString("base64");
      const alert: Alert = { ...unsigned, signature };
      alerts.push(alert);
      broadcastSse(SSE_ALERT, alert);
      return alert;
    },
    dropSseClients() {
      for (const client of sseClients) {
        client.destroy();
      }
      sseClients.clear();
    },
    close() {
      for (const client of sseClients) client.end();
      sseClients.clear();
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };

  return fake;
}
