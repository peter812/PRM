# Sub-plan 18 — PRM foundation: protocol, config, schema, account types, stubs, tests

| | |
|---|---|
| Wave | P0 (starts when Centrifuge sub-plan 2 is Done) |
| Repo | `C:\Repos\PRM` |
| Needs | 2 |
| Blocks | 19, 20, 21 (and so everything after) |
| PLAN.md | §8, §15.1, §15.2, §15.3 "Account types", §15.8 |

## Goal
Lay down everything the other PRM sub-plans build on, so they can run in parallel without touching the same files:
- vendor the protocol package;
- Centrifuge config and the `CENTRIFUGE_ENABLED` gate;
- **all** new schema for sub-plans 19–26 (nobody else edits `shared/schema.ts`);
- a signed HTTP transport and the handshake;
- read-only account types seeded from the protocol, with parking;
- the outbox insert, sync state and Centrifuge Events helpers;
- **stub files** with exact signatures for every module a later sub-plan owns, already wired into startup and routes;
- vitest, a safe test database, and a **fake Centrifuge** server for tests.

## Read first
- `split-plan.md`: R1–R7 (R7 is the important one here), **B2, B4, B5, B7, B19, B21**
- `PLAN.md` §8, §15.1, §15.2, §15.8
- `sub-plan-2.md`: everything exported by `@centrifuge/protocol` and `@centrifuge/protocol/node`, and the `api/*.ts` table
- In PRM: `server/db.ts`, `server/db-init.ts` (the account type seed around line 135), `server/index.ts` (startup), `server/routes.ts` (route order rules in the comments), `server/events.ts`, `shared/schema.ts`, `drizzle.config.ts`

## You own
- `vendor/centrifuge-protocol-<version>.tgz`
- `server/centrifuge/**` (everything listed under Files; most of it as stubs you hand over)
- `server/routes/centrifuge.ts` (stub)
- `vitest.config.ts`, `test/**`
- `docs/centrifuge.md`

## Shared files you may edit
| File | Change |
|---|---|
| `package.json` | Add the protocol dependency, `vitest@2.1.8` and `supertest@7.0.0` + `@types/supertest@6.0.2` as devDependencies, and scripts `test`, `test:watch`, `centrifuge:bootstrap` (points at a stub). Nothing else. |
| `shared/schema.ts` | Every column and table in **Schema** below. Nothing else. |
| `server/db.ts` | The test guard (see **Test database**). |
| `drizzle.config.ts` | The same guard. |
| `server/db-init.ts` | Replace the account type seed with `seedAccountTypes()` (see **Account types**). |
| `server/routes/setup-services.ts` | Delete the code that seeds account types. Nothing else. |
| `server/routes/social-media.ts` | Remove `POST`, `PATCH` and `DELETE /api/social-account-types*` (lines ~1306–1350). Keep both `GET`s. Make the XML import and export map types by slug (see **XML**). |
| `server/routes/people-groups.ts`, `server/routes/auth-setup.ts` | Remove any account type create/edit/delete code. `grep -n "socialAccountTypes\|social_account_types"` to find it. If a file has none, leave it. |
| `client/src/pages/social-account-types-list.tsx`, `client/src/pages/data-types.tsx` | Remove the create/edit/delete buttons and dialogs. The list stays, read-only, with a note "Account types come from Centrifuge's protocol and can't be edited." |
| `server/index.ts` | One call: `await startCentrifuge()` after `server.listen` callback starts the other workers (next to `startSummaryRunner()`). |
| `server/routes.ts` | Import and call `registerCentrifugeRoutes(app)` right after `registerSocialMedia(app)` (it must be after `registerAuthSetup` and before `registerMessages`). |
| `.env.example` (create if missing) | The keys in **Config**. |

## R7 in practice
Every function you write that talks to Centrifuge, or changes behaviour, starts with `if (!centrifugeEnabled()) return ...`. Schema columns and the account type change are the **only** things that apply when Centrifuge is off. Account types change for everyone because PLAN §8 says the list is fixed; that is intended.

