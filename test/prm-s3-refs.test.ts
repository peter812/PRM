import crypto from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getPrmS3Config,
  getRecentUploadedRef,
  keyFromLocation,
  mintContentRef,
  prmS3RefsInfo,
  putPrmS3Object,
  RefError,
  redeemContentRef,
  refsEnabledFor,
  setPrmS3Config,
  uploadImageToPrmS3,
  uploadMedia,
  uploadMediaWithRef,
  uploadPostImage,
  uploadProfileImage,
  uploadProfileImageWithRef,
  uploadStoryImage,
} from "../server/prm-s3";

type RecordedRequest = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

type FakeHandler = (
  req: RecordedRequest,
  res: http.ServerResponse,
) => void | Promise<void>;

let server: http.Server;
let baseUrl = "";
let requests: RecordedRequest[] = [];
let handler: FakeHandler = (_req, res) => {
  res.writeHead(404).end();
};

function makeFakeRef(sha256Hex: string, expiresAtSec: number): string {
  const shaB64 = Buffer.from(sha256Hex, "hex").toString("base64url");
  const expB36 = expiresAtSec.toString(36);
  const macB64 = crypto.randomBytes(16).toString("base64url");
  return `cr1.${shaB64}.${expB36}.${macB64}`;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method || "GET",
        url: req.url || "/",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(recorded);
      Promise.resolve(handler(recorded, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500).end(String(err));
        }
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind fake PRM-S3 server");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(async () => {
  requests = [];
  handler = (_req, res) => {
    res.writeHead(404).end();
  };
  await setPrmS3Config({
    endpoint: baseUrl,
    publicEndpoint: "https://cdn.example.com",
    bucket: "prm-main",
    bucketMap: { "profiles/": "prm-profiles" },
    bucketPrefix: "",
    region: "us-east-1",
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key",
    deliveryMode: "direct",
  });
  await getPrmS3Config();
});

