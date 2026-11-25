import { execSync } from "node:child_process";

export default async function globalSetup(): Promise<void> {
  const testDbUrl = process.env.TEST_DATABASE_URL;
  if (!testDbUrl) {
    throw new Error(
      "TEST_DATABASE_URL is required to run tests. Refusing to touch the real database.",
    );
  }
  const dbName = new URL(testDbUrl).pathname.replace(/^\/+/, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `Refusing to push schema to '${dbName}': database name must end in '_test'.`,
    );
  }

  execSync("npx drizzle-kit push --force", {
    stdio: "inherit",
    env: {
      ...process.env,
      VITEST: "true",
      DATABASE_URL: testDbUrl,
    },
  });
}