## Files

### Protocol (`vendor/`, B2)
1. In `C:\Repos\Centrifuge` run `npm run pack:protocol`.
2. Copy `packages/protocol/pack/centrifuge-protocol-<version>.tgz` into `C:\Repos\PRM\vendor\`.
3. In PRM `package.json` dependencies: `"@centrifuge/protocol": "file:vendor/centrifuge-protocol-<version>.tgz"`. Run `npm install`.
4. Check that `import { ACCOUNT_TYPES } from "@centrifuge/protocol"` and `import { signCommit } from "@centrifuge/protocol/node"` both work under `tsx` and in the esbuild bundle (`npm run build`). esbuild runs with `--packages=external`, so the package must be in `node_modules` at runtime; check the `Dockerfile` copies `vendor/` before `npm ci`. If it doesn't, add `COPY vendor ./vendor` before the install step and say so in your report.

### `server/centrifuge/config.ts`
```ts
export interface CentrifugeConfig {
  enabled: boolean;
  url: string;              // data port base, no trailing slash, e.g. https://centrifuge.example.com
  instanceUuid: string;
  privateKey: string;       // "ed25519:<base64>"
  pullIntervalMs: number;   // default 60_000
  pushIntervalMs: number;   // default 5_000
}
/** Reads env once and caches it. CENTRIFUGE_CONNECTION wins over the three separate keys. Throws a clear Error when enabled but incomplete. */
export function getCentrifugeConfig(): CentrifugeConfig;
/** true only when CENTRIFUGE_ENABLED === "true". Never throws. */
export function centrifugeEnabled(): boolean;
/** Tests only: clears the cache. */
export function resetCentrifugeConfigForTests(): void;
```
Parse with zod. `CENTRIFUGE_CONNECTION` is parsed with `parseConnectionString` from the protocol.

### Config (`.env.example`)
```
# Centrifuge (shared account data). PRM works exactly as before when this is not "true".
CENTRIFUGE_ENABLED=false
CENTRIFUGE_CONNECTION=            # centrifuge://<uuid>:<key>@host  (or the three below)
CENTRIFUGE_URL=
CENTRIFUGE_INSTANCE_UUID=
CENTRIFUGE_PRIVATE_KEY=
CENTRIFUGE_PULL_INTERVAL_MS=60000
CENTRIFUGE_PUSH_INTERVAL_MS=5000
```

### `server/centrifuge/transport.ts`
```ts
export class CentrifugeHttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown);
}
export class CentrifugeUnreachableError extends Error {}
/** Signed request to the data port (B5). Body is JSON-stringified once and those exact bytes are signed and sent.
 *  Parses the response with `schema`. Non-2xx → CentrifugeHttpError from the error body. Network error or timeout → CentrifugeUnreachableError. */
export async function cfRequest<T>(method: "GET" | "POST" | "DELETE", path: string,
  opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; schema: z.ZodType<T>; timeoutMs?: number }): Promise<T>;
/** Opens GET /v1/events with signed headers and returns the raw Response (for sub-plan 20's SSE reader). */
export async function cfOpenEventStream(signal: AbortSignal): Promise<Response>;
```
- Path always starts with `/v1/`. Query keys are sorted and URL-encoded, and the **same** `pathWithQuery` string is signed and requested.
- Use global `fetch` (Node 20). Default timeout 30 s via `AbortSignal.timeout`.
- Headers from `signRequest(...)`, plus `Content-Type: application/json` when there is a body.

### `server/centrifuge/handshake.ts`
```ts
/** POST /v1/handshake (empty body), cached for 5 minutes. Returns null when Centrifuge is disabled. */
export async function getHandshake(force?: boolean): Promise<HandshakeResponse | null>;
```
On success also store `nickname`, `shareMode`, `pullMode`, `summariesEnabled` and `serverPublicKey` in `centrifuge_sync_state` (keys below), so other modules can read them without a network call.

### `server/centrifuge/state.ts`
```ts
export const STATE_KEYS = { lastPulledSeq: "last_pulled_seq", lastAlertId: "last_alert_id", nickname: "nickname",
  shareMode: "share_mode", pullMode: "pull_mode", summariesEnabled: "summaries_enabled", serverPublicKey: "server_public_key",
  lastPushError: "last_push_error", lastPullError: "last_pull_error", failingSince: "failing_since",
  hideBannedResults: "hide_banned_results", syncFailingEventId: "sync_failing_event_id" } as const;
