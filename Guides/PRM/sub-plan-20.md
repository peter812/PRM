# Sub-plan 20 — PRM pull and apply, subscriptions, blocklist, merges, Events

| | |
|---|---|
| Wave | P1 (runs alongside 19 and 21) |
| Repo | `C:\Repos\PRM` |
| Needs | 18 |
| Blocks | 22, 23, 24, 26 |
| PLAN.md | §6.1, §7.4, §7.5, §7.7, §12.3, §14 (K2), §15.3 "Merges", §15.4, §15.8 |

## Goal
Bring other instances' changes into PRM:
- the **pull worker**: SSE wake-up, `GET /v1/commits`, verify, match, apply, bump `last_pulled_seq`;
- **subscriptions**: auto-subscribe every local account (D24), unsubscribe on delete, "Track locally";
- **snapshots**: apply the `AccountSnapshot` that a subscribe returns;
- the **`deleted` blocklist** (K2, D41);
- **merges**: the local merge tombstones instead of deleting and pushes a `merge` commit; remote merges and unmerges are applied;
- **alerts** into Events, and the ack call;
- **media copy jobs** into the local PRM-S3.

Posts and highlights are applied by sub-plan 22 through the `posts-apply.ts` stub. Analysis by 23 through `analysis/apply.ts`. You call those stubs; you don't write them.

## Read first
- `split-plan.md`: R1–R7, **B6, B7, B8, B9, B10, B20**
- `PLAN.md` §6.1, §7.4, §7.5, §7.7, §12.3, §15.3 "Merges", §15.4, §15.8
- `sub-plan-2.md`: `commit.ts`, `api/feed.ts`, `api/accounts.ts`, `api/alerts.ts`, `api/keys.ts`, `api/merges.ts`, `api/media.ts`
- `sub-plan-14.md`: the feed, subscribe and SSE behaviour you consume
- `sub-plan-16.md`: what a merge manifest holds and what the server's unmerge gives back
- `sub-plan-18.md`: everything, especially the stubs, `fields-map.ts`, `visible.ts`, `cf-events.ts`, the fake Centrifuge
- `sub-plan-19.md`: `ids.ts`, the `origin: "remote"` option on the choke point, `pushEditNow`
- In PRM: `server/account-merge.ts` (all), `server/social-account-history.ts`, `server/routes/events.ts`, `server/prm-s3.ts`, `server/profile-image.ts`, `server/storage.ts` `deleteSocialAccount` (~line 3766)

## You own
- `server/centrifuge/pull-worker.ts` (replace stub)
- `server/centrifuge/subscriptions.ts` (replace stub)
- `server/centrifuge/media-jobs.ts` (replace stub)
- new: `server/centrifuge/verify.ts`, `match.ts`, `apply-account.ts`, `apply-snapshot.ts`, `blocklist.ts`, `sse-client.ts`, `alerts.ts`, `merge-commits.ts`
- `server/account-merge.ts` (yours for this wave)
- `test/centrifuge/pull/**`

## Shared files you may edit
| File | Change |
|---|---|
| `server/storage.ts` | Only `deleteSocialAccount` and `deleteAllSocialAccounts`: call `onLocalAccountsDeleted` (below). Sub-plan 19 edits other functions in this file at the same time; touch nothing else, so the merge is clean. |
| `server/routes/events.ts` | When a `centrifuge_alert` Event is acknowledged, call `ackAlert(alertId)` (fire and forget, log errors). |
| `server/social-account-history.ts` | **Nothing.** You call it with `origin: "remote"`. If you need a new option, ask the coordinator to add it to sub-plan 19. |