describe("keyFromLocation", () => {
  it("extracts keys from relative /api/prm-s3/ URLs", () => {
    expect(keyFromLocation("/api/prm-s3/images/abc.jpg")).toBe("images/abc.jpg");
    expect(keyFromLocation("/api/prm-s3/profiles/p1.webp?s=400")).toBe("profiles/p1.webp");
    expect(keyFromLocation("/api/prm-s3/posts/post_1.jpg#frag")).toBe("posts/post_1.jpg");
    expect(keyFromLocation("/api/prm-s3/stories/st.mp4")).toBe("stories/st.mp4");
    expect(keyFromLocation("/api/prm-s3/media/m1.png")).toBe("media/m1.png");
    expect(keyFromLocation("/api/prm-s3/faces/f1.jpg")).toBe("faces/f1.jpg");
    expect(keyFromLocation("/api/prm-s3/references/r1.jpg")).toBe("references/r1.jpg");
  });

  it("extracts keys from presigned public URLs and internal URLs", () => {
    expect(
      keyFromLocation(
        "https://cdn.example.com/prm-main/posts/slide_1.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef",
      ),
    ).toBe("posts/slide_1.jpg");

    expect(keyFromLocation("http://localhost:9000/prm-profiles/profiles/u1.jpg")).toBe("profiles/u1.jpg");
    expect(keyFromLocation("http://127.0.0.1:9000/prm-main/faces/face_9.jpg")).toBe("faces/face_9.jpg");
    expect(keyFromLocation(`${baseUrl}/prm-main/images/test.jpg`)).toBe("images/test.jpg");
    expect(keyFromLocation(`${baseUrl}/prm-main/images/test.jpg?s=400`)).toBe("images/test.jpg");
  });

  it("extracts keys from virtual-host and URL-encoded URLs", () => {
    expect(
      keyFromLocation("https://prm-main.cdn.example.com/posts/slide_3.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&s=1080"),
    ).toBe("posts/slide_3.jpg");
    expect(keyFromLocation("https://cdn.example.com/prm-main/images/a%2Db%20c.jpg")).toBe("images/a-b c.jpg");
    expect(keyFromLocation("/api/prm-s3/images/a%2Db.jpg")).toBe("images/a-b.jpg");
  });

  it("rejects foreign hosts, other buckets on our host, and traversal", () => {
    // Foreign hosts, even when presigned or when our host appears in the URL.
    expect(
      keyFromLocation(
        "https://unknown-cdn.example.org/prm-main/posts/slide_2.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc",
      ),
    ).toBeNull();
    expect(keyFromLocation("https://evil.example.org/x?u=//cdn.example.com/prm-main/images/x.jpg")).toBeNull();
    expect(keyFromLocation("https://cdn.example.com.evil.example.org/prm-main/images/x.jpg")).toBeNull();
    expect(keyFromLocation("https://cdn.example.com@evil.example.org/prm-main/images/x.jpg")).toBeNull();
    expect(keyFromLocation("ftp://cdn.example.com/prm-main/images/x.jpg")).toBeNull();
    // Our host, but a bucket this config doesn't map the key to (another app's bucket).
    expect(keyFromLocation("https://cdn.example.com/centrifuge/images/x.jpg")).toBeNull();
    expect(keyFromLocation("https://cdn.example.com/prm-main/profiles/x.jpg")).toBeNull();
    expect(keyFromLocation("https://centrifuge.cdn.example.com/images/x.jpg")).toBeNull();
    expect(keyFromLocation("https://cdn.example.com/images/x.jpg")).toBeNull();
    // Traversal and encoded separators.
    expect(keyFromLocation("/api/prm-s3/images/..")).toBeNull();
    expect(keyFromLocation("/api/prm-s3/images/%2e%2e")).toBeNull();
    expect(keyFromLocation("/api/prm-s3/images/..%2Fsecret.jpg")).toBeNull();
    expect(keyFromLocation("/api/prm-s3/images/a%2Fb.jpg")).toBeNull();
    expect(keyFromLocation("/api/prm-s3/images/a%5Cb.jpg")).toBeNull();
    expect(keyFromLocation("/api/prm-s3/images/%E0%A4%A.jpg")).toBeNull();
    expect(keyFromLocation("https://cdn.example.com/prm-main/images/..%2F..%2Fx.jpg")).toBeNull();
    expect(keyFromLocation("images/../x.jpg")).toBeNull();
    expect(keyFromLocation("images/..")).toBeNull();
  });

  it("extracts bare storage keys", () => {
    expect(keyFromLocation("images/bare.jpg")).toBe("images/bare.jpg");
    expect(keyFromLocation("profiles/bare.webp?v=1")).toBe("profiles/bare.webp");
  });

  it("returns null for external or non-PRM-S3 URLs", () => {
    expect(keyFromLocation("")).toBeNull();
    expect(keyFromLocation("/uploads/local.jpg")).toBeNull();
    expect(keyFromLocation("/api/prm-s3/unknown/x.jpg")).toBeNull();
    expect(keyFromLocation("https://instagram.com/p/C12345/")).toBeNull();
    expect(keyFromLocation("https://instagram.com/images/photo.jpg")).toBeNull();
    expect(keyFromLocation("https://scontent-iad3-1.cdninstagram.com/v/t51.2885-15/12345.jpg")).toBeNull();
  });
});

