# Sub-plan 19 — PRM push: choke point, writer audit, outbox, push worker

| | |
|---|---|
| Wave | P1 (runs alongside 20 and 21) |
| Repo | `C:\Repos\PRM` |
| Needs | 18 |
| Blocks | 22, 23, 24, 26 |
| PLAN.md | §5, §7.1, §7.2, §7.3, §10, §15.3 "choke point", "Audit the direct writers", "Media" |

## Goal
Make every **local** change to a shared account column produce a commit in the outbox, in the same transaction as the change, and send the outbox to Centrifuge:
- the four functions in `server/social-account-history.ts` build commits;
- every other writer of shared account columns is routed through them (the **writer audit**);
- the share mode decides which accounts may be pushed;
- original images are hashed and uploaded;
- the push worker signs and sends commits in order, and handles every `PushResult`;
- edits (account type change, manual nickname/username) are pushed synchronously and can come back as a `409`.

Posts, stories and highlights are **sub-plan 22**. Analysis is **sub-plan 23**. Merges are **sub-plan 20** (it calls your `pushEditNow`).

## Read first
- `split-plan.md`: R1–R7, **B7, B8, B9, B10, B11, B18**
- `PLAN.md` §5, §7.1–7.3, §10, §15.3
- `sub-plan-2.md`: `commit.ts`, `validate.ts`, `api/commits.ts`, `api/media.ts`, `fields.ts`
- `sub-plan-8.md`: the push pipeline table (what each `PushResult` means) and the **stub rule**
- `sub-plan-13.md`: the `follow_batch` projector (edges only, counts come from `set` ops)
- `sub-plan-18.md`: `config.ts`, `transport.ts`, `outbox.ts`, `fields-map.ts`, `state.ts`, `cf-events.ts`, the stubs you replace, the fake Centrifuge
- In PRM: `server/social-account-history.ts` (all of it), `server/profile-image.ts`, `server/prm-s3.ts`, `server/tracking.ts`, `server/instagram-identity.ts`

## You own
- `server/centrifuge/push-worker.ts` (replace stub)
- `server/centrifuge/share.ts` (replace stub)
- `server/centrifuge/media-upload.ts` (replace stub)
- new `server/centrifuge/commit-builder.ts`
- new `server/centrifuge/ids.ts`
- new `server/centrifuge/account-commits.ts`
- `test/centrifuge/push/**`

## Shared files you may edit
| File | Change |
|---|---|
| `server/social-account-history.ts` | Add commit building at the end of `applySnapshot`, `recordAccountProfileChanges`, `recordProfileImageChange` (see **Choke point**). Add the optional `tx` parameter where a function doesn't take one. Don't change what they write to PRM's own tables. |
| `server/profile-image.ts` | In `storeProfileImage` (and `ingestManualProfileImage`), keep the original buffer's sha256, width, height and HQ flag on the returned `ProfileImageOutcome` (add optional fields `sha256`, `widthPx`, `heightPx`, `mime`). |
| The writers in **Writer audit** | Only the lines that write shared columns. |
| `server/routes/social-media.ts` | Only the account PATCH handler (type change and manual nickname/username go through `pushEditNow`, see **Edits**). Sub-plan 18 already edited the type routes; don't touch those. |

`server/storage.ts`, `server/tracking.ts`, `server/task-worker.ts`, `server/instagram-identity.ts`, `server/routes/stories.ts`, `server/routes/tracking.ts`: **you** are the only P1 agent allowed to edit the lines listed in your audit. Sub-plan 20 and 21 don't edit them. Sub-plan 22 edits only post/story/highlight writers, after you.