export async function getState(key: string, exec?: DbExec): Promise<string | null>;
export async function setState(key: string, value: string | null, exec?: DbExec): Promise<void>;  // null deletes
export async function getNumberState(key: string, fallback: number, exec?: DbExec): Promise<number>;
```
`DbExec` is the type exported by `server/recognition.ts` (`typeof db` or a transaction). Re-export it from `server/centrifuge/db-exec.ts` so others import it from there.

### `server/centrifuge/outbox.ts`
```ts
export type OutboxKind = "observation" | "analysis" | "edit";
/** Inserts one outbox row inside the caller's transaction. `commit` has no parentHash, authorInstance or createdAt yet:
 *  sub-plan 19's push worker fills those and signs at send time. No-op (returns null) when Centrifuge is disabled. */
export async function enqueueCommit(tx: DbExec, draft: CommitDraft, kind: OutboxKind): Promise<string | null>;
export type CommitDraft = Omit<UnsignedCommit, "parentHash" | "authorInstance" | "createdAt"> & {
  /** Local PRM id of the entity. The worker maps it to the Centrifuge id at send time. */
  localEntityId: string;
  /** For edits only: the parent the user saw. */
  expectedParentHash?: string | null;
};
export async function outboxSize(): Promise<{ pending: number; failed: number }>;
```

### `server/centrifuge/fields-map.ts`
The single mapping between PRM columns and protocol fields. Sub-plans 19, 20 and 22 import it; nobody else writes their own.
```ts
export const ACCOUNT_FIELDS: ReadonlyArray<{ prm: keyof SocialAccount; cf: (typeof ACCOUNT_SET_FIELDS)[number];
  toCf: (v: unknown) => unknown; fromCf: (v: unknown) => unknown }>;
export const POST_FIELDS: ReadonlyArray<{ prm: keyof SocialAccountPost; cf: (typeof POST_SET_FIELDS)[number]; toCf; fromCf }>;
export function typeIdToSlug(typeId: string | null): AccountTypeSlug | null;  // via ACCOUNT_TYPES prmId
export function slugToTypeId(slug: AccountTypeSlug): string;
```
| PRM (`social_accounts`) | Protocol | Conversion |
|---|---|---|
| username, nickname, bio, location | same | – |
| accountUrl | account_url | – |
| isPrivate | is_private | – |
| joinedAt | joined_at | Date ↔ ISO string |
| followersCount, followingCount | followers_count, following_count | – |
| reportedFollowersCount, reportedFollowingCount, reportedPostsCount | reported_* | – |
| typeId | type_slug | `typeIdToSlug` / `slugToTypeId` |
| instagramUserId | platform_user_id | – |
| isSimple | is_stub | – (check with `grep -rn isSimple server` that `isSimple` means "only seen as a neighbour". If it doesn't, map `is_stub` to `lastScrapedAt === null` instead and write a `// DECISION:`) |

| PRM (`social_account_posts`) | Protocol | Conversion |
|---|---|---|
| socialAccountId | account_id | local id ↔ Centrifuge id (the caller passes a resolver) |
| instagramPk | platform_pk | – |
| postType, captureType, description, likeCount, likesHidden, commentCount, metadata, scrapedFrom, isDeleted | snake_case | – |
| postedAt | posted_at | Date ↔ ISO |

