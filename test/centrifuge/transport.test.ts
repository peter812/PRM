import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { signRequest } from "@centrifuge/protocol/node";
import { cfRequest, CentrifugeHttpError, CentrifugeUnreachableError } from "../../server/centrifuge/transport";
import { getHandshake } from "../../server/centrifuge/handshake";
import type { FakeCentrifuge } from "../fake-centrifuge";
import { configureFor, startFakeAndConfigure } from "../helpers/fake";
import { resetDb } from "../helpers/db";

describe("transport", () => {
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
  });

  it("handshake works", async () => {
    const hs = await getHandshake(true);
    expect(hs?.instanceUuid).toBe(fake.instance.uuid);
    expect(hs?.serverPublicKey).toBe(fake.serverKey.publicKey);
  });

  it("the fake rejects a body changed after signing (signed bytes = sent bytes)", async () => {
    const path = "/v1/subscriptions";
    const signedBody = JSON.stringify({ accountIds: ["00000000-0000-4000-8000-000000000001"] });
    const sentBody = JSON.stringify({ accountIds: ["00000000-0000-4000-8000-000000000002"] });
    const headers = signRequest({
      method: "POST",
      pathWithQuery: path,
      body: signedBody,
      instanceUuid: fake.instance.uuid,
      privateKey: fake.instance.privateKey,
    });
    const res = await fetch(`${fake.url}${path}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: sentBody,
    });
    expect(res.status).toBe(401);

    // The same body through cfRequest is accepted.
    const ok = await cfRequest("POST", path, {
      body: JSON.parse(signedBody),
      schema: z.object({ snapshots: z.array(z.unknown()) }),
    });
    expect(ok.snapshots).toEqual([]);
  });

  it("query string order doesn't break the signature", async () => {
    const res = await cfRequest("GET", "/v1/commits", {
      query: { limit: 10, after: 0 },
      schema: z.object({ commits: z.array(z.unknown()) }),
    });
    expect(res.commits).toEqual([]);
  });

  it("404 -> CentrifugeHttpError with the code", async () => {
    const err = await cfRequest("GET", "/v1/accounts/00000000-0000-4000-8000-0000000000ff", {
      schema: z.unknown(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CentrifugeHttpError);
    expect((err as CentrifugeHttpError).status).toBe(404);
    expect((err as CentrifugeHttpError).code).toBe("not_found");
  });

  it("stopped server -> CentrifugeUnreachableError", async () => {
    const dead = await startFakeAndConfigure();
    await dead.close();
    const err = await cfRequest("POST", "/v1/handshake", { schema: z.unknown(), timeoutMs: 3000 }).catch((e) => e);
    expect(err).toBeInstanceOf(CentrifugeUnreachableError);
    configureFor(fake);
  });
});