## Rules
- Everything is gated on `centrifugeEnabled()`. With it off, `account-merge.ts` must behave **exactly** as today (delete the duplicate). The tombstone path runs only when enabled. Write a `// DECISION:` comment.
- Remote changes are written with `origin: "remote"` so sub-plan 19 builds no commit for them. Never call `enqueueCommit` while applying a pulled commit.
- Apply each pulled commit in **its own transaction**. Bump `last_pulled_seq` in that same transaction. A crash halfway leaves PRM at a commit boundary.
- A commit that fails to apply is **not** skipped silently: log it, store it in `centrifuge_sync_state` key `apply_error:<seq>` (value = JSON `{ hash, message }`), skip it, and go on. The Settings page (sub-plan 21) shows these.
- Ids in pulled commits are **Centrifuge** ids. Map them to local ids with `localAccountId` / `localPostId` (sub-plan 19's `ids.ts`). Sub-plan 19 is built alongside you; if `ids.ts` isn't merged yet, write your own small copy in `match.ts` and say so in your report.

## Files

### `verify.ts` (PLAN §7.7)
```ts
/** Verifies hash and signature. Keys come from GET /v1/instances/:uuid/keys (cached 10 min, including revoked keys with dates)
 *  and GET /v1/server-key for authorInstance "centrifuge". A commit signed by a key revoked before its createdAt fails. */
export async function verifyPulledCommit(c: StoredCommit): Promise<{ ok: true } | { ok: false; reason: string }>;
export function clearKeyCache(): void;
```
A commit that fails verification is not applied: record `apply_error:<seq>` with the reason, and go on.

### `match.ts` (PLAN §15.4 step 3)
```ts
/** Local account for a Centrifuge account id. Matches centrifuge_id, then (type, instagram_user_id), then (type, lower(username)).
 *  `hint` is the identity from the commit's own set ops or the snapshot, used for the second and third match.
 *  When a match is found by identity, sets centrifuge_id on it. Returns null when there is none. */
export async function matchAccount(tx: DbExec, cfId: string, hint?: { typeSlug?: string; platformUserId?: string | null; username?: string | null }): Promise<string | null>;
/** Creates a local account row with id = cfId and centrifuge_id = cfId from a SharedAccount or a create commit. */
export async function createLocalAccount(tx: DbExec, cfId: string, fields: Record<string, unknown>): Promise<string>;
/** For references inside other accounts' data (follow edges, tags…): match, or create a stub (is_simple = true). Banned → the shell (D44). */
export async function resolveReference(tx: DbExec, cfId: string, hint?: {...}): Promise<string>;
```
- Matching **by identity** only applies to rows whose `centrifuge_id` is null. A row with a different `centrifuge_id` is a different account.
- `resolveReference` uses `isBannedCentrifugeId` and `isBannedImport` (sub-plan 18 stubs, 24 fills them). If banned, return the shell's id.
- Stubs you create are auto-subscribed (D24): add their ids to a per-cycle list and subscribe at the end of the cycle.

### `blocklist.ts`
```ts
export async function isBlocked(cfId: string, exec?: DbExec): Promise<false | "deleted" | "banned">;
/** Called when the user deletes accounts in PRM (D25, D41): writes reason 'deleted' rows (centrifuge_id, type, pk, username) and unsubscribes. */
export async function onLocalAccountsDeleted(rows: Array<Pick<SocialAccount, "id" | "centrifugeId" | "typeId" | "instagramUserId" | "username">>): Promise<void>;
export async function listDeleted(): Promise<CentrifugeBlocklist[]>;
export async function forgetDeleted(id: string): Promise<void>;   // sub-plan 21's "Restore" button calls it, then trackLocally
```
- `onLocalAccountsDeleted` reads the rows **before** the delete. In `storage.ts`, select them first, delete as today, then call it. With Centrifuge off it returns at once.
- Accounts that were never on Centrifuge (`centrifuge_id` null) still get a row keyed by type + pk/username, so a later pull doesn't bring them back.
- `deleteAllSocialAccounts`: write one row per account in batches of 1000.

### `subscriptions.ts`
```ts
export async function subscribeAccounts(localIds: string[]): Promise<void>;
export async function unsubscribeAccounts(localIds: string[]): Promise<void>;
/** "Track locally" (PLAN §6.2): subscribe to a Centrifuge account PRM doesn't hold and copy it over. Returns the local id. */
export async function trackLocally(centrifugeId: string): Promise<string>;
/** Every 10 minutes and once on start: subscribe local accounts with centrifuge_subscribed = false that are
 *  visible (sub-plan 18's `visibleAccount`) and have a centrifuge_id or are pushable. Batches of 200. */
export async function autoSubscribeSweep(): Promise<number>;
```
- `subscribeAccounts`: map to Centrifuge ids (`cfAccountId`), `POST /v1/subscriptions` in batches of 200, then for every returned snapshot call `applySnapshot` (below) and set `centrifuge_subscribed = true`.
- Accounts not yet on Centrifuge are still subscribed by their local id (it becomes their Centrifuge id when pushed; sub-plan 14 subscribes unknown ids).
- With pull mode `all` (handshake), skip the network call but still mark them subscribed.
- `trackLocally`: if `isBlocked` says `deleted`, remove that row first (the user is asking for it back). Then subscribe, apply the snapshot, then queue a backfill: `GET /v1/accounts/:id/posts` (all pages, `kind` unset) and `/highlights`, passing each page to `applyPostSnapshots` / `applyHighlightSnapshots` from `posts-apply.ts` (sub-plan 18 stubs; 22 fills them). Return the local id.

### `apply-snapshot.ts`
```ts
/** Writes a snapshot onto the local account (creating it if needed). Used by subscribe, trackLocally, B7 adoption and unmerge. */
export async function applySnapshot(tx: DbExec, s: AccountSnapshot, opts?: { force?: boolean }): Promise<string>;
```
1. `matchAccount` with the snapshot's identity. None → `createLocalAccount`.
2. For each shared field: write the snapshot value **unless** PRM's `cf_field_observed_at[field]` is newer than the snapshot account's `updatedAt` (B9). `force` (unmerge) writes everything.
3. `head_commit_hash = s.headHash`.
4. Image: if `s.account.imageSha256` differs from the local `image_sha256`, `queueMediaCopy({ sha256, target: { kind: "account_image", accountId, isCurrent: true } })`. Old images in `s.images` → `isCurrent: false`.
5. Analysis: `applyAnalysisCurrent(tx, s.analysis)` (sub-plan 23 stub).
6. Use the choke point's `recordAccountProfileChanges(..., { origin: "remote", tx })` so PRM's history and any profile logic run the same way they do for a scrape. One history row per snapshot, `change_source = 'centrifuge'` (sub-plan 19 adds `"centrifuge"` to the `ChangeSource` union).

Follower / following edges are **not** in a snapshot. They arrive through the feed or the on-demand lists.

### `apply-account.ts`
```ts
export async function applySocialAccountCommit(tx: DbExec, c: StoredCommit): Promise<void>;
export async function applyFollowBatchCommit(tx: DbExec, c: StoredCommit): Promise<void>;
```
`applySocialAccountCommit`:
1. Local account = `matchAccount(c.entityId, hint from set ops)`. None and `parentHash` null → `createLocalAccount`. None and not a create → fetch `GET /v1/accounts/:id` and `applySnapshot` (we missed the create), then stop.
2. `set` ops: for each, map with `ACCOUNT_FIELDS.fromCf`. Apply only when `c.observedAt >= cf_field_observed_at[field]` (or no entry); then set the entry to `c.observedAt`. `is_stub` only goes true → false.
3. `upsert sent_notes`: merge rows by `id` into `sentNotes` (replace rows with the same id).
4. `media image`: queue a copy job (`isCurrent` = the commit is the newest image observation: `observedAt >= cf_field_observed_at.image`). If `replaces` equals the local `image_sha256` and quality is `hq`, it's the same picture in better quality.
5. Write through the choke point with `origin: "remote"`, so a history row is written with `origin='remote'`, `commit_hash = c.hash`, `author_instance = c.authorInstance`, `author_nickname = c.authorNickname`.
6. `head_commit_hash = c.hash`, `last_updated_by_instance` / `_nickname`.

`applyFollowBatchCommit` (B10): entity = the scraped account.
1. Owner = `matchAccount(c.entityId)`. None → skip (not subscribed locally).
2. Map every id with `resolveReference` (creates stubs, D24; banned → shell, D44).
3. Call the choke point's `applySnapshot` with `origin: "remote"` and the **full** follower/following list after the change (current local list + added − removed), scope = which lists the batch touched. That reuses PRM's delta and history logic exactly.
4. History row gets the commit hash and author.

### `pull-worker.ts`
```ts
export function startPullWorker(): void;
export async function pullNow(): Promise<{ applied: number }>;
```
- `startPullWorker`: start `sse-client.ts`, a timer every `pullIntervalMs`, the alerts poll, and `autoSubscribeSweep` every 10 min. Each wakes `pullNow()`. One cycle at a time (a second call while running sets a "run again" flag).
- One cycle:
  1. `after = getNumberState("last_pulled_seq", 0)`.
  2. `GET /v1/commits?after&limit=500`.
  3. For each commit, in order:
     - **Own commit** (`authorInstance === config uuid`): never returned by the server (sub-plan 14), so just skip if seen.
     - `verifyPulledCommit` fails → record and skip.
     - `isBlocked(accountId of the commit)` → skip (both `deleted` and `banned`). The commit's account is `c.accountId` (B8). Follow batches **owned** by a blocked account are skipped too; batches of other accounts that **reference** it are applied (D44).
     - Dispatch in a transaction:

| `entityType` | Call |
|---|---|
| `social_account` | `applySocialAccountCommit` |
| `follow_batch` | `applyFollowBatchCommit` |
| `post` | `applyPostCommit(tx, c, localAccountId)` (stub, 22); find the account by `c.accountId` first, skip if not local |
| `highlight` | `applyHighlightCommit` (stub, 22) |
| `analysis` | `applyAnalysisCommit(tx, c)` (stub, 23) |
| `merge` | `applyRemoteMerge(tx, c)` |
| `unmerge` | `applyRemoteUnmerge(tx, c)` |

     - Then `setState("last_pulled_seq", c.seq, tx)` in the same transaction.
  4. After the loop: `setState(last_pulled_seq, nextAfter)`. If `hasMore`, loop.
  5. Subscribe stubs created this cycle (`subscribeAccounts`).
  6. Success → `noteSyncSuccess("pull")`. HTTP failure → `noteSyncFailure("pull", message)` and back off like sub-plan 19.

### `sse-client.ts`
```ts
export function startSseClient(onCommits: () => void, onAlert: (id: string) => void): { stop(): void };
```
- Uses `cfOpenEventStream` (sub-plan 18). Parse `event:` / `data:` lines yourself (no library). Ignore `:` comment lines.
- On `commits` → `onCommits()`. On `alert` → `onAlert(id)`.
- Reconnect on close or error with back-off 1 s, 2 s, 4 s … max 60 s. Reset back-off after a successful event.
- Event names from the protocol (`SSE_COMMITS`, `SSE_ALERT`).

### `alerts.ts`
```ts
/** GET /v1/alerts?after=<last_alert_id>; raises an Event per alert (cf-events.raiseAlertEvent, idempotent); stores the newest id.
 *  Expired alerts (expiresAt in the past) → markAlertEventAcknowledged. Runs every 5 min and on every SSE alert. */
export async function pollAlerts(): Promise<number>;
export async function ackAlert(alertId: string): Promise<void>;    // POST /v1/alerts/:id/ack
```
Verify each alert's signature with the server key (`verifyAlert` / the alert fields from sub-plan 2's `alert.ts`). Unsigned or bad → drop and log.