## Rules
- Everything here is a no-op when `centrifugeEnabled()` is false: `enqueueCommit` already returns null, and the builder functions return early. **Don't** wrap PRM's own writes in new transactions when Centrifuge is off if they weren't in one before; use `tx ?? db` and pass it down.
- **Never push a remote change back.** The pull worker (sub-plan 20) writes with `origin = 'remote'`. Every choke-point function gets an optional `origin: "local" | "remote"` (default `"local"`) and builds no commit when it is `"remote"`.
- **Local-only columns never go into a commit.** Only the fields in `ACCOUNT_FIELDS` (sub-plan 18's `fields-map.ts`) are pushed, plus `sent_notes` and the image.
- A commit is built from **what changed**, never from the whole row, except for the create commit.
- Accounts with `merged_into`, `banned_at` or `pending_type_name` set are never pushed (`mayPushAccount` returns false).
- One local action = one commit per entity. Don't split a profile scrape into several commits.

## Files

### `ids.ts`
Centrifuge ids are uuids. PRM ids are already uuids (`varchar` default `gen_random_uuid()`), so a pushed account keeps its PRM id as its Centrifuge id. A pulled account gets local id = Centrifuge id (sub-plan 20). After a B7 `exists`, the Centrifuge id differs from the local id.
```ts
/** Centrifuge id for a local account: centrifuge_id if set, else the local id (not yet pushed). */
export async function cfAccountId(localId: string, exec?: DbExec): Promise<string>;
/** Whether the account has a confirmed Centrifuge identity (centrifuge_id set). */
export async function isOnCentrifuge(localId: string, exec?: DbExec): Promise<boolean>;
/** Local id for a Centrifuge account id, or null. Matches centrifuge_id, then id. */
export async function localAccountId(cfId: string, exec?: DbExec): Promise<string | null>;
export async function cfPostId(localId: string, exec?: DbExec): Promise<string>;      // same rules on social_account_posts
export async function localPostId(cfId: string, exec?: DbExec): Promise<string | null>;
```
Add the same pair for highlights (`cfHighlightId`, `localHighlightId`); sub-plan 22 uses them.

### `share.ts`
```ts
/** PLAN §5. Reads share mode from centrifuge_sync_state (handshake). */
export async function mayPushAccount(accountId: string, exec?: DbExec): Promise<boolean>;
/** Stubs (neighbour accounts) are always pushed, whatever the mode (sub-plan 8's stub rule). */
export async function mayPushStub(accountId: string, exec?: DbExec): Promise<boolean>;   // false only for merged/banned/parked
```
| Share mode | `mayPushAccount` true when |
|---|---|
| `public` | `is_private === false` |
| `selected` | `share_to_centrifuge === true` |
| `all` | always |
Always false when: disabled, merged, banned, parked, or share mode unknown (no handshake yet; the outbox row is still not written, see below).

**When an account becomes pushable later** (scrape sees `is_private = false` for the first time, or the user switches the share toggle on), there is no commit history to replay. Call `enqueueFullAccount(tx, accountId)` (below), which pushes the create commit (if needed) and the current state.

### `commit-builder.ts`
Pure functions. No database access. Easy to unit test.
```ts
export function accountCreateDraft(p: { localId: string; row: SocialAccount; source: string; observedAt: Date }): CommitDraft;
/** Only fields whose value changed (deep-equal on JSON). Returns null when nothing changed. */
export function accountSetDraft(p: { localId: string; before: Partial<SocialAccount>; after: Partial<SocialAccount>;
  source: string; observedAt: Date; batchId?: string }): CommitDraft | null;
/** Stub create: only type_slug, username, platform_user_id, is_stub=true (sub-plan 8 stub rule). */
export function stubCreateDraft(p: { localId: string; typeId: string; username: string | null; platformUserId: string | null; observedAt: Date }): CommitDraft;
/** follow_batch for one ingest run (B10: entityId = the scraped account's Centrifuge id, parentHash ignored). */
export function followBatchDraft(p: { localAccountId: string; cfAccountId: string; followersAdded: string[]; followersRemoved: string[];
  followingAdded: string[]; followingRemoved: string[]; source: string; observedAt: Date; batchId: string }): CommitDraft | null;
export function imageMediaOp(p: { sha256: string; key: string; mime: string; width: number; height: number; quality: "lq" | "hq"; replaces?: string }): Op;
export function sentNotesUpsertOp(notes: SentNote[]): Op;      // B11: upsert rows keyed by note id
```
- Field mapping uses `ACCOUNT_FIELDS` from `fields-map.ts`. `from` is the old value, `to` the new one, both already converted with `toCf`.
- `observedAt` is the time of the scrape (`detectedAt` of the history row), not "now".
- Ids inside a `follow_batch` are **Centrifuge** ids. The caller converts them (the builder takes them ready).
- `entityType` for `followBatchDraft` is `"follow_batch"`, `entityId` = `cfAccountId`, and `localEntityId` = the local account id.
- Check every draft with `validateCommitShape` from the protocol in tests (add the dummy `parentHash`, `authorInstance`, `createdAt`).

### `account-commits.ts`
The database side of building commits. The choke point calls these.
```ts
/** Ensures the account exists on Centrifuge (or is queued to): if it was never pushed and has no create commit in the outbox,
 *  enqueue a create draft. Returns false (and enqueues nothing) when the account may not be pushed. */
export async function ensureAccountCreated(tx: DbExec, localId: string, source: string, observedAt: Date): Promise<boolean>;
/** Ensures a neighbour account exists as a stub (stubCreateDraft). Used for every follow edge and every mention/tag target. */
export async function ensureStubCreated(tx: DbExec, localId: string, observedAt: Date): Promise<void>;
export async function enqueueAccountChanges(tx: DbExec, p: { localId: string; before: Partial<SocialAccount>; after: Partial<SocialAccount>;
  extraOps?: Op[]; source: string; observedAt: Date; batchId?: string }): Promise<void>;
export async function enqueueFollowBatch(tx: DbExec, p: { localId: string; followerIdsAdded: string[]; followerIdsRemoved: string[];
  followingIdsAdded: string[]; followingIdsRemoved: string[]; source: string; observedAt: Date; batchId: string }): Promise<void>;
/** Create commit (if needed) + one set commit with every shared field + current image + sent notes. */
export async function enqueueFullAccount(tx: DbExec, localId: string, source?: string): Promise<void>;
```
- "Has a create commit in the outbox" = a `centrifuge_outbox` row with `local_entity_id = localId`, `commit->>'entityType' = 'social_account'` and a null parent marker (`commit->>'isCreate' = 'true'`; add `isCreate: true` to the stored JSON of create drafts and strip it before signing).
- A create sets every non-null shared field, so a later `set` for the same scrape isn't needed.
- Whenever a draft sets fields, also write those field names with the draft's `observedAt` into the row's `cf_field_observed_at` (sub-plan 18 column; B9), in the same transaction. Sub-plan 20 compares pulled values against it.
- `enqueueFollowBatch` calls `ensureStubCreated` for every id in the four lists first (stub rule: allowed in every share mode), then enqueues the batch. Removed ids are not stubbed.
- The scraped account itself must pass `mayPushAccount`, otherwise no batch is written.
- **Order matters:** stub creates are enqueued before the batch, and the account's create before its sets. The push worker sends rows in `id` order, so outbox order is send order.

### Choke point — `server/social-account-history.ts`
Add `"centrifuge"` to the `ChangeSource` union (sub-plan 20 writes pulled changes with it). Add `origin?: "local" | "remote"`, `tx?: DbExec` and `skipCommit?: boolean` to the input of each function below. The pull worker passes `origin: "remote"`. Read PRM's code closely: these functions already know `before` and `after`.

| Function | Builds |
|---|---|
| `applySnapshot(snap)` | 1. If the account is new to Centrifuge: `ensureAccountCreated`. 2. Profile fields that changed → `enqueueAccountChanges` (with the image op if `snap.profile.image` is a stored change). Include `followers_count` / `following_count` (computed from edges after the change) and `reported_*` when they changed. 3. Follower/following changes → `enqueueFollowBatch` with the delta this function already computes. **Respect `captureScope`**: a scope that didn't cover a list sends no removes for it (PRM already does this for its own delta; reuse it). 4. `batchId` = the history row's `batchId`. |
| `recordAccountProfileChanges` | `enqueueAccountChanges` for the fields it changed. |
| `recordProfileImageChange` | `enqueueAccountChanges` with `extraOps: [imageMediaOp(...)]` and no field changes. Skip if the outcome has no `sha256` (unchanged picture). |
| `recordPostsCapture` | Nothing (posts are sub-plan 22). |

The history row this function writes gets `origin = origin`. For local rows `commit_hash` stays null; the push worker fills it (see **Push worker**, step 6).

**Banned imports:** at the very top of `applySnapshot` and `recordAccountProfileChanges`, call `isBannedImport` (sub-plan 18 stub; 24 fills it) and return the unchanged row without writing anything when it says `banned`. This is the one place the check goes, so every importer is covered. Sub-plan 24 handles the username-takeover case inside `isBannedImport`.

### Writer audit
Find every write to a **shared** column of `social_accounts` (table in PLAN §15.2) that doesn't go through the choke point.
1. Run, in PRM:
   ```
   grep -rn "update(socialAccounts)\|insert(socialAccounts)" server --include=*.ts
   ```
2. For each hit, write a row in `docs/centrifuge-writer-audit.md`: file:line, which columns, shared or local-only, and what you did.
3. For each hit that writes a shared column, do one of:
   - **Route it:** replace the direct write with a call to `recordAccountProfileChanges` (or `applySnapshot` if it touches follows).
   - **Wrap it:** keep the write and, in the same transaction, call `enqueueAccountChanges` with the before/after values. Use this when routing would change PRM's behaviour (for example, the function writes the history row differently).
4. **Inserts** of new accounts (the "stub creator" in `storage.ts` / `tracking.ts` / `instagram-identity.ts` that makes neighbour accounts): after the insert, call `ensureStubCreated` for stubs or `ensureAccountCreated` for full accounts. Before the insert, call `isBannedImport`; if banned, return the shell id instead of inserting (sub-plan 18's stub returns not-banned, so this is safe now).
5. `sentNotes` writers: build `sentNotesUpsertOp` with only the notes that were added or changed.
6. `instagram-identity.ts` `followRename` / `claimInstagramUserId`: these change `username` / `instagramUserId`. Route through `enqueueAccountChanges`.

Known writers to check (PLAN §15.3): `storage.ts`, `tracking.ts`, `task-worker.ts`, `instagram-identity.ts`, `routes/stories.ts`, `routes/tracking.ts`. Writers that only touch local-only columns (interest level, scan times, banned actions, `isStarred`, `aiBackendNotes`) get a row in the audit marked "local-only, no change".

**Don't touch** post, story, highlight, comment, tag or seen-by writers. List them in the audit under "for sub-plan 22".

### `media-upload.ts`
```ts
export async function uploadOriginal(p: { buffer: Buffer; mime: string; width: number; height: number;
  quality: "lq" | "hq"; replaces?: string }): Promise<{ sha256: string; key: string } | null>;
```
1. `sha256` = `createHash("sha256").update(buffer).digest("hex")` from `node:crypto` (the **original** bytes, never a resized copy).
2. `POST /v1/media/upload-intent` with `UploadIntentRequest`.
3. `exists` → return `{ sha256, key: mediaKeyFor(sha256, mime) }`. Write `mediaKeyFor` in this file with exactly sub-plan 9's rule: `` `media/${sha256.slice(0,2)}/${sha256}.${ext}` `` where ext is `jpg`/`png`/`webp`/`gif`/`mp4`/`bin` from the mime (copy sub-plan 9's `extFor` table).
4. `skip` (lower-quality) → return `{ sha256, key: mediaKeyFor(...) }` the same way: the commit still records that this instance saw the picture.
5. `upload` → `PUT` the bytes to `url` with exactly `headers`, then return `{ sha256, key }`.
6. Any failure → throw. The caller (image pipeline) logs and leaves the commit unqueued; the next scrape tries again.

Call it from `storeProfileImage` in `profile-image.ts` **only when Centrifuge is enabled and the account may be pushed**. HQ = the existing `isHqImage` / `tierOf` result. `replaces` = the previous `image_sha256` when the outcome is `improved` (same picture, better copy). Set `social_accounts.image_sha256` and `image_quality` in the same update PRM already does.

Old profile pictures in PRM-S3 are uploaded by the bootstrap (sub-plan 26), not here.

### `push-worker.ts`
```ts
export function startPushWorker(): void;             // setInterval(pushIntervalMs) + wakes from pushNow()
export async function pushNow(): Promise<void>;      // runs one cycle now (tests and bootstrap call it); never runs two cycles at once
export async function pushEditNow(draft: CommitDraft): Promise<PushResult>;   // edits only, see Edits
export async function retryFailed(): Promise<number>; // moves 'failed' rows back to 'pending' (Settings button, sub-plan 21)
```
One cycle:
1. If disabled or no handshake: return.
2. Select up to **500** (B18) `pending` rows ordered by `id`, `kind <> 'edit'`.
3. For each row, in order, turn the draft into an `UnsignedCommit`:
   - `entityId`: map `localEntityId` with `cfAccountId` / `cfPostId` / … (by `entityType`). For `analysis`, the draft already has the right id (sub-plan 23).
   - `parentHash`:
     - create drafts → `null`;
     - `follow_batch` and `analysis` → the entity's last known hash or null (the server ignores it for observations, but send the best one);
     - other observations → the account's (or post's) `head_commit_hash`, **or** the hash of an earlier commit for the same entity in this same batch (keep a `Map<entityKey, hash>` while building).
   - `authorInstance` = config uuid, `createdAt` = now. Remove `localEntityId`, `expectedParentHash`, `isCreate`.
   - `signCommit(unsigned, privateKey)`.
