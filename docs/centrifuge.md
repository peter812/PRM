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

Leave `CENTRIFUGE_ENABLED=false` (or unset) and nothing saved on Settings -> Centrifuge. PRM starts and behaves identically to before, except `social_account_types` are fixed and read-only from `@centrifuge/protocol`.

## Connecting to a Centrifuge server

Two ways, and `.env` wins:

1. **Settings -> Centrifuge** (`/settings/centrifuge`). Paste the connection string from the Centrifuge admin's instance page (or the URL, instance UUID and private key), test it, switch sync on and save. The workers restart at once; no PRM restart is needed. The page shows the public key derived from the saved private key so it can be checked against the admin.
2. **`.env`**: `CENTRIFUGE_ENABLED=true` plus `CENTRIFUGE_CONNECTION` (or the three separate keys). The settings page then shows the endpoint read-only.

Notes:

- The saved endpoint lives in `centrifuge_sync_state` under `config_*` keys. The private key is stored as plain text, as it is in `.env`, and is never sent back to the browser.
- Moving to a different server or instance after PRM has pulled asks for confirmation, then resets the feed cursor, the alert cursor and the handshake facts. Synced records, their Centrifuge ids and the outbox are kept.
- **Remove endpoint** stops sync and forgets the URL, instance and key. Cursors are kept, so adding the same endpoint back carries on where it stopped.
- API: `GET/PUT/DELETE /api/centrifuge/config`, `POST /api/centrifuge/config/test` (signed handshake with the typed or saved endpoint; stores nothing).