### `server/centrifuge/account-types.ts`
```ts
/** Upserts the five protocol types with their fixed ids, names and colours (overwrites name/color). Runs whether Centrifuge is on or not. */
export async function seedAccountTypes(): Promise<void>;
/** One-time migration (idempotent): for every social_account_types row that is not a protocol id, map it by name
 *  (matchAccountTypeByName). Mapped → repoint accounts to the protocol id. Unmapped → park its accounts
 *  (pending_type_name = old name, type_id = null). Then delete the non-protocol type rows. */
export async function migrateAccountTypes(): Promise<{ remapped: number; parked: number }>;
/** On startup: un-park accounts whose pending_type_name now matches a protocol type. */
export async function unparkAccounts(): Promise<number>;
export async function parkedByTypeName(): Promise<Array<{ typeName: string; count: number }>>;
```
- `seedAccountTypes`, `migrateAccountTypes` and `unparkAccounts` run in that order from `initializeDatabase()` in place of the old seed.
- **Parked accounts are hidden** (PLAN §8): add `pending_type_name IS NULL` to the main account list and search queries in `storage.ts`. Find them with `grep -n "from(socialAccounts)" server/storage.ts`; only the list/search/network queries, not lookups by id. List each query you changed in your report. *(Sub-plan 24 adds `banned_at IS NULL` and 20 adds `merged_into IS NULL` to the same queries. To avoid three agents editing them, you add all three conditions now through one helper:)*
```ts
// server/centrifuge/visible.ts
/** SQL condition for "shown in lists and search": not parked, not merged away, not a banned shell. */
export const visibleAccount: SQL;   // sql`${socialAccounts.pendingTypeName} IS NULL AND ${socialAccounts.mergedInto} IS NULL AND ${socialAccounts.bannedAt} IS NULL`
```
These columns are always null when Centrifuge is off, so R7 holds.

### XML
In `routes/social-media.ts`, the XML export writes `<type slug="instagram">Instagram</type>` and the import reads `slug` first, then falls back to `matchAccountTypeByName(name)`. An imported account whose type matches neither is created **parked** (`pending_type_name` = the name from the file).

### `server/centrifuge/cf-events.ts` — Events (PLAN §15.8)
Writes rows into PRM's existing `events` table with `logEntry` and `nextStepsXml` from `server/events.ts`.
```ts
export const CF_EVENT_TYPES = { alert: "centrifuge_alert", usernameReleased: "centrifuge_ban_username_released",
  bannedMerged: "centrifuge_banned_account_merged", unmerge: "centrifuge_unmerge", syncFailing: "centrifuge_sync_failing" } as const;
export async function raiseAlertEvent(alert: Alert): Promise<string>;                     // idempotent on alert.id (store it in log[0].alertId)
export async function markAlertEventAcknowledged(alertId: string): Promise<void>;          // used when an alert expires
export async function raiseUsernameReleasedEvent(p: { username: string; bannedAccountId: string; newAccountId: string }): Promise<string>;
export async function raiseBannedMergedEvent(p: { bannedAccountId: string; survivorAccountId: string }): Promise<string>;
export async function raiseUnmergeEvent(p: { accountIds: [string, string]; adminUsername: string; mergeHash: string }): Promise<string>;
/** Call on every push/pull failure. Raises the Event once failures have lasted > 1 h, then appends each new error to its log. */
export async function noteSyncFailure(kind: "push" | "pull", message: string): Promise<void>;
/** Call on every push/pull success. If a sync-failing Event is open, append "Sync recovered" and forget it. */
export async function noteSyncSuccess(kind: "push" | "pull"): Promise<void>;
```
Titles: alert → `alert.title`, `subTitle` = severity; username released → "@name now belongs to a different account" (nextSteps: link to the new account only, D56); banned merged → "A banned account was merged on Centrifuge"; unmerge → "Merge undone on Centrifuge", `subTitle` = "by admin <username>"; sync failing → "Centrifuge sync is failing" with nextSteps pointing at `/settings/centrifuge`.

### Stubs you create and hand over
Each stub file starts with `// Owned by sub-plan N. Replace this stub.` and exports exactly these signatures, with bodies that do nothing safe (`return`, `return null`, `return false`, `return []`). Later sub-plans replace the bodies and may add exports, but **must not change these signatures**.