4. `POST /v1/commits` with all of them.
5. For each result, in the same order, in **one transaction per row**:

| Result | Do |
|---|---|
| `accepted` | outbox row `sent`, `result` = the result. Set the entity's `head_commit_hash = hash`. If it was a create: set `centrifuge_id = result.entityId`. Set `last_updated_by_instance` / `_nickname` to self. |
| `duplicate` | Same as accepted (it was sent before and the response got lost). |
| `redirected` | `sent`. The account was merged on Centrifuge. Don't change local heads; the pull worker brings the merge. |
| `exists` (B7) | Another instance created this account (or post) first. Set `centrifuge_id = existingId` on the local row. Then `GET /v1/accounts/:existingId` (or the post) and set `head_commit_hash` from the snapshot. **Re-queue** the rest of this entity's work: mark this row `sent` and leave later rows for the same entity pending (they'll be re-signed next cycle with the new id and head). Stop processing this batch after this row (`break`), because later commits in the batch were signed with the wrong id. Subscribe to the existing id (`subscribeAccounts`, sub-plan 20). |
| `conflict` | Only edits get this, and edits don't go through the worker. If one does, mark `conflict` with the result and log. |
| `rejected` | `failed`, `attempts += 1`, `last_error = code: message`. If code is `unknown_parent`: refresh the head from `GET /v1/accounts/:id` and put the row back to `pending` (max 3 attempts). If `share_mode`: `failed`, no retry. Log every rejection. |

