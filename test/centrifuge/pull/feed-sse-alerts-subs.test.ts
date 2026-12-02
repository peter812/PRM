import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  centrifugeBlocklist,
  centrifugeOutbox,
  events,
  socialAccounts,
} from "@shared/schema";
import { db } from "../../../server/db";
import { ackAlert, pollAlerts } from "../../../server/centrifuge/alerts";
import { onLocalAccountsDeleted } from "../../../server/centrifuge/blocklist";
import { CF_EVENT_TYPES } from "../../../server/centrifuge/cf-events";
import { resetCentrifugeConfigForTests } from "../../../server/centrifuge/config";
import { slugToTypeId } from "../../../server/centrifuge/fields-map";
import { pullNow, resetPullWorkerForTests, startPullWorker } from "../../../server/centrifuge/pull-worker";
import { startSseClient } from "../../../server/centrifuge/sse-client";
import { STATE_KEYS, getNumberState, getState, setState } from "../../../server/centrifuge/state";
import { autoSubscribeSweep, trackLocally } from "../../../server/centrifuge/subscriptions";
import { clearKeyCache } from "../../../server/centrifuge/verify";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { isolateEnv, startFakeAndConfigure } from "../../helpers/fake";

describe("pull: feed loop, SSE, alerts, subscriptions, disabled", () => {
  isolateEnv();
  let fake: FakeCentrifuge | null = null;

  beforeEach(async () => {
    await resetDb();
    clearKeyCache();
    resetPullWorkerForTests();
    fake = await startFakeAndConfigure();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetPullWorkerForTests();
    clearKeyCache();
    const outbox = await db.select().from(centrifugeOutbox);
    expect(outbox).toHaveLength(0);
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it("pulls 1200 commits across 3 pages and advances last_pulled_seq; records apply_error on throw and continues", async () => {
    const f = fake!;
    const now = new Date().toISOString();

    for (let i = 0; i < 1200; i++) {
      f.injectRemote({
        parentHash: null,
        entityType: "social_account",
        entityId: randomUUID(),
        source: "extension",
        observedAt: now,
        createdAt: now,
        ops: [
          { op: "set", field: "type_slug", from: null, to: "instagram" },
          { op: "set", field: "username", from: null, to: `bulk_${i}` },
        ],
      });
    }
    // Tamper commit #505 so it fails verification and records apply_error
    f.commits[504].signature = "bad-sig";

    const res = await pullNow();
    expect(res.applied).toBe(1199);
    expect(await getNumberState(STATE_KEYS.lastPulledSeq, 0)).toBe(1200);
    expect(await getState(`apply_error:${f.commits[504].seq}`)).not.toBeNull();

    const commitGets = f.requests.filter((r) => r.method === "GET" && r.path.startsWith("/v1/commits"));
    expect(commitGets).toHaveLength(3);
  });

  it("SSE client wakes pull on injectRemote within 1s and reconnects if stream drops", async () => {
    const f = fake!;
    process.env.CENTRIFUGE_PULL_INTERVAL_MS = "60000";
    resetCentrifugeConfigForTests();

    startPullWorker();

    const targetId = randomUUID();
    const now = new Date().toISOString();
    f.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: targetId,
      source: "extension",
      observedAt: now,
      createdAt: now,
      ops: [
        { op: "set", field: "type_slug", from: null, to: "instagram" },
        { op: "set", field: "username", from: null, to: "sse_fast_user" },
      ],
    });

    const deadline = Date.now() + 2000;
    let found = false;
    while (Date.now() < deadline) {
      const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, targetId));
      if (row) {
        found = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(found).toBe(true);

    // Test SSE reconnect on error/drop
    let commitsCount = 0;
    const sse = startSseClient(
      () => {
        commitsCount += 1;
      },
      () => {},
      () => {},
    );
    try {
      const sseOpenDeadline = Date.now() + 1000;
      while (commitsCount < 1 && Date.now() < sseOpenDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(commitsCount).toBeGreaterThanOrEqual(1);

      const beforeDrop = commitsCount;
      const streamsBeforeDrop = f.requests.filter((r) => r.method === "GET" && r.path.startsWith("/v1/events")).length;
      f.dropSseClients();
      // sse-client INITIAL_BACKOFF_MS is 1000ms; wait for it to reconnect and receive the initial commits event.
      const reconnectDeadline = Date.now() + 2500;
      while (commitsCount <= beforeDrop && Date.now() < reconnectDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(commitsCount).toBeGreaterThan(beforeDrop);
      const eventStreams = f.requests.filter((r) => r.method === "GET" && r.path.startsWith("/v1/events"));
      expect(eventStreams.length).toBeGreaterThan(streamsBeforeDrop);
    } finally {
      sse.stop();
    }
  });

  it("polls alerts idempotently, acks expired, drops bad signature, and calls /v1/alerts/:id/ack", async () => {
    const f = fake!;
    const a1 = f.injectAlert({
      source: "admin",
      kind: "notice",
      severity: "warning",
      title: "Disk nearly full",
      audience: "all",
    });
    const expired = f.injectAlert({
      source: "system",
      kind: "notice",
      severity: "info",
      title: "Expired notice",
      audience: "all",
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    f.injectAlert(
      {
        source: "admin",
        kind: "notice",
        severity: "critical",
        title: "Tampered alert",
        audience: "all",
      },
      { signature: Buffer.from("bad-signature").toString("base64") },
    );

    const count1 = await pollAlerts();
    expect(count1).toBe(2);

    // Reset lastAlertId and poll again -> still 1 Event per valid alert, tampered skipped
    await setState(STATE_KEYS.lastAlertId, null);
    await pollAlerts();

    const rows = await db.select().from(events).where(eq(events.type, CF_EVENT_TYPES.alert));
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.title === "Tampered alert")).toBe(false);

    const expiredEvent = rows.find((r) => r.title === "Expired notice");
    expect(expiredEvent?.acknowledgedAt).not.toBeNull();

    await ackAlert(a1.id);
    expect(f.requests.some((r) => r.method === "POST" && r.path === `/v1/alerts/${a1.id}/ack`)).toBe(true);
    void expired;
  });

  it("autoSubscribeSweep batches visible accounts, skips parked/merged/banned, and blocklist + trackLocally work", async () => {
    const f = fake!;
    await setState(STATE_KEYS.shareMode, "all");

    const v1 = await insertAccount({ username: "vis1", centrifugeSubscribed: false });
    const v2 = await insertAccount({ username: "vis2", centrifugeSubscribed: false });
    await insertAccount({ username: "parked", pendingTypeName: "tiktok", centrifugeSubscribed: false });
    await insertAccount({ username: "banned", bannedAt: new Date(), centrifugeSubscribed: false });
    await insertAccount({ username: "merged", mergedInto: v1.id, centrifugeSubscribed: false });

    const swept = await autoSubscribeSweep();
    expect(swept).toBe(2);
    expect(f.subscriptions.has(v1.id)).toBe(true);
    expect(f.subscriptions.has(v2.id)).toBe(true);

    // Delete v1 -> blocklist row + unsubscribed + remote commit skipped
    await onLocalAccountsDeleted([
      {
        id: v1.id,
        centrifugeId: v1.id,
        typeId: slugToTypeId("instagram"),
        instagramUserId: null,
        username: "vis1",
      },
    ]);
    await db.delete(socialAccounts).where(eq(socialAccounts.id, v1.id));
    expect(f.subscriptions.has(v1.id)).toBe(false);

    const blRows = await db.select().from(centrifugeBlocklist);
    expect(blRows).toHaveLength(1);
    expect(blRows[0].reason).toBe("deleted");

    const now = new Date().toISOString();
    f.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: v1.id,
      source: "extension",
      observedAt: now,
      createdAt: now,
      ops: [
        { op: "set", field: "type_slug", from: null, to: "instagram" },
        { op: "set", field: "username", from: null, to: "vis1" },
      ],
    });
    await pullNow();
    expect(await db.select().from(socialAccounts).where(eq(socialAccounts.id, v1.id))).toHaveLength(0);

    // trackLocally on deleted account removes blocklist row and brings it back
    f.accounts.set(v1.id, {
      account: {
        id: v1.id,
        typeSlug: "instagram",
        username: "vis1_restored",
        nickname: null,
        imageSha256: null,
        isPrivate: false,
        isStub: false,
        mergedInto: null,
        platformUserId: null,
        bio: "restored",
        location: null,
        accountUrl: null,
        joinedAt: null,
        followersCount: 0,
        followingCount: 0,
        reportedFollowersCount: null,
        reportedFollowingCount: null,
        reportedPostsCount: null,
        createdAt: now,
        updatedAt: now,
      },
      headHash: "c".repeat(64),
      images: [],
      analysis: [],
      followersCount: 0,
      followingCount: 0,
    });

    const restoredId = await trackLocally(v1.id);
    expect(restoredId).toBe(v1.id);
    expect(await db.select().from(centrifugeBlocklist)).toHaveLength(0);
    const [restoredRow] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, v1.id));
    expect(restoredRow.bio).toBe("restored");
    expect(restoredRow.centrifugeSubscribed).toBe(true);
  });

  it("does nothing when CENTRIFUGE_ENABLED is false", async () => {
    process.env.CENTRIFUGE_ENABLED = "false";
    resetCentrifugeConfigForTests();

    startPullWorker();
    const res = await pullNow();
    expect(res.applied).toBe(0);
    expect(await autoSubscribeSweep()).toBe(0);
  });
});