| File | Owner | Exports |
|---|---|---|
| `server/centrifuge/push-worker.ts` | 19 | `startPushWorker(): void`, `pushNow(): Promise<void>`, `pushEditNow(draft: CommitDraft): Promise<PushResult>` |
| `server/centrifuge/share.ts` | 19 | `mayPushAccount(accountId: string, exec?: DbExec): Promise<boolean>` |
| `server/centrifuge/media-upload.ts` | 19 | `uploadOriginal(p: { buffer: Buffer; mime: string; width: number; height: number; quality: "lq" \| "hq"; replaces?: string }): Promise<{ sha256: string; key: string } \| null>` |
| `server/centrifuge/pull-worker.ts` | 20 | `startPullWorker(): void`, `pullNow(): Promise<{ applied: number }>` |
| `server/centrifuge/subscriptions.ts` | 20 | `subscribeAccounts(localIds: string[]): Promise<void>`, `unsubscribeAccounts(localIds: string[]): Promise<void>`, `trackLocally(centrifugeId: string): Promise<string>` (returns the local id) |
| `server/centrifuge/media-jobs.ts` | 20 | `startMediaJobs(): void`, `queueMediaCopy(p: { sha256: string; target: MediaTarget }): Promise<void>` with `type MediaTarget = { kind: "account_image"; accountId: string; isCurrent: boolean } \| { kind: "post_media"; postId: string; index: number } \| { kind: "highlight_cover"; highlightId: string }` |
| `server/centrifuge/posts-apply.ts` | 22 | `applyPostCommit(tx: DbExec, c: StoredCommit, localAccountId: string): Promise<void>`, `applyHighlightCommit(tx, c, localAccountId): Promise<void>`, `applyPostSnapshots(tx: DbExec, page: PostsPageResponse, localAccountId: string): Promise<void>`, `applyHighlightSnapshots(tx: DbExec, res: HighlightsResponse, localAccountId: string): Promise<void>`, `attachPulledPostMedia(p: { postId: string; index: number; sha256: string; s3Url: string; photoId: string }): Promise<boolean>` (stub returns `false` = "not ready, retry later"), `attachPulledHighlightCover(p: { highlightId: string; sha256: string; s3Url: string; photoId: string }): Promise<boolean>` (stub `false`) |
| `server/centrifuge/analysis/apply.ts` | 23 | `applyAnalysisCommit(tx: DbExec, c: StoredCommit): Promise<void>`, `applyAnalysisCurrent(tx: DbExec, items: AnalysisCurrent[]): Promise<void>` (for snapshots), `onPulledImageLocal(photoId: string): Promise<void>` (called when a pulled original lands in local S3) |
| `server/centrifuge/analysis/gate.ts` | 23 | `beforeAnalysisJob(p: { target: AnalysisTarget; kind: AnalysisKind; localAccountId: string }): Promise<"run" \| "skip">` (stub returns `"run"`), `afterAnalysisJob(p: { target; kind; model: string; basedOn: string; result: unknown; localAccountId: string; subOf: { entityType: "social_account" \| "post"; localEntityId: string } }): Promise<void>` |
| `server/centrifuge/bans-guard.ts` | 24 | `isBannedImport(p: { typeId: string \| null; platformUserId: string \| null; username: string \| null }): Promise<{ banned: false } \| { banned: true; shellId: string }>` (stub `{ banned: false }`), `isBannedCentrifugeId(centrifugeId: string): Promise<boolean>` (stub `false`) |
| `server/centrifuge-client.ts` | 21 | `export const centrifugeClient = {}` plus the type `CentrifugeClient` (21 fills both) |
| `server/routes/centrifuge.ts` | 21 | `registerCentrifugeRoutes(app: Express): void` (empty body) |
| `server/centrifuge/bootstrap.ts` | 26 | `runBootstrap(opts: { steps?: number[] }): Promise<void>`; `package.json` script `centrifuge:bootstrap` = `tsx server/centrifuge/bootstrap-cli.ts`; create `bootstrap-cli.ts` (yours, final) which parses `--steps 1,2` and calls `runBootstrap` |

