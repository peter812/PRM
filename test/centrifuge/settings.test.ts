import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatConnectionString } from "@centrifuge/protocol";
import { generateKeypair } from "@centrifuge/protocol/node";
import {
  centrifugeConfigSource,
  centrifugeEnabled,
  getCentrifugeConfig,
  resetCentrifugeConfigForTests,
} from "../../server/centrifuge/config";
import {
  EndpointInputError,
  clearEndpoint,
  describeEndpoint,
  isEndpointChange,
  loadCentrifugeSettings,
  mergeEndpoint,
  publicKeyFor,
  recordSyncedEndpoint,
  saveEndpoint,
  validateEndpoint,
} from "../../server/centrifuge/settings";
import { STATE_KEYS, getState, setState } from "../../server/centrifuge/state";
import { resetDb } from "../helpers/db";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

describe("Centrifuge endpoint saved on the settings page", () => {
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "false";
    resetCentrifugeConfigForTests();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    resetCentrifugeConfigForTests();
  });

  it("nothing saved: off, and the page can edit it", async () => {
    await loadCentrifugeSettings();
    expect(centrifugeConfigSource()).toBe("settings");
    expect(centrifugeEnabled()).toBe(false);
    expect(getCentrifugeConfig().enabled).toBe(false);
    const view = describeEndpoint();
    expect(view).toMatchObject({ source: "settings", editable: true, enabled: false, hasPrivateKey: false });
  });

  it("a saved, switched-on endpoint turns Centrifuge on; the key is never in the view", async () => {
    const kp = generateKeypair();
    const next = mergeEndpoint({
      enabled: true,
      connectionString: formatConnectionString({ instanceUuid: UUID_A, privateKey: kp.privateKey, dataUrl: "https://cf.example.com" }),
      pushIntervalMs: 7_000,
    });
    validateEndpoint(next);
    await saveEndpoint(next, { resetSyncState: false });

    resetCentrifugeConfigForTests();
    await loadCentrifugeSettings();
    expect(centrifugeEnabled()).toBe(true);
    const cfg = getCentrifugeConfig();
    expect(cfg).toMatchObject({ url: "https://cf.example.com", instanceUuid: UUID_A, pushIntervalMs: 7_000, pullIntervalMs: 60_000 });

    const view = describeEndpoint();
    expect(view.hasPrivateKey).toBe(true);
    expect(view.publicKey).toBe(kp.publicKey);
    expect(JSON.stringify(view)).not.toContain(kp.privateKey);
  });

  it("a blank key keeps the saved one", async () => {
    const kp = generateKeypair();
    await saveEndpoint(
      { enabled: false, url: "https://cf.example.com", instanceUuid: UUID_A, privateKey: kp.privateKey, pullIntervalMs: null, pushIntervalMs: null },
      { resetSyncState: false },
    );
    expect(mergeEndpoint({ privateKey: "", url: "https://cf.example.com/" }).privateKey).toBe(kp.privateKey);
    expect(mergeEndpoint({ url: "https://cf.example.com/" }).url).toBe("https://cf.example.com");
  });

  it("bad input is rejected with a field name", () => {
    expect(() => mergeEndpoint({ connectionString: "nope" })).toThrow(EndpointInputError);
    expect(() =>
      validateEndpoint({ enabled: true, url: "not a url", instanceUuid: UUID_A, privateKey: "ed25519:AAAA", pullIntervalMs: null, pushIntervalMs: null }),
    ).toThrow(/url/);
    expect(() =>
      validateEndpoint({ enabled: true, url: "https://cf.example.com", instanceUuid: UUID_A, privateKey: "ed25519:AAAA", pullIntervalMs: null, pushIntervalMs: null }),
    ).toThrow(/valid ed25519/);
    expect(publicKeyFor("garbage")).toBeNull();
  });

  it("moving to another server after a pull needs confirming; the reset clears the cursors", async () => {
    const kp = generateKeypair();
    const a = { enabled: true, url: "https://a.example.com", instanceUuid: UUID_A, privateKey: kp.privateKey, pullIntervalMs: null, pushIntervalMs: null };
    await saveEndpoint(a, { resetSyncState: false });
    await recordSyncedEndpoint(a);
    expect(await isEndpointChange({ ...a, instanceUuid: UUID_B })).toBe(false); // nothing pulled yet

    await setState(STATE_KEYS.lastPulledSeq, "42");
    await setState(STATE_KEYS.nickname, "old");
    expect(await isEndpointChange(a)).toBe(false);
    const b = { ...a, url: "https://b.example.com" };
    expect(await isEndpointChange(b)).toBe(true);

    await saveEndpoint(b, { resetSyncState: true });
    expect(await getState(STATE_KEYS.lastPulledSeq)).toBeNull();
    expect(await getState(STATE_KEYS.nickname)).toBeNull();
    expect(await isEndpointChange(b)).toBe(false);
  });

  it("remove forgets the endpoint but keeps the cursors for the same server", async () => {
    const kp = generateKeypair();
    const a = { enabled: true, url: "https://a.example.com", instanceUuid: UUID_A, privateKey: kp.privateKey, pullIntervalMs: null, pushIntervalMs: null };
    await saveEndpoint(a, { resetSyncState: false });
    await recordSyncedEndpoint(a);
    await setState(STATE_KEYS.lastPulledSeq, "42");

    await clearEndpoint();
    expect(centrifugeEnabled()).toBe(false);
    expect(describeEndpoint().hasPrivateKey).toBe(false);
    expect(await getState(STATE_KEYS.lastPulledSeq)).toBe("42");
    expect(await isEndpointChange(a)).toBe(false);
    expect(await isEndpointChange({ ...a, instanceUuid: UUID_B })).toBe(true);
  });

  it(".env wins and makes the page read-only", async () => {
    await saveEndpoint(
      { enabled: false, url: "", instanceUuid: "", privateKey: "", pullIntervalMs: null, pushIntervalMs: null },
      { resetSyncState: false },
    );
    const kp = generateKeypair();
    process.env.CENTRIFUGE_ENABLED = "true";
    process.env.CENTRIFUGE_CONNECTION = formatConnectionString({ instanceUuid: UUID_B, privateKey: kp.privateKey, dataUrl: "https://env.example.com" });
    resetCentrifugeConfigForTests();
    expect(centrifugeConfigSource()).toBe("env");
    expect(centrifugeEnabled()).toBe(true);
    expect(describeEndpoint()).toMatchObject({ source: "env", editable: false, url: "https://env.example.com", instanceUuid: UUID_B });
  });
});