### `media-jobs.ts`
```ts
export function startMediaJobs(): void;                         // loop every 10 s, 4 jobs at a time
export async function queueMediaCopy(p: { sha256: string; target: MediaTarget }): Promise<void>;   // insert ... on conflict do nothing
export async function runMediaJobsOnce(): Promise<number>;      // tests
```
One job:
1. If a `photos` row with `file_hash = sha256` already exists locally, reuse its S3 location instead of downloading.
2. Else `POST /v1/media/urls` (`endpoint: "public"`, batch up to 100 pending jobs), download, check the sha256 of the bytes (mismatch → `failed`), upload with `uploadMedia` / `uploadProfileImage` from `prm-s3.ts`.
3. Write it onto the target:
   - `account_image`: insert a `photos` row (`file_hash`, `width_px`, `height_px`, `prm_location = "profile_image:<accountId>"`) like `storeProfileImage` does; if `isCurrent`, set `image_url`, `image_sha256`, `image_quality`, `is_hq_image`. Use the profile-image helpers in `profile-image.ts` rather than writing columns by hand; don't run classification (the image came verified).
   - `post_media` / `highlight_cover`: insert the `photos` row, then call `attachPulledPostMedia(...)` / `attachPulledHighlightCover(...)` from `posts-apply.ts` (sub-plan 18 stubs; 22 fills them). `false` means the post isn't local yet: keep the job `pending` with `next_attempt_at = now + 5 min` and don't count an attempt.