### `server/centrifuge/index.ts`
```ts
/** Called once from server/index.ts. Does nothing unless Centrifuge is enabled. Never throws: logs and returns. */
export async function startCentrifuge(): Promise<void>;
```
Body: if disabled, `log("[Centrifuge] disabled")` and return. Else `await getHandshake(true)` (log and continue on failure), then `startPushWorker()`, `startPullWorker()`, `startMediaJobs()`.

## Schema
Add to `shared/schema.ts`. Column names in snake_case, Drizzle names in camelCase. All new columns are **nullable or have defaults**, so `drizzle-kit push` works on existing data.

**`social_accounts`**
| Column | Type |
|---|---|
| centrifuge_id | varchar, unique where not null |
| head_commit_hash | text |
| last_updated_by_instance, last_updated_by_nickname | text |
| share_to_centrifuge | boolean not null default false |
| centrifuge_subscribed | boolean not null default false |
| image_sha256 | text |
| image_quality | text (`'lq' \| 'hq'`) |
| merged_into | varchar, references social_accounts.id on delete set null |
| merged_at | timestamp |
| pending_type_name | text |
| banned_at | timestamp |
| cf_field_observed_at | jsonb `Record<string, string>` not null default `{}` (protocol field name → ISO `observedAt` of the value PRM holds; B9) |
Indexes: `centrifuge_id` (unique partial), `merged_into` (partial not null).

**`social_account_posts`**: `centrifuge_id` (varchar, unique partial), `head_commit_hash` text, `media_sha256s` jsonb `string[]` default `[]`, `video_transcript_model` text, `cf_field_observed_at` jsonb not null default `{}`.

*`cf_field_observed_at` is not in PLAN §15.2. PRM needs it to apply "newest `observedAt` wins per field" (B9) when pulling, the same way the server does. `// DECISION:` comment.*

