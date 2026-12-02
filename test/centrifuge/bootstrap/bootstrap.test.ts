import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AccountSnapshot } from "@centrifuge/protocol";
import { socialAccounts } from "@shared/schema";
import { db } from "../../../server/db";
import { runBootstrap } from "../../../server/centrifuge/bootstrap";
import { runAccountStep } from "../../../server/centrifuge/bootstrap-steps/accounts";
import { BOOTSTRAP_KEYS, type StepContext } from "../../../server/centrifuge/bootstrap-steps/types";
import { resetPushWorkerForTests } from "../../../server/centrifuge/push-worker";
import { STATE_KEYS, getState, setState } from "../../../server/centrifuge/state";
import { getStatus } from "../../../server/centrifuge/status";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { configureFor, getClosedPortUrl, startFakeAndConfigure } from "../../helpers/fake";

/** A Centrifuge account as the fake serves it. Kept here: importing it from another test file would run that file's tests too. */
function snapshot(id: string, username: string, platformUserId: string | null): AccountSnapshot {
  const now = new Date().toISOString();
  return {
    account: {
      id,
      typeSlug: "instagram",
      username,
      nickname: null,
      imageSha256: null,
      isPrivate: false,
      isStub: false,
      mergedInto: null,
      platformUserId,
      bio: null,
      location: null,
      accountUrl: null,
      joinedAt: null,
      followersCount: null,
      followingCount: null,
      reportedFollowersCount: null,
      reportedFollowingCount: null,
      reportedPostsCount: null,
      createdAt: now,
      updatedAt: now,
    },
    headHash: null,
    images: [],
    analysis: [],
    followersCount: 0,
    followingCount: 0,
  } as unknown as AccountSnapshot;
}

const lines: string[] = [];
const ctx: StepContext = { log: (s) => void lines.push(s), onProgress: async () => {} };

function commitsFor(fake: FakeCentrifuge, entityId: string) {
  return fake.commits.filter((c) => c.entityId === entityId);
}

describe("bootstrap", () => {
  let fake: FakeCentrifuge;

  beforeAll(async () => {
    fake = await startFakeAndConfigure();
  });
  afterAll(async () => {
    await fake.close();
  });

  beforeEach(async () => {
    await resetDb();
    configureFor(fake);
    resetPushWorkerForTests();
    fake.commits.length = 0;
    fake.requests.length = 0;
    fake.accounts.clear();
    fake.handshake.shareMode = "all";
    await setState(STATE_KEYS.shareMode, "all");
    lines.length = 0;
  });

  it("creates an account Centrifuge doesn't know, and sends it", async () => {
    const a = await insertAccount({ username: "new_one", instagramUserId: "111" });
    const r = await runAccountStep(ctx);

    expect(r).toMatchObject({ step: 2, done: 1, skipped: 0, failed: 0 });
    const sent = commitsFor(fake, a.id);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0].source).toBe("bootstrap");
    expect(await getState(BOOTSTRAP_KEYS.step2Cursor)).toBe(a.id);
  });

  it("links an account Centrifuge already has and sends an observation dated by the last scrape", async () => {
    const scraped = new Date("2026-03-01T12:00:00.000Z");
    const a = await insertAccount({ username: "known", instagramUserId: "222", lastScrapedAt: scraped, bio: "hello" });
    const cfId = randomUUID();
    fake.accounts.set(cfId, snapshot(cfId, "known", "222"));

    const r = await runAccountStep(ctx);

    expect(r.done).toBe(1);
    const [row] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, a.id));
    expect(row.centrifugeId).toBe(cfId);
    const sent = fake.commits.filter((c) => c.source === "bootstrap");
    expect(sent.some((c) => (c as { isCreate?: boolean }).isCreate)).toBe(false);
    expect(sent.some((c) => c.observedAt === scraped.toISOString())).toBe(true);
  });

  it("skips banned and merged accounts", async () => {
    const keep = await insertAccount();
    await insertAccount({ bannedAt: new Date() });
    await insertAccount({ mergedInto: keep.id });

    const r = await runAccountStep(ctx);

    expect(r).toMatchObject({ done: 1, skipped: 2 });
  });

  it("resumes after the saved cursor", async () => {
    const first = await insertAccount({ username: "aaa" });
    const second = await insertAccount({ username: "bbb" });
    const [lo, hi] = [first.id, second.id].sort();
    await setState(BOOTSTRAP_KEYS.step2Cursor, lo);

    const r = await runAccountStep(ctx);

    expect(r.done).toBe(1);
    expect(r.notes).toContain("resumed after 1 accounts");
    expect(commitsFor(fake, lo)).toHaveLength(0);
    expect(commitsFor(fake, hi).length).toBeGreaterThan(0);
  });

  it("runs every step, records progress, and skips finished steps on a re-run", async () => {
    await insertAccount();

    const results = await runBootstrap({ log: () => {} });

    expect(results.map((r) => r.step)).toEqual([1, 2, 3, 4, 5]);
    expect(results[3].notes[0]).toMatch(/^skipped: analysis hooks not built/);
    const status = await getStatus();
    expect(status.bootstrap?.finishedAt).toBeTruthy();

    const again = await runBootstrap({ steps: [1, 3], log: () => {} });
    expect(again.map((r) => r.notes)).toEqual([["already done"], ["already done"]]);

    const restarted = await runBootstrap({ steps: [1], restart: true, log: () => {} });
    expect(restarted[0].notes).not.toContain("already done");
  });
});

describe("bootstrap CLI", () => {
  const run = (env: Record<string, string | undefined>) =>
    spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "server/centrifuge/bootstrap-cli.ts"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 60_000,
    });

  it("exits 1 when Centrifuge is disabled", async () => {
    await resetDb();
    const r = run({ CENTRIFUGE_ENABLED: "false" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Centrifuge is disabled");
  });

  it("exits 1 when the handshake fails", async () => {
    const closedUrl = await getClosedPortUrl();
    const r = run({ CENTRIFUGE_ENABLED: "true", CENTRIFUGE_URL: closedUrl });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("handshake failed");
  });
}, 120_000);
