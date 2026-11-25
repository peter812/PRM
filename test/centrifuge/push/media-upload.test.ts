import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { contentRefPrefix } from "@centrifuge/protocol";
import { mediaKeyFor, sha256Of, uploadOriginal, type UploadTiming } from "../../../server/centrifuge/media-upload";
import * as prmS3 from "../../../server/prm-s3";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { configureFor, startFakeAndConfigure } from "../../helpers/fake";

// A fake of PRM-s3-Scale's ref API (plan §4.2): mint, /_ref/info and the byte read.
vi.mock("../../../server/prm-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../server/prm-s3")>();
  return {
    ...actual,
    getPrmS3Config: vi.fn(async () => ({ baseBucket: "prm", bucketMap: {}, bucketPrefix: "", isConfigured: true })),
    prmS3RefsInfo: vi.fn(async () => ({ version: 1, maxExpirySeconds: 3600, buckets: { prm: { dedupGroup: "prm" } } })),
    mintContentRef: vi.fn(),
    getPrmS3ObjectBuffer: vi.fn(),
  };
});

const mint = vi.mocked(prmS3.mintContentRef);
const readStored = vi.mocked(prmS3.getPrmS3ObjectBuffer);
const refsInfo = vi.mocked(prmS3.prmS3RefsInfo);

const KEY = "images/profile_abc.jpg";
const REF = `cr1.${"a".repeat(43)}.zzzzzz.${"b".repeat(22)}`;
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);