**`instagram_highlights`**: `centrifuge_id` (varchar, unique partial), `head_commit_hash` text. *(PLAN §15.2 doesn't list these, but sub-plan 22 syncs highlights as their own entity and needs them. `// DECISION:` comment.)*

**`social_account_history`**: `commit_hash` text unique (nullable), `author_instance` text, `author_nickname` text, `origin` text not null default `'local'`, `is_analysis` boolean not null default false, `analysis_kind` text, `analysis_model` text. *(The last three let sub-plan 25 hide analysis sub commits and show the model without parsing.)*

**`photos`**: `centrifuge_analysis` jsonb `Record<AnalysisKind, string>` default `{}`, `image_description_model` text, `ocr_model` text, `metadata_model` text.

**`faces`**: `centrifuge_analysis_id` text, `face_index` integer, `model` text.

**New tables**
```
account_merges (id varchar pk default uuid, survivor_id varchar not null, duplicate_id varchar not null,
  merge_commit_hash text unique, duplicate_snapshot jsonb not null, moved jsonb not null,
  origin text not null ('local'|'remote'), merged_at timestamp not null default now(), undone_at timestamp,
  undone_by_admin text)
  index (duplicate_id), index (survivor_id)
centrifuge_outbox (id bigserial pk, kind text not null, local_entity_id varchar not null, commit jsonb not null,
  status text not null default 'pending' ('pending'|'sent'|'failed'|'conflict'), attempts int not null default 0,
  last_error text, result jsonb, created_at timestamp not null default now(), sent_at timestamp)
  index (status, id)
centrifuge_sync_state (key text pk, value text not null, updated_at timestamp not null default now())
centrifuge_media_jobs (id bigserial pk, sha256 text not null, target jsonb not null,
  status text not null default 'pending' ('pending'|'done'|'failed'), attempts int not null default 0,
  last_error text, next_attempt_at timestamp not null default now(), created_at timestamp not null default now())
  unique (sha256, target), index (status, next_attempt_at)
centrifuge_blocklist (id varchar pk default uuid, centrifuge_id varchar, account_id varchar references social_accounts on delete set null,
  type_id varchar, platform_user_id text, username text, reason text not null ('deleted'|'banned'),
  created_at timestamp not null default now())
  index (centrifuge_id), index (type_id, platform_user_id), index (type_id, lower(username))
centrifuge_analysis_history (id varchar pk default uuid, target text not null, kind text not null, commit_hash text unique not null,
  based_on text not null, model text not null, author_instance text, author_nickname text, result jsonb not null,
  accepted_at timestamp not null, is_own boolean not null default false)
  index (target, kind)
```
`centrifuge_analysis_history` is not in PLAN §15.2. It holds pulled analysis results that are **not** written onto the photo/post/account (D46 "store it only as a history row", PLAN §15.4 step 4). `// DECISION:` comment.

Export `insert`/`select` types (`CentrifugeOutbox`, `InsertCentrifugeOutbox`, …) the same way the file does for other tables.

After editing, run `npm run check` and `npm run db:push` against your **dev** database and paste the push output in your report.

## Test database
PRM's `server/db.ts` calls `dotenv.config({ override: true })`, which would replace a test `DATABASE_URL` with the real one from `.env`. **A test run must never touch the real database.**
- In `server/db.ts` and `drizzle.config.ts`: skip the dotenv call when `process.env.VITEST === "true"` (vitest sets this).
- `test/setup.ts` (vitest `setupFiles`): require `TEST_DATABASE_URL`; refuse to run (throw) unless its database name ends in `_test`; set `process.env.DATABASE_URL = TEST_DATABASE_URL`, `CENTRIFUGE_ENABLED = "true"` and the fake server's url/uuid/key (see below).
- `test/global-setup.ts`: runs `npx drizzle-kit push --force` against `TEST_DATABASE_URL` once per run.
- `test/helpers/db.ts`: `resetDb()` truncates every table in `public` (one `TRUNCATE ... RESTART IDENTITY CASCADE`) and then runs `seedAccountTypes()`. Also `insertAccount(p: Partial<InsertSocialAccount>)`, `insertPost(...)`, `insertPhoto(...)` factories with sensible defaults.
- `vitest.config.ts`: `test.include = ["test/**/*.test.ts"]`, `pool: "forks"`, `poolOptions.forks.singleFork: true` (tests share one database), `testTimeout: 20000`, and the same `@` / `@shared` aliases as `vite.config.ts`.
- `docs/centrifuge.md`: how to create the test database (`createdb prm_test`) and run `npm test`.

## Fake Centrifuge (`test/fake-centrifuge/`)
An in-memory Express app that speaks the `/v1` protocol well enough for PRM tests. It **verifies every request signature and commit signature** with the protocol package, so a PRM signing bug fails tests.
```ts
export interface FakeCentrifuge {
  url: string;                      // http://127.0.0.1:<port>
  instance: { uuid: string; privateKey: string; publicKey: string };   // the PRM under test
  other: { uuid: string; privateKey: string; nickname: string };       // a second instance, for "remote" commits
  serverKey: { privateKey: string; publicKey: string };
  commits: StoredCommit[];          // everything accepted, in seq order
  subscriptions: Set<string>;
  accounts: Map<string, AccountSnapshot>;   // what on-demand routes and subscribe return
  /** Next push results to return instead of accepting, consumed in order, e.g. [{ status: "conflict" }]. */
  scriptPush(results: Array<Partial<PushResult> & { status: PushResult["status"] }>): void;
  /** Adds a commit as if `other` (or the server, for unmerge) had pushed it; also emits SSE `commits`. */
  injectRemote(draft: Omit<UnsignedCommit, "authorInstance">, as?: "other" | "server"): StoredCommit;
  injectAlert(a: Omit<Alert, "id" | "signature" | "createdAt">): Alert;
  analysis: Map<string, AnalysisCurrent>;   // key `${target}|${kind}`
  claims: Map<string, ClaimInfo>;
  media: Map<string, Buffer>;               // sha256 → bytes
  requests: Array<{ method: string; path: string; body: unknown }>;
  close(): Promise<void>;
}
export async function startFakeCentrifuge(): Promise<FakeCentrifuge>;
```
Routes it implements (shapes from `@centrifuge/protocol` `api/*`):
- `POST /v1/handshake` (share mode / pull mode settable via `fake.handshake` field)
- `POST /v1/commits`: verify, then accept in order: `seq` increments, `accountId` = the commit's account (for posts: the `account_id` set op or the stored post's account), duplicate hash → `duplicate`. No rebasing, no projections.
- `GET /v1/commits?after&limit`: everything not authored by the caller (ignores subscriptions unless `fake.filterBySubscription = true`)
- `POST/DELETE /v1/subscriptions` (snapshots from `accounts`)
- `GET /v1/events` SSE (`commits` on connect and on inject; `alert` on `injectAlert`)
- `GET /v1/alerts?after`, `POST /v1/alerts/:id/ack`
- `GET /v1/accounts/search|lookup|:id|:id/followers|:id/following|:id/posts|:id/highlights|:id/images|:id/commits` from `accounts` and `commits`
- `GET /v1/merges/:hash`, `GET /v1/accounts/:id/merges`
- `POST /v1/media/upload-intent` → `upload` with a URL back to the fake's own `PUT /_upload/:key`; `POST /v1/media/urls` → URLs to `GET /_media/:sha256`
- `POST /v1/analysis/lookup|claim`, `DELETE /v1/analysis/claim`, `GET /v1/analysis/stale`, `GET /v1/analysis/:id/history`
- `GET /v1/instances/:uuid/keys`, `GET /v1/server-key`

