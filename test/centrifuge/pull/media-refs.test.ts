import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { photos } from "@shared/schema";
import { db } from "../../../server/db";
import { queueMediaCopy, resetMediaJobsForTests, runMediaJobsOnce } from "../../../server/centrifuge/media-jobs";
import * as prmS3 from "../../../server/prm-s3";
import * as vite from "../../../server/vite";
import type { FakeCentrifuge, FakeMediaRef } from "../../fake-centrifuge";
import { resetDb } from "../../helpers/db";
import { startFakeAndConfigure } from "../../helpers/fake";

// profiles/ lands in "prm", media/ in "prm-media" (bucketForKey is the real one).
const S3_CFG = { isConfigured: true, baseBucket: "prm", bucketMap: { "media/": "prm-media" }, bucketPrefix: "" };

vi.mock("../../../server/prm-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../server/prm-s3")>();
  return {
    ...actual,
    getPrmS3Config: vi.fn(),
    getPrmS3Client: vi.fn(),
    getPrmS3ObjectBuffer: vi.fn(),
    prmS3RefsInfo: vi.fn(),
    redeemContentRef: vi.fn(),
    uploadProfileImage: vi.fn(),
    uploadMedia: vi.fn(),
  };
});

vi.mock("../../../server/vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../server/vite")>();
  return { ...actual, log: vi.fn() };
});

