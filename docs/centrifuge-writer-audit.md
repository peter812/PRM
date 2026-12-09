# Centrifuge writer audit (sub-plan 19)

Every place in `server/` that writes a `social_accounts` row, and how its change reaches Centrifuge.
Shared columns are the ones in `ACCOUNT_FIELDS` (`server/centrifuge/fields-map.ts`), plus `sentNotes`
(B11) and the image (media op). Everything else on the row is local-only.

All hooks are no-ops when `CENTRIFUGE_ENABLED` isn't `true`, and none of them change what PRM writes.

## Choke point (commits built inside `server/social-account-history.ts`)

| Writer | Path |
|---|---|
| `applySnapshot` | Profile and counts as one account commit, then one `follow_batch`. Includes the ban check. |
| `recordAccountProfileChanges` | Account commit for the shared fields the caller changed. Takes `skipCommit` for pushed edits. |
| `recordProfileImageChange` | Media op when the outcome carries the original's sha256 and key. |
| `routes/social-media.ts` account PATCH (both handlers) | Type, nickname or username change on an account already on Centrifuge → `pushAccountEdit` (`server/centrifuge/account-edit.ts`): 409 on conflict, 503 when unreachable, 502 when rejected. Nothing is saved in those cases. Otherwise it records through the choke point as before. |
| `routes/account-issues.ts:54` | Updates, then `recordAccountProfileChanges`. Covered. |
| `instagram-identity.ts` `followRename` | Updates, then `journalRename` → `recordAccountProfileChanges`. Covered. |
| `account-merge.ts`, `routes/tracking.ts`, `task-worker.ts` (callers of `applySnapshot` / `recordProfileImageChange`) | Covered. |

## Hooked writers (`server/centrifuge/writers.ts`)

| Writer | Columns | Hook | Source |
|---|---|---|---|
| `storage.ts` `createSocialAccount` | new row | `afterAccountInsert` (create commit if the share mode allows; ban check) | `manual` |
| `storage.ts` `createSocialAccountWithId` | new row | `afterAccountInsert` | `manual` |
| `instagram-identity.ts` `claimInstagramUserId` | `instagramUserId` | `afterAccountUpdate` | `extension` |
| `instagram-identity.ts` `findInstagramAccount` | `instagramUserId` | `afterAccountUpdate` | `extension` |
| `routes/stories.ts` inbox notes | `sentNotes` (and new row) | `afterSentNotesChange` in the same transaction. The upsert also queues the account's create. | `prm-stories` |
| `routes/tracking.ts` profile section | `reportedPostsCount`, `isPrivate` | `afterAccountUpdateById` | `prm-stories` |
| `routes/tracking.ts` scan result, private | `isPrivate` | `afterAccountUpdateById` | `prm-stories` |
| `routes/tracking.ts` job result, private | `isPrivate` | `afterAccountUpdateById` | `prm-stories` |
| `task-worker.ts` legacy XML profile versions | `nickname`, `bio`, `accountUrl` | `afterAccountUpdate` | `xml-import` |
| `task-worker.ts` `processImportInstagram` | `nickname` | `afterAccountUpdateById` | `xml-import` |
| `task-worker.ts` `importOneDmThread` | `nickname`, `accountUrl` | `afterAccountUpdateById` | `xml-import` |

DECISION: a new account that the share mode doesn't allow is not pushed as a stub when it's created.
It goes up as a stub only when a follow batch names it (`ensureStubsCreated`).

DECISION: hooks that run outside the caller's transaction use their own. There's a small window
where the row is saved and the commit isn't; the next change to that field, or bootstrap
(sub-plan 26), covers it.

## Not hooked: gaps to close later

| Writer | Why it's left | Who closes it |
|---|---|---|
| `routes/social-media.ts:518` backup restore of profile fields | Sub-plan 19 may only edit the account PATCH handler in this file. | Bootstrap (`enqueueFullAccount`, sub-plan 26) re-sends restored accounts. |
| `routes/social-media.ts:637` account create route | Goes through `storage.createSocialAccount`, which is hooked. | Covered. |
| `face-review.ts:455` account insert | Not in sub-plan 19's file list. Username, type and URL only. | First follow batch or snapshot of the account; sub-plan 26. |
| `task-worker.ts:4530` bulk insert of scraped neighbours | These rows are the follow-batch neighbours. `applySnapshot` stubs them in the same run. | Covered by `ensureStubsCreated`. |
| `account-merge.ts:262` survivor's `sentNotes` | Merges are sub-plan 20. The merge commit carries the result. | Sub-plan 20. |