4. Failures: `attempts += 1`, `next_attempt_at = now + 2^attempts minutes`, `failed` after 8 attempts.
5. After any image lands, call `onPulledImageLocal(photoId)` from `analysis/apply.ts` (sub-plan 18 stub; 23 uses it to build pulled faces once the original is local).

### Merges — `account-merge.ts` and `merge-commits.ts`
#### Local merge (user merges B ← A in PRM)
Change `mergeSocialAccounts(survivorId, duplicateId)`:
- Centrifuge **off**: exactly as today.
- Centrifuge **on**:
  1. If **both** accounts are on Centrifuge: build a merge draft `{ entityType: "merge", entityId: cf(B), ops: [{ op: "merge", from: cf(A), into: cf(B), fromHead: A.head_commit_hash }], expectedParentHash: B.head_commit_hash, source: "merge" }` and `pushEditNow` it **first**. `conflict` → throw `CentrifugeConflictError` (the route answers 409, see below); nothing changes locally. Unreachable → throw; nothing changes locally.
  2. If only one or neither is on Centrifuge: no merge commit. Merge locally (the duplicate's data then reaches Centrifuge, if at all, through the survivor's normal commits). Write a `// DECISION:` comment.
  3. Run today's merge logic, with two changes:
     - the `applySnapshot` call at the top passes `origin: "remote"` when a merge commit was pushed (Centrifuge moves the edges itself; don't push them again). Otherwise leave it as today, so the survivor's union is pushed.
     - **instead of deleting** the duplicate: record `account_merges` (`duplicate_snapshot` = the full duplicate row before any change, `moved` = `{ historyIds, networkChangeIds, postIds, replacedPostIds: [[dupPostId, survivorPostId]], tagPostIds, commentIds, photoIds, peopleIds, local: { ownerUuid, groupId, interestLevel, isStarred, aiBackendNotes, bannedActions, ... } }`, `merge_commit_hash`, `origin: 'local'`), then set `merged_into = B`, `merged_at = now()` on A.
  4. Collect the ids for `moved` with `UPDATE ... RETURNING id` in the existing statements.
- The two callers (`instagram-identity.ts:31`, `routes/account-issues.ts:155`): `account-issues.ts` catches `CentrifugeConflictError` and returns `409 { code: "centrifuge_conflict", head }`. `instagram-identity.ts` (automatic, during a scrape) logs and leaves the two accounts as they are on conflict. You may edit both call sites for this.

**Posts deleted by the merge** (the duplicate's copy of a post the survivor also has): keep deleting them as today, but store them (row + tags + comments) in `moved.deletedPosts` so an unmerge can recreate them.

#### Remote merge — `applyRemoteMerge(tx, c)`
1. `{ from, into } = op`. Local A = `matchAccount(from)`, local B = `matchAccount(into)`.
2. Neither local → nothing (just bump seq).
3. Only B local → nothing to merge; mark nothing.
4. Only A local → B isn't here yet: fetch `GET /v1/accounts/:into`, `applySnapshot`, subscribe B, then continue as step 5.
5. Both local: call `mergeSocialAccounts(B, A, { remote: { mergeHash: c.hash } })` (add this optional third parameter): no `pushEditNow`, `account_merges.origin = 'remote'`, `merge_commit_hash = c.hash`, and the `applySnapshot` inside runs with `origin: "remote"`.
6. If A was **banned** (`banned_at` set): don't merge. Keep A's shell and its ban, raise `raiseBannedMergedEvent` (D54). B is not banned.
7. Ordinary merges raise no Event (D55).

#### Remote unmerge — `applyRemoteUnmerge(tx, c)`
```ts
export async function unmergeSocialAccounts(mergeId: string, unmergeCommit: StoredCommit): Promise<void>;   // in account-merge.ts
```
1. Find `account_merges` by `merge_commit_hash = op.mergeHash`.
2. **Found:** `unmergeSocialAccounts(row.id, c)`:
   - clear `merged_into` / `merged_at` on A, restore every shared and local-only field from `duplicate_snapshot` and `moved.local`;
   - move back everything listed in `moved` (history, network changes, posts, tags, comments, photos, people links);
   - recreate `moved.deletedPosts`;
   - `undone_at = now()`, `undone_by_admin` from `c` (the admin username is not in the commit body; get it with `GET /v1/merges/:hash` → `merge.undoneByAdmin`);
   - face groups stay merged (PLAN §15.3).
3. **Not found** (the merge happened before this PRM had both accounts): `GET /v1/merges/:hash`. Create or match A from `manifest.fromSnapshot` (`applySnapshot` with `force`), then re-point to A every local row the manifest lists by Centrifuge id: posts (`postIds`), highlights, follow edges (`edges.followers` / `edges.following` with B → A).
4. Then `GET /v1/accounts/:A` and `/v1/accounts/:B` and `applySnapshot(..., { force: true })` both, so both match Centrifuge.
5. `raiseUnmergeEvent({ accountIds: [A, B], adminUsername, mergeHash })` (D55).
6. Subscribe A if it isn't.

#### Tombstones are hidden
`merged_into` is already part of sub-plan 18's `visibleAccount` condition. Lookups by id of a merged account (old links) should redirect: in the account GET route, if `merged_into` is set, respond with the survivor and a `mergedFrom` field. That route is in `routes/social-media.ts`, which sub-plan 19 is editing; **don't** edit it. Instead export `resolveMerged(localId): Promise<string>` from `account-merge.ts`, and sub-plan 25 calls it from the client-facing route.

## Tests
Use sub-plan 18's fake Centrifuge: `fake.injectRemote(...)` as instance `other`, then `pullNow()`.
- **Verify:** a commit with a broken signature is not applied and recorded as `apply_error`; a revoked key used after its revoke date is rejected; server-signed unmerge verifies with the server key.
- **Match:** by centrifuge_id; by (type, pk) sets centrifuge_id; by lower-case username; a row with a different centrifuge_id isn't matched.
- **Account commits:**
  - remote bio change → applied, history row `origin='remote'` with hash and nickname, **no** outbox row;
  - older `observedAt` than the local value → field unchanged (B9), newer field in the same commit applied;
  - `is_stub` true never overwrites false;
  - commit for an account not local and not a create → snapshot fetched and applied;
  - image media op → media job queued; after `runMediaJobsOnce` the bytes are in local S3 (MinIO not needed: mock `uploadProfileImage` with `vi.mock`), `image_sha256` set.
- **Follow batch:** adds and removes edges; unknown follower ids become stubs and are subscribed at the end of the cycle; a batch owned by a deleted-blocklisted account is skipped; a batch of another account referencing a banned id is applied (use a hand-made shell row).
- **Feed loop:** 1200 injected commits → three pages, `last_pulled_seq` = the last seq; a throw in one commit's apply records it and the rest apply; crash simulation (throw after N) → rerun continues from N+1 without duplicates.
- **SSE:** `injectRemote` → pull happens within 1 s without waiting for the timer; the stream drops → reconnects.
- **Alerts:** alert → one Event (twice delivered → still one); ack an Event → fake records `POST /v1/alerts/:id/ack`; expired alert → Event acknowledged; bad signature → dropped.
- **Subscriptions:** sweep subscribes visible unsubscribed accounts in batches of 200; parked/merged/banned are skipped; deleting an account writes a `deleted` blocklist row and unsubscribes; a later remote commit for it is skipped; `trackLocally` on a deleted account removes the row and brings it back.
- **Merges:**
  - local merge with Centrifuge off → duplicate deleted, exactly as before (compare with a copy of today's test expectations);
  - local merge with both on Centrifuge → merge commit pushed (fake receives it), A tombstoned, `account_merges` row with `moved`;
  - local merge with a stale head (script `conflict`) → nothing changes, route answers 409;
  - remote merge, both local → same local result as a local merge, no commit pushed;
  - remote merge of a banned account → not merged, Event raised;
  - remote unmerge with a local `account_merges` row → A restored with its local-only fields, posts and tags back, recreated deleted posts, Event raised with the admin name;
  - remote unmerge without a local row → A rebuilt from the manifest (fake's `GET /v1/merges/:hash`).
- **Disabled:** none of the workers start and `mergeSocialAccounts` deletes as today.

## Done when
- [ ] Every test above passes, plus `npm run check`.
- [ ] Pulling never creates an outbox row (assert in a shared `afterEach` in `test/centrifuge/pull/`).
- [ ] The report lists: the call-site edits in `instagram-identity.ts` and `account-issues.ts`, and any TODO left for sub-plans 22 or 23.