describe("prmS3RefsInfo & refsEnabledFor", () => {
  it("fetches /_ref/info with SigV4 auth and caches for 5 minutes", async () => {
    let hits = 0;
    handler = (req, res) => {
      if (req.method === "GET" && req.url === "/_ref/info") {
        hits++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            version: 1,
            maxExpirySeconds: 3600,
            buckets: {
              "prm-main": { dedupGroup: "prm" },
              "prm-profiles": { dedupGroup: "prm" },
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    };

    const info1 = await prmS3RefsInfo();
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.authorization).toContain("AWS4-HMAC-SHA256");
    expect(requests[0].headers["x-amz-date"]).toBeTruthy();
    expect(info1).toEqual({
      version: 1,
      maxExpirySeconds: 3600,
      buckets: {
        "prm-main": { dedupGroup: "prm" },
        "prm-profiles": { dedupGroup: "prm" },
      },
    });
    expect(hits).toBe(1);

    const info2 = await prmS3RefsInfo();
    expect(info2).toEqual(info1);
    expect(hits).toBe(1);

    expect(refsEnabledFor(info1, "prm-main")).toBe(true);
    expect(refsEnabledFor(info1, "other-bucket")).toBe(false);
    expect(refsEnabledFor(null, "prm-main")).toBe(false);

    await prmS3RefsInfo(true);
    expect(hits).toBe(2);

    await setPrmS3Config({ endpoint: baseUrl });
    await prmS3RefsInfo();
    expect(hits).toBe(3);
  });

  it("shares one probe between concurrent callers on a cold cache", async () => {
    let hits = 0;
    handler = (_req, res) => {
      hits++;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: 1, maxExpirySeconds: 3600, buckets: {} }));
      }, 20);
    };
    const results = await Promise.all([prmS3RefsInfo(), prmS3RefsInfo(), prmS3RefsInfo()]);
    expect(hits).toBe(1);
    expect(results[0]).toEqual(results[2]);
  });

  it("does not let a probe from before a config change fill the new config's cache", async () => {
    let hits = 0;
    handler = (_req, res) => {
      hits++;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: 1, maxExpirySeconds: 3600, buckets: { "prm-main": { dedupGroup: "prm" } } }));
      }, 20);
    };
    const stale = prmS3RefsInfo();
    await setPrmS3Config({ bucket: "prm-main" });
    await stale;
    await prmS3RefsInfo();
    expect(hits).toBe(2);
  });

  it("returns null on 404, 500, network error, or unconfigured PRM-S3 without throwing", async () => {
    handler = (_req, res) => {
      res.writeHead(404).end("<Error><Code>NotFound</Code></Error>");
    };
    expect(await prmS3RefsInfo(true)).toBeNull();

    handler = (_req, res) => {
      res.writeHead(500).end("Internal error");
    };
    expect(await prmS3RefsInfo(true)).toBeNull();

    await setPrmS3Config({ endpoint: "http://127.0.0.1:1" });
    expect(await prmS3RefsInfo(true)).toBeNull();

    await setPrmS3Config({ endpoint: baseUrl, accessKeyId: "", secretAccessKey: "" });
    expect(await prmS3RefsInfo(true)).toBeNull();
  });
});

describe("mintContentRef", () => {
  it("mints a ref using the bucket for the key and parses expiresAt as Date", async () => {
    const sha = crypto.createHash("sha256").update("hello").digest("hex");
    const fakeRef = makeFakeRef(sha, Math.floor(Date.now() / 1000) + 300);

    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ref: fakeRef,
          sha256: sha,
          size: 5,
          contentType: "image/jpeg",
          expiresAt: "2026-11-24T10:15:00.000Z",
        }),
      );
    };

    const minted = await mintContentRef("profiles/u1.jpg", { aud: "centrifuge", expiresSec: 600 });
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe("/prm-profiles/profiles/u1.jpg?aud=centrifuge&expires=600&ref=");
    expect(requests[0].headers.authorization).toContain("AWS4-HMAC-SHA256");
    expect(minted).not.toBeNull();
    expect(minted!.ref).toBe(fakeRef);
    expect(minted!.sha256).toBe(sha);
    expect(minted!.size).toBe(5);
    expect(minted!.contentType).toBe("image/jpeg");
    expect(minted!.expiresAt).toBeInstanceOf(Date);
    expect(minted!.expiresAt.toISOString()).toBe("2026-11-24T10:15:00.000Z");
  });

  it("returns null on ContentRefNotSupported or 404, and throws RefError on other errors", async () => {
    handler = (_req, res) => {
      res.writeHead(400, { "content-type": "application/xml" });
      res.end("<Error><Code>ContentRefNotSupported</Code><Message>no dedup_group</Message></Error>");
    };
    expect(await mintContentRef("images/a.jpg")).toBeNull();

    handler = (_req, res) => {
      res.writeHead(404, { "content-type": "application/xml" });
      res.end("<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>");
    };
    expect(await mintContentRef("images/missing.jpg")).toBeNull();

    handler = (_req, res) => {
      res.writeHead(403, { "content-type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>Forbidden</Message></Error>");
    };
    await expect(mintContentRef("images/denied.jpg")).rejects.toMatchObject({
      name: "RefError",
      code: "AccessDenied",
      status: 403,
      message: "Forbidden",
    });
  });

  it("returns null when PRM-S3 predates refs (405 / NotImplemented)", async () => {
    handler = (_req, res) => {
      res.writeHead(405, { "content-type": "application/xml" });
      res.end("<Error><Code>MethodNotAllowed</Code><Message>no</Message></Error>");
    };
    expect(await mintContentRef("images/a.jpg")).toBeNull();

    handler = (_req, res) => {
      res.writeHead(501, { "content-type": "application/xml" });
      res.end("<Error><Code>NotImplemented</Code><Message>no</Message></Error>");
    };
    expect(await mintContentRef("images/a.jpg")).toBeNull();
  });

  it("throws RefError on a malformed 200 body, a bad key, or a network failure", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("<html>not json</html>");
    };
    await expect(mintContentRef("images/a.jpg")).rejects.toMatchObject({ name: "RefError", code: "InvalidResponse" });

    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ref: "cr1.x.y.z", sha256: "nothex", size: 1, contentType: "image/jpeg", expiresAt: "2026-11-24T10:15:00Z" }),
      );
    };
    await expect(mintContentRef("images/a.jpg")).rejects.toMatchObject({ code: "InvalidResponse" });

    requests = [];
    await expect(mintContentRef("images/../secret.jpg")).rejects.toMatchObject({ code: "InvalidKey" });
    await expect(mintContentRef("other/x.jpg")).rejects.toMatchObject({ code: "InvalidKey" });
    expect(requests).toHaveLength(0);

    await setPrmS3Config({ endpoint: "http://127.0.0.1:1" });
    await expect(mintContentRef("images/a.jpg")).rejects.toMatchObject({ name: "RefError", code: "RequestFailed" });
  });
});