## Local-only writers (no commit)

| Writer | Columns |
|---|---|
| `banned-actions.ts:68`, `:108` | `bannedActions`, AI summary columns |
| `recognition.ts` (442, 479, 521, 948, 1030) | `personfaceUuid`, `noFace` |
| `routes/ai-vector.ts:2955` | `vectorSyncedAt` |
| `routes/people-groups.ts:1721` | `groupId` |
| `routes/social-media.ts:1595` | `ownerUuid` |
| `routes/stories.ts:327` | `lastScrapedAt` |
| `routes/summaries.ts:424`, `summary-queue.ts` (704, 711, 721, 855, 975) | AI summary and backend-notes columns. Analysis is local only. |
| `routes/tracking.ts:884` | `scanDueAt` |
| `storage.ts:1491`, `:6299` | `ownerUuid`, `personfaceUuid` |
| `storage.ts:2685`, `:6041` | `imageUrl`, `externalImageUrl` (PRM's own storage URLs) |
| `task-worker.ts:3574` | `isHqImage`. The image's quality goes up with its media op. |
| `task-worker.ts:4416` | `externalImageUrl` |
| `tracking.ts` (86, 165, 170, 184, 312) | Interest level, cadence, due and checked dates |

## Posts, stories and highlights (sub-plan 22)

Each writer below queues its commit inside the same transaction as the write. The functions are in
`server/centrifuge/post-commits.ts`.

| Writer | What it writes | Hook |
|---|---|---|
| `routes/tracking.ts` `applyPost`, existing post | Shared post fields, comments | `loadPostState` before, then `enqueuePostChanges` |
| `routes/tracking.ts` `applyPost`, new post | Post row, slides, comments | `uploadPostMedia` before the transaction, then `enqueuePostChanges(before: null, media)`. The poster is checked with `isBannedImport` first (D44). |
| `routes/tracking.ts` `linkTagged` | Tag links added | `withPostChanges` |
| `routes/tracking.ts` `applyTaggedSection` | Tag links marked removed | `withPostChanges` |
| `routes/tracking.ts` `applyPostsSection` | `isDeleted` flags | `withPostChanges` |
| `routes/tracking.ts` `upsertHighlight` | Highlight title and memberships | `loadHighlightState` before, then `enqueueHighlightChanges` |
| `routes/tracking.ts` `applyHighlightsSection` | Deleted sets and their memberships | `withHighlightChanges` (a deleted set goes up as `items: []`) |
| `routes/stories.ts` `ingestStoryItem` | Story post and its frame | `uploadPostMedia`, then `enqueuePostChanges(before: null, media)`. The poster is checked with `isBannedImport` first (D44). |
| `routes/stories.ts` seen-by handler | `seenBy` | `loadPostState` before, then `enqueuePostChanges` |
| `storage.ts` `createPost` | Post row | `enqueuePostChanges(before: null)` |
| `storage.ts` `updatePost` | Post row | `loadPostState` before, then `enqueuePostChanges` |
| Pulled commits and snapshots | Everything above | `posts-apply.ts`. Pulled changes are never queued back. |

### Not hooked: gaps to close later

| Writer | Why it's left | Who closes it |
|---|---|---|
| `routes/social-media.ts` bulk delete (`isDeleted: true`) | Not on sub-plan 22's file list. | A follow-up should wrap it in `withPostChanges`. Until then, the next capture of the post, or bootstrap (sub-plan 26), sends the flag. |
| `storage.ts` `deletePost` (hard delete) | The protocol has no post delete. | No commit: the post stays on Centrifuge. |
| `storage.ts` storage-URL rewrite of `content`/`videoUrl`, and clearing Instagram CDN `content` | PRM's own storage URLs. Slides go up as media ops. | Local only. |
| `storage.ts` duplicate-account merge, `account-merge.ts` post moves | Merges are sub-plan 20. The merge commit carries the result. | Sub-plan 20. |
| `routes/tracking.ts` highlight color PATCH | `color` is local only. | Local only. |
| `recognition.ts`, `summaries.ts`, `summary-queue.ts`, `banned-actions.ts`, `ai-vector.ts` | Transcripts, AI summaries, `faceIds` and `vectorSyncedAt` | Local only; analysis is not shared through Centrifuge. |
