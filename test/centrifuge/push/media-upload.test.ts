import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mediaKeyFor, sha256Of, uploadOriginal } from "../../../server/centrifuge/media-upload";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { configureFor, startFakeAndConfigure } from "../../helpers/fake";

describe("media upload", () => {
  let fake: FakeCentrifuge;

  beforeAll(async () => {
    fake = await startFakeAndConfigure();
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(() => {
    configureFor(fake);
    fake.media.clear();
    fake.requests.length = 0;
  });

  const intents = () => fake.requests.filter((r) => r.path.endsWith("/media/upload-intent"));

  it("uploads the bytes and returns the sha256 and key", async () => {
    const buffer = Buffer.from("picture-bytes");
    const out = await uploadOriginal({ buffer, mime: "image/jpeg", width: 10, height: 10, quality: "hq" });
    const sha = sha256Of(buffer);
    expect(out!.sha256).toBe(sha);
    expect(fake.media.get(sha)?.equals(buffer)).toBe(true);
    expect((intents()[0].body as { quality: string }).quality).toBe("hq");
  });

  it("exists → no PUT, key from the key rule", async () => {
    const buffer = Buffer.from("already-there");
    const sha = sha256Of(buffer);
    fake.media.set(sha, buffer);
    const out = await uploadOriginal({ buffer, mime: "image/png", width: 1, height: 1, quality: "lq" });
    expect(out!.key).toBe(mediaKeyFor(sha, "image/png"));
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);
  });

  it("passes replaces through", async () => {
    const old = "c".repeat(64);
    await uploadOriginal({ buffer: Buffer.from("new"), mime: "image/jpeg", width: 1, height: 1, quality: "hq", replaces: old });
    expect((intents()[0].body as { replaces?: string }).replaces).toBe(old);
  });
});
