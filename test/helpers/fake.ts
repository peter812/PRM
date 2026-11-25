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
