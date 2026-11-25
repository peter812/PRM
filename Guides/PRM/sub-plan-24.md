# Sub-plan 24 — PRM local bans

| | |
|---|---|
| Wave | P2 |
| Repo | `C:\Repos\PRM` |
| Needs | 19, 20, 21 (merged into PRM) |
| Blocks | 26 |
| PLAN.md | §15.2 (`centrifuge_blocklist`, `banned_at`), §15.5 (Ban UI), §15.7 (all), §15.8 (ban Events), D42–D45, D48–D54, K6 |

## Goal
A user can **ban** an account. A ban:
- writes a `centrifuge_blocklist` row (`reason: "banned"`);
- removes all of the account's local data, but keeps a hidden **shell** row (identity only, `banned_at` set);
- blocks every later import of that account (19's choke point calls your `isBannedImport`);
- makes the pull worker skip its commits (20 already checks `isBlocked`);
- **never leaves this PRM**.

**Unban** reverses it and pulls the account straight back from Centrifuge (D49).

You fill sub-plan 18's `bans-guard.ts` stub and the stubs 21 left for you (`bans-routes.ts`, `banned-accounts-section.tsx`, `ban-account-dialog.tsx`), and add the Ban action and dialog.

## Read first
- `split-plan.md`: R1–R7
- `PLAN.md` §15.7 (read every bullet), §15.8 rows `centrifuge_ban_username_released` and `centrifuge_banned_account_merged`, §15.5 Ban bullets, D42–D54
- `sub-plan-18.md`: the `bans-guard.ts` stub signatures (**keep them**), `centrifuge_blocklist` and `banned_at` schema, `visibleAccount` (already hides `banned_at` rows), `cf-events.ts` (`raiseUsernameReleasedEvent`)
- `sub-plan-19.md`: the choke point and stub-creator `isBannedImport` calls, `mayPushAccount` (false for banned)
- `sub-plan-20.md`: `blocklist.ts` (`isBlocked`), `match.ts` (`resolveReference` returns the shell for banned), `subscriptions.ts` (`trackLocally`, `unsubscribeAccounts`), the merge step for a banned account (`raiseBannedMergedEvent`)
- `sub-plan-21.md`: `centrifuge-client.ts` (calls `isBannedCentrifugeId` per row), `routes/centrifuge.ts` (calls `registerBanRoutes`), the settings page placeholder
- In PRM: `server/storage.ts` `deleteSocialAccount` (~3766) and `deleteAllSocialAccounts` (~3779, its `deleteMedia` branch shows how photos and S3 files are removed), `shared/schema.ts` (every table with a `social_account_id` / `socialAccountId` column: `grep -n "socialAccountId\|social_account_id" shared/schema.ts`), `client/src/pages/social-account-profile.tsx` (its `DropdownMenu` and `AlertDialog` use), `server/events.ts`

## You own
- `server/centrifuge/bans-guard.ts` (replace stub bodies; keep signatures)
- new `server/centrifuge/bans.ts`
- `server/centrifuge/bans-routes.ts` (replace 21's stub)
- `client/src/components/centrifuge/banned-accounts-section.tsx` (replace 21's stub)
- `client/src/components/centrifuge/ban-account-dialog.tsx` (replace 21's stub; keep its props)
- `test/centrifuge/bans/**`

## Shared files you may edit
| File | Change |
|---|---|
| `client/src/pages/social-account-profile.tsx` | One `DropdownMenuItem` "Ban account…" in the existing account actions menu, opening `<BanAccountDialog>`. Shown only when `useCentrifugeStatus().data?.enabled`. Nothing else. |
| `server/centrifuge/centrifuge-client.ts` | Only if you add `isBannedCentrifugeIds` (batch, below): swap the per-row loop for one batch call. Nothing else. |
| `client/src/lib/centrifuge.ts` | Add `useBanAccount()`, `useUnbanAccount()`, `useBannedAccounts()` hooks at the end of the file. |
| Remote result rows in sub-plan 25's UI | **Not yours.** 25 renders `<BanAccountDialog>` on Centrifuge result rows; you export it with the props below. |

## Rules
- **Bans are never sent.** Nothing in this sub-plan calls `cfRequest` or `centrifugeClient`, except `trackLocally` on unban (which is an ordinary snapshot pull that every Track locally does). Tests check that a ban produces **zero** requests to the fake.
- **Stable id only (D52).** A ban needs `instagramUserId` (for Instagram) or the platform's user id (the same column for other types). If it's empty, the route returns `400 { code: "needs_platform_id" }` and the UI shows the action disabled with the text "Needs a platform id".
- Bans work when Centrifuge is **off** too (they're local), but the UI only offers them when it's on (PLAN §15.5). `isBannedImport` checks the table either way; that keeps imports blocked if Centrifuge is turned off later.
- Every ban, unban and strip runs in **one transaction**, except S3 deletes, which run after commit (an S3 failure is logged, not rolled back).

## Files

### `server/centrifuge/bans.ts`
```ts
export interface BanTarget {
  localAccountId?: string;          // a local account
  centrifugeId?: string;            // a Centrifuge result row (no local account yet)
  typeId: string; platformUserId: string; username: string | null;
}
export async function banAccount(t: BanTarget): Promise<{ shellId: string; blocklistId: string; removed: RemovedCounts }>;
export async function unbanAccount(blocklistId: string): Promise<{ localId: string; pulled: boolean }>;
export async function listBans(): Promise<Array<{ blocklistId: string; shellId: string | null; centrifugeId: string | null; typeId: string; platformUserId: string | null; username: string | null; createdAt: string }>>;
export interface RemovedCounts { posts: number; highlights: number; photos: number; faces: number; history: number; files: number }
```

**`banAccount`:**
1. Validate D52 (see Rules). If a `banned` row already exists for `(typeId, platformUserId)` → return it (idempotent).
2. Find the local row: `localAccountId`, else match by `centrifuge_id`, else `(typeId, instagramUserId)`. No row → insert a **shell** directly: `{ typeId, username, instagramUserId: platformUserId, centrifugeId, isSimple: true, bannedAt: now }`.
3. Existing row → `stripAccountForBan(tx, id)`.
4. Insert `centrifuge_blocklist { centrifuge_id, account_id: shellId, type_id, platform_user_id, username, reason: "banned" }`.
5. If a `deleted` blocklist row exists for the same `centrifuge_id`, delete it (banned wins).
6. After commit: `unsubscribeAccounts([centrifugeId])` when it has one (20; this is just "stop sending me its commits", and carries no ban information); delete S3 objects collected by the strip.

**`stripAccountForBan(tx, id)`** (D43; not exported outside `bans.ts` except for tests):
- **Delete:** the account's posts, stories and reels (`socialAccountPosts` where `socialAccountId = id`; tags, comments and memberships cascade), its highlights, its `photos` and their `faces`, its `socialAccountHistory`, `socialProfileVersions`, `socialNetworkChanges` (where `socialAccountId = id`), `socialAccountDailyStats`, `historical_account_summaries`, its `centrifuge_outbox` rows that are still pending, `centrifuge_media_jobs` for it, and its `centrifuge_analysis_history` rows (target `account:<cfId>`).
  - Find **every** table with a column pointing at `social_accounts.id` (grep, see Read first) and decide for each one, in a table in your report, whether it's the account's own data (delete) or another account's reference (keep). `people.social_account_uuids`: remove the id (same SQL as `deleteSocialAccount`). Vectors: call `removeAccountPostVectorsInBackground(id)` after commit, like `deleteSocialAccount` does.
- **Keep (D44):** `socialFollows` rows (both directions). `// DECISION:` an edge is both the banned account's own list entry and another account's list entry; PLAN says other accounts' lists keep their entries, so all edges stay and the UI hides the shell (it's already hidden via `visibleAccount`). Also keep tags on **other** accounts' posts, `coauthorAccountIds` on other posts, `seenBy` on other posts, and mentions.
- **Clear** every column on the row except: `id`, `typeId`, `username`, `instagramUserId`, `centrifugeId`, `createdAt`. Set `bannedAt = now`, `isSimple = true`, `headCommitHash = null`, `centrifugeSubscribed = false`, `shareToCentrifuge = false`. Local-only fields (`ownerUuid`, `groupId`, `interestLevel`, `isStarred`, `bannedActions`, `aiBackendNotes`, …) are cleared too. Leave columns that are `not null` without a default at their default value; list them in the report.
- Collect S3 keys of the removed photos and old profile images (same way `deleteAllSocialAccounts` does with `deleteMedia: true`) and return them.

**`unbanAccount(blocklistId)`** (D49):
1. In a transaction: delete the blocklist row; set `banned_at = null` on the shell.
2. After commit, if Centrifuge is on and the shell has a `centrifuge_id`: `trackLocally(centrifugeId)` (20). This subscribes, applies the snapshot, back-fills posts and highlights, and queues media. `pulled: true`.
3. If Centrifuge is off, or `trackLocally` gets a 404 → the shell stays a normal stub (`isSimple: true`), `pulled: false`. It fills in on the next import.
4. References (follows, tags, seen-by) light back up by themselves because they point at the same row.

### `server/centrifuge/bans-guard.ts`
Keep the stub signatures exactly:
```ts
export async function isBannedImport(p: { typeId: string | null; platformUserId: string | null; username: string | null }): Promise<{ banned: false } | { banned: true; shellId: string }>;
export async function isBannedCentrifugeId(centrifugeId: string): Promise<boolean>;
```
Add (new export):
```ts
export async function isBannedCentrifugeIds(ids: string[]): Promise<Set<string>>;   // one query
```

**`isBannedImport` matching (§15.7 "Matching", D48):**
1. `typeId` null → `{ banned: false }`.
2. `platformUserId` given:
   - a `banned` row with `(type_id, platform_user_id)` → banned, `shellId = account_id`.
   - else, a `banned` row with `(type_id, lower(username) = lower(p.username))` and a **different, non-null** `platform_user_id` → **username takeover (D48)**:
     - set `username = null` on that blocklist row **and** on its shell;
     - the new account doesn't exist yet (the import is about to create it), and `raiseUsernameReleasedEvent({ username, bannedAccountId, newAccountId })` (18) needs its id. So call `scheduleTakeoverEvent({ username, bannedAccountId: row.account_id, typeId, platformUserId })` (a function in `bans-guard.ts`). It runs **after** the current call returns (`setTimeout`, 1 s), looks the new account up by `(typeId, instagramUserId = platformUserId)`, and raises the Event with its id. Retry up to 5 times, 1 s apart; if it's still missing, log a warning and raise nothing. `// DECISION:` comment.
     - return `{ banned: false }`.
   - else `{ banned: false }`.
3. No `platformUserId`, only a username → match `(type_id, lower(username))` on `banned` rows → banned / not banned.
4. Cache: none. It's one indexed query. Add an index `(type_id, platform_user_id)` and `(type_id, lower(username))` on `centrifuge_blocklist` **only if** 18 didn't. If you need one, ask in your report; don't edit `shared/schema.ts` yourself (it's 18's).

`isBannedCentrifugeId(id)`: a `banned` row with `centrifuge_id = id`.

### `server/centrifuge/bans-routes.ts`
```ts
export function registerBanRoutes(app: Express): void;
```
| Route | Body / result |
|---|---|
| `POST /api/centrifuge/bans` | `{ localAccountId } \| { centrifugeId, typeSlug, platformUserId, username }` → `banAccount` → `{ shellId, blocklistId, removed }`. 400 `needs_platform_id`. |
| `DELETE /api/centrifuge/bans/:blocklistId` | → `unbanAccount` → `{ localId, pulled }` |
| `GET /api/centrifuge/bans` | → `listBans()` |
| `GET /api/centrifuge/bans/preview/:localAccountId` | → the counts `stripAccountForBan` **would** remove (run the same selects with `count(*)`, no deletes) for the dialog |

All with `requireAuth`. These routes work even when Centrifuge is disabled (bans are local), so register them **before** 21's disabled check, or exempt the `/bans` prefix in it. 21's file has the hook line. If the disabled check comes first, edit that one condition and mention it in the report.

### `client/src/components/centrifuge/ban-account-dialog.tsx`
```tsx
export function BanAccountDialog(props: {
  open: boolean; onOpenChange: (o: boolean) => void;
  target: { localAccountId: string } | { centrifugeId: string; typeSlug: string; platformUserId: string | null; username: string | null };
  onBanned?: () => void;
}): JSX.Element;
```
- `AlertDialog` titled "Ban @username?".
- Body text: "This removes the account's posts, stories, highlights, images, faces, history and analysis **from this PRM**. Nothing changes on Centrifuge, and nobody else is told. Other accounts' follower lists, tags and mentions of it are kept but hidden. Future imports of this account are ignored."
- For a local account, show the preview counts.
- No platform id → the confirm button is disabled with "Needs a platform id".
- Confirm → `useBanAccount`, toast, invalidate `["/api/social-accounts"]` and `["/api/centrifuge"]` queries, call `onBanned`. On the profile page, navigate back to the accounts list after a ban (the account is now hidden).

### `client/src/components/centrifuge/banned-accounts-section.tsx`
A `Card` "Banned accounts": a table of username (or "(name released)" when null), type, platform id, banned date, and an **Unban** button per row. Unban → confirm ("This pulls the account back from Centrifuge") → toast with "Pulled from Centrifuge" or "Unbanned; it will fill in on the next import". Empty state: "No banned accounts."

## Tests
`test/centrifuge/bans/` (test DB + fake):
- **ban a local account** with posts, photos, faces, history, an outbox row and follow edges: afterwards the row is a shell (only identity columns, `banned_at` set), all its own rows are gone, follow edges and another account's tag/co-author/seen-by of it are still there, the pending outbox row is gone, and **the fake received no request except an unsubscribe**.
- **ban a remote-only account** (no local row): a shell is created; the blocklist row is written.
- **D52:** no platform id → 400, nothing written.
- **import blocking:** after a ban, `applySnapshot` for that PK writes nothing; the stub creator returns the shell id; a username-only import of the banned name is blocked.
- **D48 takeover:** an import with the banned username and a different PK goes through; the blocklist row and shell lose the username; one `centrifuge_ban_username_released` Event exists; after the import, it lists both account ids; the original PK is still banned.
- **pull skip:** a remote commit for the banned account is skipped (20's check, now with a real ban); a remote follow batch of another account that references it is applied and points at the shell.
- **filter:** `isBannedCentrifugeIds` returns exactly the banned ids; 21's client K6 test still passes with the real guard.
- **unban:** blocklist row gone, `banned_at` null, `trackLocally` called, the account fills in from the fake's snapshot; with the fake returning 404, the shell becomes a stub.
- **idempotent:** banning twice returns the same ids.
- **Centrifuge off:** ban and unban still work, and `isBannedImport` still blocks.

Client: check the dialog and settings section by hand; put screenshot paths in your report.

## Done when
- [ ] Tests pass. `npm run check` and `npm run build` pass.
- [ ] `bans-guard.ts` signatures unchanged (plus the new batch function).
- [ ] Your report has the table of every `social_accounts` foreign key with "delete" or "keep" and why.
- [ ] A ban makes no data-port request except `DELETE /v1/subscriptions`.
