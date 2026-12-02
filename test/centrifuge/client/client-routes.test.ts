import http from "node:http";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  centrifugeBlocklist,
  centrifugeOutbox,
  socialAccounts,
} from "@shared/schema";
import { db } from "../../../server/db";
import { centrifugeClient } from "../../../server/centrifuge-client";
import { resetCentrifugeConfigForTests } from "../../../server/centrifuge/config";
import { resetHandshakeCacheForTests } from "../../../server/centrifuge/handshake";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import { registerCentrifugeRoutes } from "../../../server/routes/centrifuge";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { resetDb } from "../../helpers/db";
import { configureFor, isolateEnv, startFakeAndConfigure } from "../../helpers/fake";

const bannedIds = new Set<string>();

vi.mock("../../../server/centrifuge/bans-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../server/centrifuge/bans-guard")>();
  return {
    ...actual,
    isBannedCentrifugeId: vi.fn(async (id: string) => bannedIds.has(id)),
  };
});

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function sha(n: number): string {
  return String(n).padStart(64, "a");
}

describe("Centrifuge client & proxy routes", () => {
  isolateEnv();
  let fake: FakeCentrifuge;
  let authed = true;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { isAuthenticated: () => boolean }).isAuthenticated = () => authed;
    next();
  });
  registerCentrifugeRoutes(app);

  beforeAll(async () => {
    fake = await startFakeAndConfigure();
  });

  afterAll(async () => {
    await fake.close();
  });

  beforeEach(async () => {
    await resetDb();
    configureFor(fake);
    fake.requests.length = 0;
    bannedIds.clear();
    authed = true;
  });

  it("returns 401 when unauthenticated", async () => {
    authed = false;
    const res = await request(app).get("/api/centrifuge/status");
    expect(res.status).toBe(401);

    const res2 = await request(app).get("/api/centrifuge/accounts/search?q=test");
    expect(res2.status).toBe(401);
  });

  it("returns { enabled: false } for status and 404 centrifuge_disabled for other routes when disabled", async () => {
    process.env.CENTRIFUGE_ENABLED = "false";
    resetCentrifugeConfigForTests();

    const statusRes = await request(app).get("/api/centrifuge/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toEqual({ enabled: false });

    const endpoints: Array<{ method: "get" | "post" | "put"; path: string; body?: unknown }> = [
      { method: "post", path: "/api/centrifuge/sync/push" },
      { method: "post", path: "/api/centrifuge/sync/pull" },
      { method: "post", path: "/api/centrifuge/sync/retry-failed" },
      { method: "put", path: "/api/centrifuge/settings", body: { hideBannedResults: true } },
      { method: "get", path: "/api/centrifuge/accounts/search?q=alice" },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/followers` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/following` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/posts` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/highlights` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/images` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/commits` },
      { method: "get", path: `/api/centrifuge/accounts/${uuid(1)}/merges` },
      { method: "get", path: `/api/centrifuge/merges/${sha(1)}` },
      { method: "post", path: `/api/centrifuge/accounts/${uuid(1)}/track` },
      { method: "get", path: `/api/centrifuge/analysis/${uuid(1)}/history` },
      { method: "post", path: "/api/centrifuge/media/urls", body: { sha256s: [sha(1)] } },
      { method: "get", path: "/api/centrifuge/deleted" },
      { method: "post", path: `/api/centrifuge/deleted/${uuid(1)}/restore` },
    ];

    for (const ep of endpoints) {
      const req = request(app)[ep.method](ep.path);
      if (ep.body) req.send(ep.body);
      const res = await req;
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: "centrifuge_disabled" });
    }
  });

  it("status never contains the private key", async () => {
    const res = await request(app).get("/api/centrifuge/status");
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.reachable).toBe(true);
    expect(res.body.url).toBe(fake.url);
    expect(res.body.instanceUuid).toBe(fake.instance.uuid);
    expect(JSON.stringify(res.body)).not.toContain(fake.instance.privateKey);
  });

  it("validates bad queries with 400 before hitting Centrifuge", async () => {
    const res1 = await request(app).get("/api/centrifuge/accounts/not-a-uuid");
    expect(res1.status).toBe(400);
    expect(res1.body.code).toBe("validation_failed");

    const res2 = await request(app).get("/api/centrifuge/accounts/lookup?type=instagram");
    expect(res2.status).toBe(400);
    expect(res2.body.code).toBe("validation_failed");

    const res3 = await request(app).post("/api/centrifuge/media/urls").send({ sha256s: ["bad-hash"] });
    expect(res3.status).toBe(400);
    expect(res3.body.code).toBe("validation_failed");

    expect(fake.requests).toHaveLength(0);
  });

  it("returns 503 centrifuge_unreachable when Centrifuge is stopped", async () => {
    const dead = await startFakeAndConfigure();
    await dead.close();

    const res = await request(app).get(`/api/centrifuge/accounts/${uuid(1)}/followers`);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("centrifuge_unreachable");

    configureFor(fake);
  });

  it("mediaUrls with 1200 hashes makes 3 requests", async () => {
    const hashes = Array.from({ length: 1200 }, (_, i) => i.toString(16).padStart(64, "0"));
    const before = fake.requests.filter((r) => r.path === "/v1/media/urls").length;

    const res = await request(app).post("/api/centrifuge/media/urls").send({ sha256s: hashes });
    expect(res.status).toBe(200);

    const after = fake.requests.filter((r) => r.path === "/v1/media/urls").length;
    expect(after - before).toBe(3);
  });

  it("retry-failed moves failed outbox rows back to pending", async () => {
    await db.insert(centrifugeOutbox).values({
      kind: "observation",
      localEntityId: uuid(1),
      commit: { kind: "observation" },
      status: "failed",
      attempts: 3,
      lastError: "boom",
    });

    const res = await request(app).post("/api/centrifuge/sync/retry-failed");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ retried: 1 });
  });

  it("deleted list and restore remove blocklist row", async () => {
    const rowId = uuid(77);
    await db.insert(centrifugeBlocklist).values({
      id: rowId,
      centrifugeId: null,
      username: "removed_user",
      reason: "deleted",
    });

    const listRes = await request(app).get("/api/centrifuge/deleted");
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0].username).toBe("removed_user");

    const restoreRes = await request(app).post(`/api/centrifuge/deleted/${rowId}/restore`);
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body).toEqual({ localId: null });

    const listAfter = await request(app).get("/api/centrifuge/deleted");
    expect(listAfter.body).toHaveLength(0);
  });

  describe("paged accounts, localId enrichment, and K6 banned filtering", () => {
    let mockServer: http.Server;
    let mockUrl = "";
    const recordedRequests: Array<{ url: string; method: string }> = [];

    const allFollowers = Array.from({ length: 12 }, (_, i) => ({
      id: uuid(100 + i),
      typeSlug: "instagram" as const,
      username: `user_${i}`,
      nickname: `User ${i}`,
      imageSha256: null,
      isPrivate: false,
      isStub: false,
      mergedInto: null,
    }));

    beforeAll(async () => {
      const mockApp = express();
      mockApp.use((req, _res, next) => {
        recordedRequests.push({ method: req.method, url: req.originalUrl });
        next();
      });
      mockApp.get("/v1/accounts/:id/followers", (req, res) => {
        const cursor = req.query.cursor ? Number(req.query.cursor) : 0;
        const limit = req.query.limit ? Number(req.query.limit) : 5;
        const slice = allFollowers.slice(cursor, cursor + limit);
        const nextCursor = cursor + limit < allFollowers.length ? String(cursor + limit) : null;
        res.json({ items: slice, nextCursor });
      });

      await new Promise<void>((resolve) => {
        mockServer = mockApp.listen(0, "127.0.0.1", () => {
          const addr = mockServer.address();
          if (addr && typeof addr === "object") {
            mockUrl = `http://127.0.0.1:${addr.port}`;
          }
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    });

    beforeEach(() => {
      recordedRequests.length = 0;
      process.env.CENTRIFUGE_URL = mockUrl;
      resetCentrifugeConfigForTests();
      resetHandshakeCacheForTests();
    });

    it("enriches localId for local accounts and null otherwise", async () => {
      const localId = uuid(999);
      await db.insert(socialAccounts).values({
        id: localId,
        centrifugeId: uuid(100),
        username: "user_0",
      });

      const res = await request(app).get(`/api/centrifuge/accounts/${uuid(1)}/followers?limit=5`);
      expect(res.status).toBe(200);
      expect(res.body.items[0].localId).toBe(localId);
      expect(res.body.items[1].localId).toBeNull();
      expect(res.body.hiddenBanned).toBe(0);
    });

    it("K6: hides banned rows, fetches extra pages to fill, and sends identical requests", async () => {
      // First run without bans
      await setState(STATE_KEYS.hideBannedResults, "true");
      const noBanPage = await centrifugeClient.followers(uuid(1), { limit: 5 });
      expect(noBanPage.items).toHaveLength(5);
      expect(noBanPage.hiddenBanned).toBe(0);
      const requestsWithoutBans = [...recordedRequests];

      // Second run with 3 of the first 5 rows banned
      recordedRequests.length = 0;
      bannedIds.add(uuid(100));
      bannedIds.add(uuid(101));
      bannedIds.add(uuid(102));

      const res = await request(app).get(`/api/centrifuge/accounts/${uuid(1)}/followers?limit=5`);
      expect(res.status).toBe(200);
      expect(res.body.hiddenBanned).toBe(3);
      // 2 from first page + 5 from second page = 7 (full page >= 5 from two fetches)
      expect(res.body.items).toHaveLength(7);
      expect(res.body.items.map((x: { id: string }) => x.id)).not.toContain(uuid(100));
      expect(res.body.items.map((x: { id: string }) => x.id)).not.toContain(uuid(101));
      expect(res.body.items.map((x: { id: string }) => x.id)).not.toContain(uuid(102));

      // First request to Centrifuge is identical with and without bans (no ban info leaves PRM)
      expect(recordedRequests[0]).toEqual(requestsWithoutBans[0]);

      // At the end of the list, returns short page with nextCursor: null
      const endPage = await centrifugeClient.followers(uuid(1), { cursor: "10", limit: 5 });
      expect(endPage.items).toHaveLength(2);
      expect(endPage.nextCursor).toBeNull();
    });
  });
});