6. For accepted local account commits, fill `social_account_history.commit_hash` of the history row the commit came from: store the history row id in the draft as `historyId` (strip before signing) and update that row.
7. On HTTP failure (`CentrifugeUnreachableError` or 5xx): leave rows `pending`, `noteSyncFailure("push", message)`, back off (double the interval up to 10 minutes). On success: `noteSyncSuccess("push")`.
8. After an `exists` break, or when 500 rows were sent, run another cycle straight away.

**Before signing a row whose entity has an `exists` adoption in the same cycle**, rebuild it. Simplest rule: build all rows first, and if any result is `exists`, everything after it in the batch is unsent and stays `pending` (the server processed them, though, so they'll come back `duplicate`, `conflict` or `exists` next time; that's fine, because the hash changes with the new id and they get resent). Write a test for this.

### Edits — `pushEditNow`
Edits (PLAN §7.2) must chain onto the head the user saw. They don't wait in the outbox.
```ts
export async function pushEditNow(draft: CommitDraft): Promise<PushResult>;
```
1. Build the commit like the worker, with `parentHash = draft.expectedParentHash`.
2. Make sure every earlier `pending` row for the same entity is sent first (call `pushNow()` and check), so the head is current.
3. `POST /v1/commits` with one commit.
4. `accepted` → update head, return the result. `conflict` → return it (the route turns it into 409). Anything else → return it; the route turns it into 502.
5. When Centrifuge is unreachable: throw `CentrifugeUnreachableError`. The route returns 503 `centrifuge_unreachable` and **doesn't** apply the edit locally.

