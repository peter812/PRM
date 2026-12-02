import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { generateKeypair, signCommit } from "@centrifuge/protocol/node";
import { pushResponseSchema } from "@centrifuge/protocol";
import { cfOpenEventStream, cfRequest } from "../../server/centrifuge/transport";
import type { FakeCentrifuge } from "./index";
import { configureFor, startFakeAndConfigure } from "../helpers/fake";

// Cast avoids "Type instantiation is excessively deep" when inferring T from the protocol schema.
const pushSchema = pushResponseSchema as unknown as z.ZodType<{ results: Array<{ status: string; code?: string }> }>;
const ACCOUNT_ID = "00000000-0000-4000-8000-0000000000a1";

function draft() {
  return {
    parentHash: null,
    entityType: "social_account" as const,
    entityId: ACCOUNT_ID,
    source: "manual",
    observedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ops: [{ op: "set" as const, field: "bio", from: null, to: "hi" }],
  };
}

describe("fake centrifuge", () => {
  let fake: FakeCentrifuge;

  beforeAll(async () => {
    fake = await startFakeAndConfigure();
  });

  afterAll(async () => {
    await fake.close();
  });

  it("rejects a commit signed with the wrong key as invalid_signature", async () => {
    configureFor(fake);
    const wrong = generateKeypair();
    const commit = signCommit({ ...draft(), authorInstance: fake.instance.uuid }, wrong.privateKey);
    const res = await cfRequest("POST", "/v1/commits", { body: { commits: [commit] }, schema: pushSchema });
    expect(res.results[0]).toMatchObject({ status: "rejected", code: "invalid_signature" });
  });

  it("pull excludes own commits", async () => {
    configureFor(fake);
    const own = signCommit({ ...draft(), authorInstance: fake.instance.uuid }, fake.instance.privateKey);
    const pushed = await cfRequest("POST", "/v1/commits", { body: { commits: [own] }, schema: pushSchema });
    expect(pushed.results[0].status).toBe("accepted");

    const remote = fake.injectRemote({ ...draft(), ops: [{ op: "set", field: "bio", from: "hi", to: "remote" }] });

    const pulled = await cfRequest("GET", "/v1/commits", {
      query: { after: 0, limit: 100 },
      schema: z.object({ commits: z.array(z.object({ hash: z.string(), authorInstance: z.string() })) }),
    });
    const hashes = pulled.commits.map((c) => c.hash);
    expect(hashes).toContain(remote.hash);
    expect(hashes).not.toContain(own.hash);
  });

  it("SSE sends `commits` on connect", async () => {
    configureFor(fake);
    const ac = new AbortController();
    const res = await cfOpenEventStream(ac.signal);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toMatch(/event: commits/);
    ac.abort();
    await reader.cancel().catch(() => {});
  });
});