describe("redeemContentRef", () => {
  it("sends PUT with empty body, x-prm-content-ref and x-amz-checksum-sha256 in SignedHeaders", async () => {
    const shaHex = crypto.createHash("sha256").update("payload").digest("hex");
    const expectedB64 = Buffer.from(shaHex, "hex").toString("base64");
    const fakeRef = makeFakeRef(shaHex, Math.floor(Date.now() / 1000) + 300);

    handler = (_req, res) => {
      res.writeHead(200, { ETag: '"abc"' });
      res.end();
    };

    const url = await redeemContentRef({
      ref: fakeRef,
      key: "profiles/centrifuge_abc.jpg",
      sha256: shaHex,
      contentType: "image/jpeg",
    });
    expect(url).toBe("/api/prm-s3/profiles/centrifuge_abc.jpg");
    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req.method).toBe("PUT");
    expect(req.url).toBe("/prm-profiles/profiles/centrifuge_abc.jpg");
    expect(req.body.length).toBe(0);
    expect(req.headers["x-prm-content-ref"]).toBe(fakeRef);
    expect(req.headers["x-amz-checksum-sha256"]).toBe(expectedB64);
    expect(req.headers["content-type"]).toBe("image/jpeg");

    const auth = req.headers.authorization || "";
    const signedHeadersMatch = auth.match(/SignedHeaders=([^,]+)/);
    expect(signedHeadersMatch).not.toBeNull();
    const signedHeaders = signedHeadersMatch![1].split(";");
    expect(signedHeaders).toContain("x-prm-content-ref");
    expect(signedHeaders).toContain("x-amz-checksum-sha256");
    expect(signedHeaders).toContain("host");
    expect(signedHeaders).toContain("x-amz-content-sha256");
    expect(signedHeaders).toContain("x-amz-date");
  });

  it("throws RefError parsed from S3 XML on non-2xx responses", async () => {
    handler = (_req, res) => {
      res.writeHead(403, { "content-type": "application/xml" });
      res.end("<Error><Code>InvalidContentRef</Code><Message>Ref expired</Message></Error>");
    };

    try {
      await redeemContentRef({ ref: "cr1.bad.ref.mac", key: "images/x.jpg" });
      expect.fail("Expected RefError");
    } catch (err) {
      expect(err).toBeInstanceOf(RefError);
      expect((err as RefError).code).toBe("InvalidContentRef");
      expect((err as RefError).status).toBe(403);
      expect((err as RefError).message).toBe("Ref expired");
    }
  });

  it("rejects a bad key, ref or sha256 without sending anything", async () => {
    const goodRef = makeFakeRef("00".repeat(32), Math.floor(Date.now() / 1000) + 300);
    await expect(redeemContentRef({ ref: goodRef, key: "images/../x.jpg" })).rejects.toMatchObject({ code: "InvalidKey" });
    await expect(redeemContentRef({ ref: goodRef, key: "elsewhere/x.jpg" })).rejects.toMatchObject({ code: "InvalidKey" });
    await expect(redeemContentRef({ ref: "cr1.a\r\nx-evil: 1", key: "images/x.jpg" })).rejects.toMatchObject({
      code: "InvalidContentRef",
    });
    await expect(redeemContentRef({ ref: goodRef, key: "images/x.jpg", sha256: "abc" })).rejects.toMatchObject({
      code: "InvalidDigest",
    });
    expect(requests).toHaveLength(0);
  });

  it("allows only served media types and normalizes them", async () => {
    const goodRef = makeFakeRef("00".repeat(32), Math.floor(Date.now() / 1000) + 300);
    for (const contentType of ["text/html", "image/svg+xml", "application/javascript", "image/jpeg; x=1"]) {
      await expect(redeemContentRef({ ref: goodRef, key: "images/x.jpg", contentType })).rejects.toMatchObject({
        name: "RefError",
        code: "InvalidArgument",
      });
    }
    expect(requests).toHaveLength(0);

    handler = (_req, res) => {
      res.writeHead(200).end();
    };
    await redeemContentRef({ ref: goodRef, key: "images/x.webp", contentType: " Image/WebP " });
    expect(requests).toHaveLength(1);
    expect(requests[0].headers["content-type"]).toBe("image/webp");
  });

  it("throws before sending when PRM-S3 is not configured", async () => {
    await setPrmS3Config({ accessKeyId: "", secretAccessKey: "" });
    const goodRef = makeFakeRef("00".repeat(32), Math.floor(Date.now() / 1000) + 300);
    await expect(redeemContentRef({ ref: goodRef, key: "images/x.jpg" })).rejects.toMatchObject({ code: "NotConfigured" });
    expect(requests).toHaveLength(0);
  });

  it("drops a cached upload ref for the key it overwrites", async () => {
    const imgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("bytes-a")]);
    const shaHex = crypto.createHash("sha256").update(imgBuf).digest("hex");
    const uploadRef = makeFakeRef(shaHex, Math.floor(Date.now() / 1000) + 900);
    handler = (req, res) => {
      if (req.method === "PUT" && req.headers["x-prm-mint-ref"]) res.setHeader("x-prm-content-ref", uploadRef);
      res.writeHead(200, { ETag: '"1"' });
      res.end();
    };
    const stored = await uploadProfileImageWithRef(imgBuf, "a.jpg", "image/jpeg");
    expect(getRecentUploadedRef(stored.key)?.ref).toBe(uploadRef);

    await redeemContentRef({ ref: makeFakeRef("11".repeat(32), Math.floor(Date.now() / 1000) + 300), key: stored.key });
    expect(getRecentUploadedRef(stored.key)).toBeUndefined();
  });

  it("drops a cached upload ref when putPrmS3Object overwrites the key", async () => {
    const imgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("bytes-b")]);
    const shaHex = crypto.createHash("sha256").update(imgBuf).digest("hex");
    const uploadRef = makeFakeRef(shaHex, Math.floor(Date.now() / 1000) + 900);
    handler = (req, res) => {
      if (req.method === "PUT" && req.headers["x-prm-mint-ref"]) res.setHeader("x-prm-content-ref", uploadRef);
      res.writeHead(200, { ETag: '"2"' });
      res.end();
    };
    const stored = await uploadProfileImageWithRef(imgBuf, "b.jpg", "image/jpeg");
    expect(getRecentUploadedRef(stored.url)?.ref).toBe(uploadRef);

    await putPrmS3Object(stored.url, Buffer.from("new bytes"), "image/jpeg");
    expect(getRecentUploadedRef(stored.url)).toBeUndefined();
  });
});

