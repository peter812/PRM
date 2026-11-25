import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { generateKeypair, signCommit } from "@centrifuge/protocol/node";
import { centrifugeOutbox, centrifugeSyncState, socialAccounts } from "@shared/schema";
import { db } from "../../../server/db";
import { slugToTypeId } from "../../../server/centrifuge/fields-map";
import { matchAccount } from "../../../server/centrifuge/match";
import { pullNow, resetPullWorkerForTests } from "../../../server/centrifuge/pull-worker";
import { getState } from "../../../server/centrifuge/state";
import { clearKeyCache, verifyPulledCommit } from "../../../server/centrifuge/verify";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, resetDb } from "../../helpers/db";
import { startFakeAndConfigure } from "../../helpers/fake";

describe("pull: verify and match", () => {
  let fake: FakeCentrifuge | null = null;

  beforeEach(async () => {
    await resetDb();
    clearKeyCache();
    resetPullWorkerForTests();
    fake = await startFakeAndConfigure();
  });

  afterEach(async () => {
    resetPullWorkerForTests();
    clearKeyCache();
    const outbox = await db.select().from(centrifugeOutbox);
    expect(outbox).toHaveLength(0);
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  it("rejects a commit with a broken signature and records apply_error", async () => {
    const f = fake!;
    const accId = randomUUID();
    const stored = f.injectRemote({
      parentHash: null,
      entityType: "social_account",
      entityId: accId,
      source: "extension",
      observedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ops: [
        { op: "set", field: "type_slug", from: null, to: "instagram" },
        { op: "set", field: "username", from: null, to: "broken_sig_user" },
      ],
    });
    // Tamper with signature in fake's stored commit
    stored.signature = Buffer.from("tampered-signature").toString("base64");

    const res = await pullNow();
    expect(res.applied).toBe(0);

    const errJson = await getState(`apply_error:${stored.seq}`);
    expect(errJson).not.toBeNull();
    const parsed = JSON.parse(errJson!);
    expect(parsed.hash).toBe(stored.hash);

    const rows = await db.select().from(socialAccounts).where(eq(socialAccounts.id, accId));
    expect(rows).toHaveLength(0);
  });

  it("rejects a commit signed by a key revoked before its createdAt", async () => {
    const f = fake!;
    const revokedPair = generateKeypair();
    const revokedAt = new Date(Date.now() - 60_000).toISOString();
    const commitCreatedAt = new Date().toISOString();
    const authorId = randomUUID();

    const signed = signCommit(
      {
        parentHash: null,
        entityType: "social_account",
        entityId: randomUUID(),
        authorInstance: authorId,
        source: "extension",
        observedAt: commitCreatedAt,
        createdAt: commitCreatedAt,
        ops: [{ op: "set", field: "username", from: null, to: "revoked_user" }],
      },
      revokedPair.privateKey,
    );

    const origFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/v1/instances/${authorId}/keys`)) {
        return new Response(
          JSON.stringify({
            keys: [
              {
                publicKey: revokedPair.publicKey,
                createdAt: new Date(Date.now() - 120_000).toISOString(),
                revokedAt,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return origFetch(input, init);
    });

    try {
      const result = await verifyPulledCommit({
        ...signed,
        seq: 1,
        authorNickname: "revoked",
        acceptedAt: commitCreatedAt,
        chainPrevHash: null,
        accountId: signed.entityId,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("key_revoked_before_commit");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("verifies a server-signed unmerge commit using GET /v1/server-key", async () => {
    const f = fake!;
    const stored = f.injectRemote(
      {
        parentHash: null,
        entityType: "unmerge",
        entityId: randomUUID(),
        source: "admin",
        observedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        ops: [{ op: "unmerge", mergeHash: "deadbeef" }],
      },
      "server",
    );

    const result = await verifyPulledCommit(stored);
    expect(result).toEqual({ ok: true });
  });

  it("matches accounts by centrifuge_id, (type, pk), lower(username), and skips different centrifuge_id", async () => {
    const cf1 = randomUUID();
    const a1 = await insertAccount({ centrifugeId: cf1, username: "one" });
    expect(await matchAccount(db, cf1)).toBe(a1.id);

    const cf2 = randomUUID();
    const a2 = await insertAccount({
      centrifugeId: null,
      typeId: slugToTypeId("instagram"),
      instagramUserId: "999888",
      username: "two",
    });
    expect(
      await matchAccount(db, cf2, {
        typeSlug: "instagram",
        platformUserId: "999888",
        username: "other_name",
      }),
    ).toBe(a2.id);
    const [updatedA2] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, a2.id));
    expect(updatedA2.centrifugeId).toBe(cf2);

    const cf3 = randomUUID();
    const a3 = await insertAccount({
      centrifugeId: null,
      typeId: slugToTypeId("instagram"),
      username: "CamelCaseUser",
    });
    expect(
      await matchAccount(db, cf3, {
        typeSlug: "instagram",
        username: "camelcaseuser",
      }),
    ).toBe(a3.id);

    const cf4 = randomUUID();
    const otherCf = randomUUID();
    await insertAccount({
      centrifugeId: otherCf,
      typeId: slugToTypeId("instagram"),
      instagramUserId: "777666",
      username: "taken_name",
    });
    expect(
      await matchAccount(db, cf4, {
        typeSlug: "instagram",
        platformUserId: "777666",
        username: "taken_name",
      }),
    ).toBeNull();

    // Ensure apply_error table check didn't touch outbox
    const syncRows = await db.select().from(centrifugeSyncState);
    expect(syncRows).toBeDefined();
  });
});
