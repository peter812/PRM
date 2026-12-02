import { afterAll, afterEach } from "vitest";
import net from "node:net";
import { resetCentrifugeConfigForTests } from "../../server/centrifuge/config";
import { resetHandshakeCacheForTests } from "../../server/centrifuge/handshake";
import { startFakeCentrifuge, type FakeCentrifuge } from "../fake-centrifuge";

/** Starts a fake Centrifuge and points PRM's config at it, as the instance under test. */
export async function startFakeAndConfigure(): Promise<FakeCentrifuge> {
  const fake = await startFakeCentrifuge();
  configureFor(fake);
  return fake;
}

export function configureFor(fake: FakeCentrifuge): void {
  delete process.env.CENTRIFUGE_CONNECTION;
  process.env.CENTRIFUGE_ENABLED = "true";
  process.env.CENTRIFUGE_URL = fake.url;
  process.env.CENTRIFUGE_INSTANCE_UUID = fake.instance.uuid;
  process.env.CENTRIFUGE_PRIVATE_KEY = fake.instance.privateKey;
  resetCentrifugeConfigForTests();
  resetHandshakeCacheForTests();
}

/** Binds an ephemeral port on 127.0.0.1:0, closes it immediately, and returns its http:// URL. */
export async function getClosedPortUrl(): Promise<string> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address();
  if (!addr || typeof addr === "string") {
    srv.close();
    throw new Error("Failed to bind ephemeral port");
  }
  const port = addr.port;
  await new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
  return `http://127.0.0.1:${port}`;
}

/**
 * Snapshots process.env at describe-time and restores it (in place) after each
 * test and after the suite, then drops the cached Centrifuge config so the next
 * test re-reads the restored env. Call at the top of a `describe` block.
 */
export function isolateEnv(): void {
  const saved = { ...process.env };
  const restore = () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    resetCentrifugeConfigForTests();
    resetHandshakeCacheForTests();
  };
  afterEach(restore);
  afterAll(restore);
}