Keep it under ~600 lines. It is a test double, not a second server: no Postgres.

## Tests
- `test/centrifuge/config.test.ts`: connection string wins; disabled → `centrifugeEnabled()` false and nothing throws; enabled but incomplete → clear error.
- `test/centrifuge/transport.test.ts`: against the fake: handshake works; the fake rejects a request whose body was changed after signing (prove the signed bytes = sent bytes); query string order doesn't break the signature; 404 → `CentrifugeHttpError` with the code; stopped server → `CentrifugeUnreachableError`.
- `test/centrifuge/account-types.test.ts`: seed is idempotent; migration maps "X.com", "X / Twitter", "twitter" to x; "GitHub" and "Generic" accounts are parked with the old name; non-protocol type rows are gone; `unparkAccounts` un-parks when a name now matches (fake it by setting `pending_type_name = "instagram"`); parked accounts don't appear in the account list query.
- `test/centrifuge/outbox.test.ts`: `enqueueCommit` inside a rolled-back transaction leaves no row; disabled → no row.
- `test/centrifuge/cf-events.test.ts`: alert Event is idempotent; sync failure under 1 h raises nothing, over 1 h raises one Event and appends later errors; success appends "Sync recovered".
- `test/centrifuge/disabled.test.ts`: with `CENTRIFUGE_ENABLED=false`, `startCentrifuge()` makes no network request (point the URL at the fake and check `fake.requests` stays empty).
- `test/fake-centrifuge/fake.test.ts`: a commit signed with the wrong key is rejected `invalid_signature`; pull excludes own commits; SSE sends `commits` on connect.

## Done when
- [ ] `npm run check`, `npm run build` and `npm test` pass.
- [ ] `npm run db:push` on a copy of a real PRM database succeeds without prompts.
- [ ] Every stub file exists with the exact signatures above.
- [ ] With `CENTRIFUGE_ENABLED` unset, PRM starts and behaves as before (apart from the read-only account types).
- [ ] The test database guard refuses a database whose name doesn't end in `_test`.
- [ ] Report lists: the storage.ts queries you changed, whether the Dockerfile needed `COPY vendor`, the `isSimple` finding.