function minted(buffer: Buffer, over: Partial<prmS3.MintedContentRef> = {}): prmS3.MintedContentRef {
  return { ref: REF, sha256: sha256Of(buffer), size: buffer.length, contentType: "image/jpeg", expiresAt: inMinutes(5), ...over };
}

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
    fake.uploadIntentRefHandler = undefined;
    fake.refsEnabled = true; // these tests mean a Centrifuge that can redeem refs
    mint.mockReset();
    readStored.mockReset();
    refsInfo.mockClear();
  });

  const intents = () => fake.requests.filter((r) => r.path.endsWith("/media/upload-intent"));
  // The fake records /v1 calls only; a PUT to its presigned url shows up as bytes in fake.media.
  const putHappened = (sha: string) => fake.media.has(sha);
  const base = { mime: "image/jpeg", width: 10, height: 10, quality: "hq" as const };

  it("uploads the bytes and returns the sha256 and key", async () => {
    const buffer = Buffer.from("picture-bytes");
    const out = await uploadOriginal({ source: { kind: "buffer", buffer }, ...base });
    const sha = sha256Of(buffer);
    expect(out!.sha256).toBe(sha);
    expect(fake.media.get(sha)?.equals(buffer)).toBe(true);
    expect((intents()[0].body as { quality: string }).quality).toBe("hq");
  });

  it("exists → no PUT, key from the key rule", async () => {
    const buffer = Buffer.from("already-there");
    const sha = sha256Of(buffer);
    fake.media.set(sha, buffer);
    const out = await uploadOriginal({ source: { kind: "buffer", buffer }, mime: "image/png", width: 1, height: 1, quality: "lq" });
    expect(out!.key).toBe(mediaKeyFor(sha, "image/png"));
    expect(intents()).toHaveLength(1);
  });

  it("passes replaces through", async () => {
    const old = "c".repeat(64);
    await uploadOriginal({ source: { kind: "buffer", buffer: Buffer.from("new") }, ...base, replaces: old });
    expect((intents()[0].body as { replaces?: string }).replaces).toBe(old);
  });

  it("stored, ref accepted → intent carries ref + phash + stored sha/size, no PUT, timing says linked", async () => {
    const stored = Buffer.from("stored-bytes");
    mint.mockResolvedValue(minted(stored));
    const timings: UploadTiming[] = [];
    const out = await uploadOriginal({ source: { kind: "stored", key: KEY }, ...base, phash: "0123456789abcdef" }, (t) =>
      timings.push(t),
    );
    const body = intents()[0].body as { ref?: string; phash?: string; sha256: string; size: number };
    expect(body).toMatchObject({ ref: REF, phash: "0123456789abcdef", sha256: sha256Of(stored), size: stored.length });
    expect(mint).toHaveBeenCalledWith(KEY, { aud: "*", expiresSec: 300 });
    expect(putHappened(sha256Of(stored))).toBe(false);
    expect(readStored).not.toHaveBeenCalled();
    expect(out!.key).toBe(mediaKeyFor(sha256Of(stored), "image/jpeg"));
    expect(timings[0]).toMatchObject({ linked: true, putMs: null, bytesSaved: stored.length });
  });

  it("stored without a buffer: a converted object is described by its stored type", async () => {
    const stored = Buffer.from("webp-bytes");
    mint.mockResolvedValue(minted(stored, { contentType: "image/webp" }));
    const out = await uploadOriginal({ source: { kind: "stored", key: KEY }, ...base });
    expect((intents()[0].body as { mime: string }).mime).toBe("image/webp");
    expect(out).toMatchObject({ mime: "image/webp", key: mediaKeyFor(sha256Of(stored), "image/webp") });
  });

  it("stored, upload + refError → PUT of the stored bytes read from PRM-S3", async () => {
    const stored = Buffer.from("stored-needs-put");
    mint.mockResolvedValue(minted(stored));
    readStored.mockResolvedValue({ buffer: stored, mimeType: "image/jpeg" });
    fake.scriptUploadIntentRef([{ refError: "ContentRefNotSupported" }]);
    const out = await uploadOriginal({ source: { kind: "stored", key: KEY }, ...base });
    expect(putHappened(sha256Of(stored))).toBe(true);
    expect(fake.media.get(sha256Of(stored))?.equals(stored)).toBe(true);
    expect(out!.sha256).toBe(sha256Of(stored));
  });

  it("stored with buffer, upload + refError → PUTs the caller's buffer without reading PRM-S3", async () => {
    const buffer = Buffer.from("fresh-scrape");
    mint.mockResolvedValue(minted(buffer));
    fake.scriptUploadIntentRef([{ refError: "InvalidContentRef" }]);
    await uploadOriginal({ source: { kind: "stored", key: KEY, buffer }, ...base });
    expect(readStored).not.toHaveBeenCalled();
    expect(fake.media.get(sha256Of(buffer))?.equals(buffer)).toBe(true);
  });

  it("buffer whose sha differs from the minted sha (WebP-converted, CR7) → no ref sent, bytes PUT", async () => {
    const original = Buffer.from("original-jpeg");
    mint.mockResolvedValue(minted(Buffer.from("converted-webp")));
    await uploadOriginal({ source: { kind: "stored", key: KEY, buffer: original }, ...base });
    expect(intents()).toHaveLength(1);
    const body = intents()[0].body as { ref?: string; sha256: string };
    expect(body.ref).toBeUndefined();
    expect(body.sha256).toBe(sha256Of(original));
    expect(fake.media.get(sha256Of(original))?.equals(original)).toBe(true);
  });

  it("a stored ref with ≥ 60 s left → no mint; intent carries that ref", async () => {
    const buffer = Buffer.from("just-stored");
    const ref = { ref: REF, sha256: sha256Of(buffer), expiresAt: inMinutes(10) };
    await uploadOriginal({ source: { kind: "stored", key: KEY, buffer, ref }, ...base });
    expect(mint).not.toHaveBeenCalled();
    expect((intents()[0].body as { ref?: string }).ref).toBe(REF);
  });

  it("a stored ref with size + contentType and no buffer → no mint; size and stored type from the ref", async () => {
    const ref = { ref: REF, sha256: "e".repeat(64), expiresAt: inMinutes(10), size: 777, contentType: "image/webp" };
    const out = await uploadOriginal({ source: { kind: "stored", key: KEY, ref }, ...base });
    expect(mint).not.toHaveBeenCalled();
    expect(intents()[0].body).toMatchObject({ ref: REF, size: 777, mime: "image/webp", sha256: "e".repeat(64) });
    expect(out).toMatchObject({ mime: "image/webp", key: mediaKeyFor("e".repeat(64), "image/webp") });
  });

  it("a stored ref without size and no buffer → mints (UploadedRef from an older prm-s3)", async () => {
    const stored = Buffer.from("no-size-ref");
    mint.mockResolvedValue(minted(stored));
    const ref = { ref: "cr1.cached", sha256: sha256Of(stored), expiresAt: inMinutes(10) };
    await uploadOriginal({ source: { kind: "stored", key: KEY, ref }, ...base });
    expect(mint).toHaveBeenCalledTimes(1);
    expect((intents()[0].body as { size: number }).size).toBe(stored.length);
  });

  it("a stored ref with < 60 s left → mints", async () => {
    const buffer = Buffer.from("old-ref");
    mint.mockResolvedValue(minted(buffer));
    const ref = { ref: "cr1.stale", sha256: sha256Of(buffer), expiresAt: new Date(Date.now() + 30_000) };
    await uploadOriginal({ source: { kind: "stored", key: KEY, buffer, ref }, ...base });
    expect(mint).toHaveBeenCalledTimes(1);
    expect((intents()[0].body as { ref?: string }).ref).toBe(REF);
  });

  it("mint returns null (ContentRefNotSupported / store answered x-prm-content-ref-error) → today's byte path", async () => {
    const stored = Buffer.from("no-refs-here");
    mint.mockResolvedValue(null);
    readStored.mockResolvedValue({ buffer: stored, mimeType: "image/jpeg" });
    await uploadOriginal({ source: { kind: "stored", key: KEY }, ...base });
    expect((intents()[0].body as { ref?: string }).ref).toBeUndefined();
    expect(fake.media.get(sha256Of(stored))?.equals(stored)).toBe(true);
  });

  it("mint throws (network, AccessDenied) → falls back to bytes, no error surfaced", async () => {
    const buffer = Buffer.from("mint-broke");
    mint.mockRejectedValue(new prmS3.RefError("AccessDenied", 403));
    const out = await uploadOriginal({ source: { kind: "stored", key: KEY, buffer }, ...base });
    expect(out!.sha256).toBe(sha256Of(buffer));
    expect((intents()[0].body as { ref?: string }).ref).toBeUndefined();
  });

  it("bucket not listed in /_ref/info → no mint call, bytes", async () => {
    refsInfo.mockResolvedValueOnce(null);
    const buffer = Buffer.from("no-info");
    await uploadOriginal({ source: { kind: "stored", key: KEY, buffer }, ...base });
    expect(mint).not.toHaveBeenCalled();
    expect(fake.media.get(sha256Of(buffer))?.equals(buffer)).toBe(true);
  });

  it("an oversized phash is left out instead of failing the intent", async () => {
    await uploadOriginal({ source: { kind: "buffer", buffer: Buffer.from("big-phash") }, ...base, phash: "f".repeat(300) });
    expect((intents()[0].body as { phash?: string }).phash).toBeUndefined();
  });

  it("logs only the ref's prefix", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const buffer = Buffer.from("log-check");
    mint.mockResolvedValue(minted(buffer));
    fake.scriptUploadIntentRef([{ refError: "x" }]);
    await uploadOriginal({ source: { kind: "stored", key: KEY, buffer }, ...base });
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain(contentRefPrefix(REF));
    expect(logged).not.toContain(REF);
    warn.mockRestore();
  });
});