describe("mint on upload", () => {
  it("sends x-prm-mint-ref: * on uploads, caches returned ref, and preserves existing return shapes", async () => {
    const imgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake-image-bytes")]);
    const shaHex = crypto.createHash("sha256").update(imgBuf).digest("hex");
    const fakeRef = makeFakeRef(shaHex, Math.floor(Date.now() / 1000) + 900);
    const expiresIso = "2026-11-24T12:00:00.000Z";

    handler = (req, res) => {
      if (req.method === "HEAD" || req.method === "PUT") {
        if (req.method === "PUT") {
          res.setHeader("x-prm-content-ref", fakeRef);
          res.setHeader("x-prm-content-ref-expires", expiresIso);
        }
        res.writeHead(200, { ETag: '"123"' });
        res.end();
        return;
      }
      res.writeHead(404).end();
    };

    const profRes = await uploadProfileImageWithRef(imgBuf, "avatar.jpg", "image/jpeg");
    const putReqs1 = requests.filter((r) => r.method === "PUT");
    expect(putReqs1.length).toBeGreaterThanOrEqual(1);
    expect(putReqs1.every((r) => r.headers["x-prm-mint-ref"] === "*")).toBe(true);
    expect(profRes.url).toMatch(/^\/api\/prm-s3\/profiles\//);
    expect(profRes.key).toMatch(/^profiles\//);
    expect(profRes.ref).toEqual({
      ref: fakeRef,
      sha256: shaHex,
      expiresAt: new Date(expiresIso),
      size: imgBuf.length,
      contentType: "image/jpeg",
    });
    expect(getRecentUploadedRef(profRes.url)).toEqual(profRes.ref);
    expect(getRecentUploadedRef(profRes.key)).toEqual(profRes.ref);

    const mp4Buf = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
      Buffer.from("fake-mp4-bytes"),
    ]);
    const mediaRes = await uploadMediaWithRef(mp4Buf, "clip.mp4", "video/mp4");
    expect(mediaRes.url).toMatch(/^\/api\/prm-s3\/media\//);
    expect(mediaRes.ref?.ref).toBe(fakeRef);
    // The ref is for other bytes than were sent (as after a conversion): size unknown.
    expect(mediaRes.ref?.size).toBeUndefined();
    expect(mediaRes.ref?.contentType).toBeUndefined();

    const url1 = await uploadProfileImage(imgBuf, "a.jpg", "image/jpeg");
    const url2 = await uploadMedia(mp4Buf, "b.mp4", "video/mp4");
    const url3 = await uploadImageToPrmS3(imgBuf, "c.jpg", "image/jpeg");
    const url4 = await uploadStoryImage(imgBuf, "d.jpg", "image/jpeg");
    const url5 = await uploadPostImage(imgBuf, "e.jpg", "image/jpeg");

    const allPutReqs = requests.filter((r) => r.method === "PUT");
    expect(allPutReqs.length).toBeGreaterThanOrEqual(7);
    expect(allPutReqs.every((r) => r.headers["x-prm-mint-ref"] === "*")).toBe(true);
    expect(url1).toMatch(/^\/api\/prm-s3\/profiles\//);
    expect(url2).toMatch(/^\/api\/prm-s3\/media\//);
    expect(url3).toMatch(/^\/api\/prm-s3\/images\//);
    expect(url4).toMatch(/^\/api\/prm-s3\/stories\//);
    expect(url5).toMatch(/^\/api\/prm-s3\/posts\//);
    expect(getRecentUploadedRef(url5)?.ref).toBe(fakeRef);
  });

  it("parses a 78-char ref (7-digit base36 expiry, VECTORS.md vector 5) without an expires header", async () => {
    const vector5 = "cr1.uU0nuZNNPgilLlLX2n2r-sSE7-N6U4DukIj3rOLvzek.1vuhmo0.50jXz0h3lqoV4HtIPqZ5cg";
    expect(vector5).toHaveLength(78);
    const imgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("v5")]);
    handler = (req, res) => {
      if (req.method === "PUT") res.setHeader("x-prm-content-ref", vector5);
      res.writeHead(200, { ETag: '"5"' });
      res.end();
    };
    const res = await uploadProfileImageWithRef(imgBuf, "v5.jpg", "image/jpeg");
    expect(res.ref).toEqual({
      ref: vector5,
      sha256: "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      expiresAt: new Date(4102444800 * 1000),
    });
  });

  it("succeeds with no ref when x-prm-content-ref-error is returned", async () => {
    const imgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("small-image-no-dedup")]);
    handler = (req, res) => {
      if (req.method === "PUT") {
        res.setHeader("x-prm-content-ref-error", "ContentRefNotSupported");
      }
      res.writeHead(200, { ETag: '"456"' });
      res.end();
    };

    const res = await uploadProfileImageWithRef(imgBuf, "avatar.jpg", "image/jpeg");
    const putReqs = requests.filter((r) => r.method === "PUT");
    expect(putReqs).toHaveLength(1);
    expect(putReqs[0].headers["x-prm-mint-ref"]).toBe("*");
    expect(res.url).toMatch(/^\/api\/prm-s3\/profiles\//);
    expect(res.ref).toBeUndefined();
    expect(getRecentUploadedRef(res.key)).toBeUndefined();
  });
});