function sha(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function refFor(sha256: string, ttlSec = 900): string {
  const exp = Math.floor(Date.now() / 1000 + ttlSec).toString(36);
  return `cr1.${Buffer.from(sha256, "hex").toString("base64url")}.${exp}.${"A".repeat(22)}`;
}

function entry(sha256: string, over: Partial<FakeMediaRef> = {}): FakeMediaRef {
  return {
    ref: refFor(sha256),
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    mime: "image/jpeg",
    size: 1234,
    width: 640,
    height: 480,
    phash: "0123456789abcdef",
    quality: "hq",
    ...over,
  };
}

function profileTarget() {
  return { kind: "account_image" as const, accountId: randomUUID(), isCurrent: false };
}

describe("pull: media by content ref", () => {
  let fake: FakeCentrifuge | null = null;
  let uploads = 0;
  const s3Send = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    await resetDb();
    resetMediaJobsForTests();
    fake = await startFakeAndConfigure();
    uploads = 0;
    vi.mocked(prmS3.getPrmS3Config).mockResolvedValue(S3_CFG as unknown as prmS3.PrmS3Config);
    s3Send.mockReset().mockResolvedValue({});
    vi.mocked(prmS3.getPrmS3Client).mockResolvedValue({
      client: { send: s3Send },
      cfg: S3_CFG,
      endpoint: "http://prm-s3.test",
    } as unknown as Awaited<ReturnType<typeof prmS3.getPrmS3Client>>);
    vi.mocked(prmS3.prmS3RefsInfo).mockResolvedValue({
      version: 1,
      maxExpirySeconds: 3600,
      buckets: { prm: { dedupGroup: "prm" }, "prm-media": { dedupGroup: "prm" } },
    });
    vi.mocked(prmS3.redeemContentRef).mockImplementation(async (p) => `/api/prm-s3/${p.key}`);
    vi.mocked(prmS3.uploadProfileImage).mockImplementation(async () => `/api/prm-s3/profiles/dl-${++uploads}.jpg`);
    vi.mocked(prmS3.uploadMedia).mockImplementation(async () => `/api/prm-s3/media/dl-${++uploads}.mp4`);
  });

  afterEach(async () => {
    vi.mocked(prmS3.redeemContentRef).mockReset();
    resetMediaJobsForTests();
    if (fake) {
      await fake.close();
      fake = null;
    }
  });

  function refsRequests() {
    return fake!.requests.filter((r) => r.path === "/v1/media/refs") as Array<{ body: { sha256s: string[]; aud: string } }>;
  }
  function urlsRequests() {
    return fake!.requests.filter((r) => r.path === "/v1/media/urls") as Array<{ body: { sha256s: string[] } }>;
  }

  it("links one, downloads a null entry and a failed redeem, and logs one line", async () => {
    const f = fake!;
    const bytes = [1, 2, 3].map((n) => Buffer.from(`picture-${n}-${randomUUID()}`));
    const [s1, s2, s3] = bytes.map(sha);
    bytes.forEach((b) => f.media.set(sha(b), b));
    f.mediaRefs.set(s1, entry(s1));
    f.mediaRefs.set(s2, null);
    f.mediaRefs.set(s3, entry(s3));
    vi.mocked(prmS3.redeemContentRef).mockImplementation(async (p) => {
      if (p.sha256 === s3) throw new prmS3.RefError("InvalidContentRef", 403);
      return `/api/prm-s3/${p.key}`;
    });

    for (const s of [s1, s2, s3]) await queueMediaCopy({ sha256: s, target: profileTarget() });
    const done = await runMediaJobsOnce();
    expect(done).toBe(3);

    // Refs asked once, for all three, with the profiles bucket as aud.
    expect(refsRequests()).toHaveLength(1);
    expect(refsRequests()[0].body.aud).toBe("prm");
    expect(new Set(refsRequests()[0].body.sha256s)).toEqual(new Set([s1, s2, s3]));

    // Redeemed into the byte path's folder, never logged in full.
    expect(prmS3.redeemContentRef).toHaveBeenCalledWith(
      expect.objectContaining({ key: `profiles/centrifuge_${s1}.jpg`, sha256: s1, contentType: "image/jpeg" }),
    );

    // Only the two that weren't linked go through /v1/media/urls and get downloaded.
    expect(urlsRequests()).toHaveLength(1);
    expect(new Set(urlsRequests()[0].body.sha256s)).toEqual(new Set([s2, s3]));
    expect(prmS3.uploadProfileImage).toHaveBeenCalledTimes(2);

    const [linked] = await db.select().from(photos).where(eq(photos.fileHash, s1));
    expect(linked.location).toBe(`/api/prm-s3/profiles/centrifuge_${s1}.jpg`);
    expect(linked.perceptualHash).toBe("0123456789abcdef");
    expect(linked.widthPx).toBe(640);
    expect(linked.heightPx).toBe(480);
    for (const s of [s2, s3]) {
      const rows = await db.select().from(photos).where(eq(photos.fileHash, s));
      expect(rows).toHaveLength(1);
      expect(rows[0].location).toMatch(/^\/api\/prm-s3\/profiles\/dl-\d\.jpg$/);
    }

    const lines = vi.mocked(vite.log).mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes("linked "))).toEqual([
      "[Centrifuge media] linked 1, downloaded 2, bytes saved 1234",
    ]);
    const fullRefs = [f.mediaRefs.get(s1)!.ref, f.mediaRefs.get(s3)!.ref];
    for (const l of lines) for (const r of fullRefs) expect(l).not.toContain(r);

    // The default bucket is checked once before redeeming into it (a first run has none yet).
    const heads = s3Send.mock.calls.filter((c) => c[0]?.constructor?.name === "HeadBucketCommand");
    expect(heads).toHaveLength(1);
    expect(heads[0][0].input).toEqual({ Bucket: "prm" });
  });

  it("creates the default bucket when it is missing, once per process", async () => {
    const f = fake!;
    s3Send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === "HeadBucketCommand") throw new Error("NotFound");
      return {};
    });
    const a = sha(Buffer.from(`nb-a-${randomUUID()}`));
    const b = sha(Buffer.from(`nb-b-${randomUUID()}`));
    f.mediaRefsHandler = (list) => Object.fromEntries(list.map((s) => [s, entry(s)]));

    await queueMediaCopy({ sha256: a, target: profileTarget() });
    await runMediaJobsOnce();
    await queueMediaCopy({ sha256: b, target: profileTarget() });
    await runMediaJobsOnce();

    const names = s3Send.mock.calls.map((c) => c[0].constructor.name);
    expect(names).toEqual(["HeadBucketCommand", "CreateBucketCommand"]);
    expect(prmS3.redeemContentRef).toHaveBeenCalledTimes(2);
  });

  it("downloads all when Centrifuge answers every sha256 with null", async () => {
    const f = fake!;
    const bytes = [Buffer.from(`n1-${randomUUID()}`), Buffer.from(`n2-${randomUUID()}`)];
    bytes.forEach((b) => f.media.set(sha(b), b));
    f.mediaRefsHandler = (list) => Object.fromEntries(list.map((s) => [s, null]));
    for (const b of bytes) await queueMediaCopy({ sha256: sha(b), target: profileTarget() });

    expect(await runMediaJobsOnce()).toBe(2);
    expect(prmS3.redeemContentRef).not.toHaveBeenCalled();
    expect(new Set(urlsRequests()[0].body.sha256s)).toEqual(new Set(bytes.map(sha)));
    expect(prmS3.uploadProfileImage).toHaveBeenCalledTimes(2);
  });

  it("groups sha256s by destination bucket and passes that bucket as aud", async () => {
    const f = fake!;
    const a = sha(Buffer.from(`a-${randomUUID()}`));
    const b = sha(Buffer.from(`b-${randomUUID()}`));
    const seen: Array<{ shas: string[]; aud: string }> = [];
    f.mediaRefsHandler = (shas, aud) => {
      seen.push({ shas, aud });
      return Object.fromEntries(shas.map((s) => [s, entry(s)]));
    };

    await queueMediaCopy({ sha256: a, target: profileTarget() });
    await queueMediaCopy({ sha256: b, target: { kind: "post_media", postId: randomUUID(), index: 0 } });
    await runMediaJobsOnce();

    expect(seen).toHaveLength(2);
    expect(seen).toEqual(
      expect.arrayContaining([
        { shas: [a], aud: "prm" },
        { shas: [b], aud: "prm-media" },
      ]),
    );
    expect(prmS3.redeemContentRef).toHaveBeenCalledWith(expect.objectContaining({ key: `profiles/centrifuge_${a}.jpg` }));
    expect(prmS3.redeemContentRef).toHaveBeenCalledWith(expect.objectContaining({ key: `media/centrifuge_${b}.jpg` }));
    expect(urlsRequests()).toHaveLength(0);
  });

  it("asks in batches of at most 100", async () => {
    const f = fake!;
    const shas = Array.from({ length: 101 }, (_, i) => sha(Buffer.from(`batch-${i}-${randomUUID()}`)));
    f.mediaRefsHandler = (list) => Object.fromEntries(list.map((s) => [s, entry(s)]));
    for (const s of shas) await queueMediaCopy({ sha256: s, target: profileTarget() });

    const done = await runMediaJobsOnce(200);
    expect(done).toBe(101);
    expect(refsRequests().map((r) => r.body.sha256s.length).sort((x, y) => x - y)).toEqual([1, 100]);
    expect(prmS3.redeemContentRef).toHaveBeenCalledTimes(101);
    expect(urlsRequests()).toHaveLength(0);
  });

  it("falls back to downloads for all when the refs call fails", async () => {
    const f = fake!;
    const bytes = [Buffer.from(`x-${randomUUID()}`), Buffer.from(`y-${randomUUID()}`)];
    bytes.forEach((b) => f.media.set(sha(b), b));
    f.mediaRefsHandler = () => {
      throw new Error("boom");
    };
    for (const b of bytes) await queueMediaCopy({ sha256: sha(b), target: profileTarget() });

    expect(await runMediaJobsOnce()).toBe(2);
    expect(prmS3.redeemContentRef).not.toHaveBeenCalled();
    expect(prmS3.uploadProfileImage).toHaveBeenCalledTimes(2);
  });

  it("doesn't ask Centrifuge when PRM-S3 has no ref support", async () => {
    const f = fake!;
    const b = Buffer.from(`z-${randomUUID()}`);
    f.media.set(sha(b), b);
    f.mediaRefs.set(sha(b), entry(sha(b)));
    vi.mocked(prmS3.prmS3RefsInfo).mockResolvedValue(null);
    await queueMediaCopy({ sha256: sha(b), target: profileTarget() });

    expect(await runMediaJobsOnce()).toBe(1);
    expect(refsRequests()).toHaveLength(0);
    expect(prmS3.uploadProfileImage).toHaveBeenCalledTimes(1);
  });

  it("downloads instead of redeeming an expired ref or an unsafe type; redeems one without a usable phash", async () => {
    const f = fake!;
    const bytes = [1, 2, 3, 4, 5].map((n) => Buffer.from(`edge-${n}-${randomUUID()}`));
    const [expired, html, noHash, badHash, oddSize] = bytes.map(sha);
    bytes.forEach((b) => f.media.set(sha(b), b));
    f.mediaRefs.set(expired, entry(expired, { expiresAt: new Date(Date.now() - 1000).toISOString() }));
    f.mediaRefs.set(html, entry(html, { mime: "text/html" }));
    f.mediaRefs.set(noHash, entry(noHash, { phash: null }));
    f.mediaRefs.set(badHash, entry(badHash, { phash: "not-a-hash" }));
    f.mediaRefs.set(oddSize, entry(oddSize, { width: 0 }));
    for (const s of bytes.map(sha)) await queueMediaCopy({ sha256: s, target: profileTarget() });

    // PRM's copy of a phash-less ref is read back to hash it; these bytes aren't an image, so the hash is null.
    vi.mocked(prmS3.getPrmS3ObjectBuffer).mockImplementation(async () => ({
      buffer: Buffer.from("not an image"),
      mimeType: "image/jpeg",
    }));

    expect(await runMediaJobsOnce()).toBe(5);
    expect(prmS3.redeemContentRef).toHaveBeenCalledTimes(3);
    for (const s of [noHash, badHash, oddSize]) {
      expect(prmS3.redeemContentRef).toHaveBeenCalledWith(expect.objectContaining({ sha256: s }));
    }
    expect(prmS3.getPrmS3ObjectBuffer).toHaveBeenCalledTimes(2);
    expect(new Set(urlsRequests()[0].body.sha256s)).toEqual(new Set([expired, html]));
    const [hashless] = await db.select().from(photos).where(eq(photos.fileHash, noHash));
    expect(hashless.perceptualHash).toBeNull();

    // A bad width is dropped rather than stored; the rest of the entry is still used.
    const [row] = await db.select().from(photos).where(eq(photos.fileHash, oddSize));
    expect(row.perceptualHash).toBe("0123456789abcdef");
    expect(row.widthPx).toBeNull();
    expect(row.heightPx).toBe(480);
  });
});