The account PATCH route in `routes/social-media.ts` (find it with `grep -n "patch(\"/api/social-accounts/:id\"" server/routes/social-media.ts`):
- When the body changes `typeId`, `nickname` or `username`, and Centrifuge is enabled, and the account is on Centrifuge (`isOnCentrifuge`):
  1. Read `expectedHeadHash` from the request body (the UI sends what it loaded; sub-plan 25 adds it). Missing → use the current `head_commit_hash`.
  2. `pushEditNow` with the set ops for those fields and `source: "manual"`.
  3. `conflict` → respond `409 { code: "centrifuge_conflict", head: result.head }` and don't save.
  4. `accepted` → save locally as today (with `origin: "remote"` style suppression so no second commit is built: pass `skipCommit: true` to `recordAccountProfileChanges`, add that option).
- Otherwise behave exactly as today (local-only fields, or Centrifuge off, or account not yet on Centrifuge → normal outbox path).

Merges are edits too. Sub-plan 20 builds the merge draft and calls `pushEditNow`.

## Tests
All against sub-plan 18's fake Centrifuge and the test database.
- **commit-builder** (pure):
  - create draft has every non-null shared field and passes `validateCommitShape`;
  - set draft has only changed fields, with correct `from`/`to`, and `null` for nothing changed;
  - local-only fields (`interestLevel`, `isStarred`, `aiBackendNotes`, `ownerUuid`) never appear;
  - `joinedAt` becomes an ISO string, `typeId` becomes a slug;
  - stub draft passes sub-plan 8's stub rule (only the four fields).
