import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatConnectionString } from "@centrifuge/protocol";
import { generateKeypair } from "@centrifuge/protocol/node";
import {
  centrifugeEnabled,
  getCentrifugeConfig,
  resetCentrifugeConfigForTests,
} from "../../server/centrifuge/config";

describe("centrifuge config", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetCentrifugeConfigForTests();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    resetCentrifugeConfigForTests();
  });

  it("disabled -> centrifugeEnabled() is false and getCentrifugeConfig() does not throw", () => {
    process.env.CENTRIFUGE_ENABLED = "false";
    delete process.env.CENTRIFUGE_CONNECTION;
    delete process.env.CENTRIFUGE_URL;
    delete process.env.CENTRIFUGE_INSTANCE_UUID;
    delete process.env.CENTRIFUGE_PRIVATE_KEY;

    expect(centrifugeEnabled()).toBe(false);
    const cfg = getCentrifugeConfig();
    expect(cfg.enabled).toBe(false);
  });

  it("enabled but incomplete -> throws a clear error", () => {
    process.env.CENTRIFUGE_ENABLED = "true";
    delete process.env.CENTRIFUGE_CONNECTION;
    delete process.env.CENTRIFUGE_URL;
    delete process.env.CENTRIFUGE_INSTANCE_UUID;
    delete process.env.CENTRIFUGE_PRIVATE_KEY;

    expect(() => getCentrifugeConfig()).toThrow(/CENTRIFUGE_CONNECTION/);
  });

  it("CENTRIFUGE_CONNECTION wins over separate keys", () => {
    const kpConn = generateKeypair();
    const kpSeparate = generateKeypair();
    const connUuid = "11111111-1111-4111-8111-111111111111";
    const sepUuid = "22222222-2222-4222-8222-222222222222";

    process.env.CENTRIFUGE_ENABLED = "true";
    process.env.CENTRIFUGE_CONNECTION = formatConnectionString({
      instanceUuid: connUuid,
      privateKey: kpConn.privateKey,
      dataUrl: "https://conn.example.com",
    });
    process.env.CENTRIFUGE_URL = "https://separate.example.com";
    process.env.CENTRIFUGE_INSTANCE_UUID = sepUuid;
    process.env.CENTRIFUGE_PRIVATE_KEY = kpSeparate.privateKey;

    const cfg = getCentrifugeConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.url).toBe("https://conn.example.com");
    expect(cfg.instanceUuid).toBe(connUuid);
    expect(cfg.privateKey).toBe(kpConn.privateKey);
  });
});
