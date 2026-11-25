// Bootstrap step 2 pushing stored pictures by content ref (content-ref plan, track C3).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// Load media-upload before anything that imports prm-s3: prm-s3 -> storage -> post-commits -> media-upload
// is a cycle, and a media-upload first reached inside the mock's importOriginal binds the real prm-s3.
import "../../../server/centrifuge/media-upload";
import { runAccountStep } from "../../../server/centrifuge/bootstrap-steps/accounts";
import type { StepContext } from "../../../server/centrifuge/bootstrap-steps/types";
import { resetPushWorkerForTests } from "../../../server/centrifuge/push-worker";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import * as prmS3 from "../../../server/prm-s3";
import type { FakeCentrifuge } from "../../fake-centrifuge";
import { insertAccount, insertPhoto, resetDb } from "../../helpers/db";
import { configureFor, startFakeAndConfigure } from "../../helpers/fake";

// A fake of PRM-s3-Scale's ref API: every bucket has refs, mint answers for any key.
vi.mock("../../../server/prm-s3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../server/prm-s3")>();
  return {
    ...actual,
    prmS3RefsInfo: vi.fn(async () => ({ version: 1, maxExpirySeconds: 3600, buckets: {} })),
    refsEnabledFor: vi.fn(() => true),
    mintContentRef: vi.fn(),
    fetchImageBuffer: vi.fn(),
  };
});

const mint = vi.mocked(prmS3.mintContentRef);
const fetchImage = vi.mocked(prmS3.fetchImageBuffer);
const SHA = "d".repeat(64);
const REF = `cr1.${"a".repeat(43)}.zzzzzz.${"b".repeat(22)}`;

const lines: string[] = [];
const ctx: StepContext = { log: (s) => void lines.push(s), onProgress: async () => {} };

describe("bootstrap pushes stored pictures by content ref", () => {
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
    fake.media.clear();
    fake.accounts.clear();
    fake.uploadIntentRefHandler = undefined;
    fake.refsEnabled = true; // these tests mean a Centrifuge that can redeem refs
    fake.handshake.shareMode = "all";
    await setState(STATE_KEYS.shareMode, "all");
    lines.length = 0;
    mint.mockReset();
    fetchImage.mockReset();
    mint.mockResolvedValue({
      ref: REF,
      sha256: SHA,
      size: 4321,
      contentType: "image/jpeg",
      expiresAt: new Date(Date.now() + 5 * 60_000),
    });
  });

  const intents = () =>
    fake.requests
      .filter((r) => r.path.endsWith("/media/upload-intent"))
      .map((r) => r.body as { ref?: string; phash?: string; sha256: string; size: number; width: number });

  it("never reads the bytes for a picture whose photos row has dims; the intent carries ref + phash; stats count linked", async () => {
    const url = "/api/prm-s3/profiles/pic_with_dims.jpg";
    await insertAccount({ username: "with_dims", instagramUserId: "901", imageUrl: url });
    await insertPhoto({ location: url, widthPx: 1080, heightPx: 1080, perceptualHash: "0123456789abcdef" });

    await runAccountStep(ctx);

    expect(fetchImage).not.toHaveBeenCalled();
    expect(mint).toHaveBeenCalledWith("profiles/pic_with_dims.jpg", { aud: "*", expiresSec: 300 });
    expect(intents()).toHaveLength(1);
    expect(intents()[0]).toMatchObject({ ref: REF, phash: "0123456789abcdef", sha256: SHA, size: 4321, width: 1080 });
    expect(fake.media.has(SHA)).toBe(false); // linked, no PUT
    expect(lines.some((l) => l.includes("linked 1, bytes saved 4321"))).toBe(true);
    expect(lines.join("\n")).not.toContain(REF);
  });

  it("falls back to fetchImageBuffer only when the photos row has no dims", async () => {
    const url = "/api/prm-s3/profiles/pic_no_dims.jpg";
    await insertAccount({ username: "no_dims", instagramUserId: "902", imageUrl: url });
    await insertPhoto({ location: url });
    fetchImage.mockRejectedValue(new Error("read failed"));

    await runAccountStep(ctx);

    expect(fetchImage).toHaveBeenCalledWith(url);
    expect(mint).not.toHaveBeenCalled();
  });
});