- **share.ts:** each mode × `is_private` true/false/null × toggle; merged/banned/parked → false.
- **Choke point:**
  - `applySnapshot` on a new public account → outbox has create, then a follow batch with stub creates before it, in that order;
  - a profile-only scope sends no removes;
  - an unchanged second snapshot adds no account set commit;
  - `origin: "remote"` writes the history row with `origin='remote'` and **no** outbox row;
  - Centrifuge disabled → no outbox rows and the PRM result is identical to before (compare the returned history row with a run where the module is disabled);
  - the outbox row and the history row roll back together when the transaction throws.
- **Writer audit:** one test per routed writer showing an outbox row appears. `docs/centrifuge-writer-audit.md` exists with every grep hit.
- **media-upload:** `upload` → bytes land in `fake.media` under the right sha256; `exists` → no PUT; the image op carries `quality: "hq"` for a 640 px image and `replaces` on `improved`.
- **Push worker:**
  - 3 commits for one new account → all `accepted`, `head_commit_hash` = the last hash, `centrifuge_id` set, history rows have `commit_hash`;
  - parentHash chains inside one batch (the fake verifies);
  - `exists` → `centrifuge_id` = existingId, later rows for that account resent next cycle with the new id and accepted;
  - `rejected unknown_parent` → head refreshed and retried; `share_mode` → `failed`;
  - server down → rows stay pending, back-off grows, `noteSyncFailure` called; up again → sent and `noteSyncSuccess`;
  - 1200 pending rows → three requests of 500, 500, 200;
  - two `pushNow()` calls at once → one cycle runs.
- **Edits:** PATCH nickname with the right head → 200 and pushed; with a stale head (script `conflict`) → 409 with the head and nothing saved locally; Centrifuge down → 503 and nothing saved; Centrifuge off → saved as today.

## Done when
- [ ] Every test above passes, plus `npm run check`.
- [ ] `docs/centrifuge-writer-audit.md` lists every grep hit with its decision.
- [ ] With Centrifuge off, `npm test` shows no outbox rows in any test that doesn't enable it.
- [ ] The report lists any shared-column writer you could not route, and why.
