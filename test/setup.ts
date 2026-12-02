import { generateKeypair } from "@centrifuge/protocol/node";

function assertTestDatabaseUrl(urlStr: string | undefined): string {
  if (!urlStr) {
    throw new Error(
      "TEST_DATABASE_URL is required to run tests. Refusing to touch the real database.",
    );
  }
  let dbName = "";
  try {
    const parsed = new URL(urlStr);
    dbName = parsed.pathname.replace(/^\/+/, "");
  } catch {
    throw new Error(`Invalid TEST_DATABASE_URL: ${urlStr}`);
  }
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `Refusing to run tests against database '${dbName}': database name must end in '_test'.`,
    );
  }
  return urlStr;
}

const testDbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
process.env.DATABASE_URL = testDbUrl;

if (!process.env.CENTRIFUGE_ENABLED) {
  process.env.CENTRIFUGE_ENABLED = "true";
}

// Tests point Centrifuge at loopback fakes; opt in explicitly so the SSRF guard
// does not depend on VITEST/NODE_ENV detection (also inherited by spawned CLIs).
if (!process.env.CENTRIFUGE_ALLOW_PRIVATE_URL) {
  process.env.CENTRIFUGE_ALLOW_PRIVATE_URL = "true";
}

if (!process.env.CENTRIFUGE_URL) {
  process.env.CENTRIFUGE_URL = "http://127.0.0.1:0";
}

if (!process.env.CENTRIFUGE_INSTANCE_UUID) {
  process.env.CENTRIFUGE_INSTANCE_UUID = "00000000-0000-4000-8000-000000000001";
}

if (!process.env.CENTRIFUGE_PRIVATE_KEY) {
  const kp = generateKeypair();
  process.env.CENTRIFUGE_PRIVATE_KEY = kp.privateKey;
}
