# Centrifuge integration & tests

## Test database setup

PRM tests run against a dedicated PostgreSQL database whose name **must** end in `_test`.
`test/setup.ts` refuses to run unless `TEST_DATABASE_URL` is set and its database name ends in `_test`, so tests can never touch your development or production database.

Create the test database once:

```bash
createdb prm_test
```

## Running the test suite

```powershell
$env:TEST_DATABASE_URL="postgresql://user:pass@localhost:5432/prm_test"
npm test
```

If your Postgres server does not use TLS (e.g. a local/LAN dev instance), append `?sslmode=disable` to `TEST_DATABASE_URL` or set `DATABASE_SSL=false`.

Vitest runs `drizzle-kit push --force` against `TEST_DATABASE_URL` once at the start of each test run (`test/global-setup.ts`), and each test file calls `resetDb()` to truncate all tables and re-seed the protocol account types.

## Running without Centrifuge

Leave `CENTRIFUGE_ENABLED=false` (or unset). PRM starts and behaves identically to before, except `social_account_types` are fixed and read-only from `@centrifuge/protocol`.
