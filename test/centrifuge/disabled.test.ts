import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCentrifuge } from "../../server/centrifuge";
import { resetCentrifugeConfigForTests } from "../../server/centrifuge/config";
import type { FakeCentrifuge } from "../fake-centrifuge";
import { configureFor, isolateEnv, startFakeAndConfigure } from "../helpers/fake";

describe("CENTRIFUGE_ENABLED=false", () => {
  isolateEnv();
  let fake: FakeCentrifuge;

  beforeAll(async () => {
    fake = await startFakeAndConfigure();
  });

  afterAll(async () => {
    configureFor(fake);
    await fake.close();
  });

  it("startCentrifuge() makes no network request", async () => {
    process.env.CENTRIFUGE_ENABLED = "false";
    resetCentrifugeConfigForTests();
    await startCentrifuge();
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.requests).toHaveLength(0);
  });
});
