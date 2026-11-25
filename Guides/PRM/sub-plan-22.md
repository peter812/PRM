# Sub-plan 22 — PRM posts, stories and highlights sync

| | |
|---|---|
| Wave | P2 |
| Repo | `C:\Repos\PRM` |
| Needs | 19, 20 (merged into PRM) |
| Blocks | 26 |
| PLAN.md | §7.1, §7.2, §15.2 "Post data", §15.3 (writer audit), §15.4, §16 phase 8 |

## Goal
Posts, stories, reels, their comments, tags, co-authors, mentions, seen-by, media and highlights go to Centrifuge (push) and come back from it (pull), through the same outbox and pull worker that 19 and 20 built for accounts.

You add **three** things:
1. Push: change detection and drafts for post and highlight writers (`post-commits.ts`).
2. Pull: the bodies of the `posts-apply.ts` stubs from sub-plan 18.
3. Edits to the post/story/highlight writers that sub-plan 19's audit listed "for sub-plan 22".

## Read first
- `split-plan.md`: R1–R7, B8, B9, B11, B18
- `PLAN.md` §7.1, §7.2, §15.2 (post data), §15.3, §15.7 (D44: banned accounts' own posts are dropped)
- `sub-plan-2.md`: `fields.ts` (`POST_SET_FIELDS`, `HIGHLIGHT_SET_FIELDS`, `ADD_REMOVE_FIELDS.post`, `UPSERT_FIELDS.post`, `MEDIA_FIELDS`), `SharedPost`, `SharedHighlight`, `PostsPageResponse`, `HighlightsResponse`
- `sub-plan-13.md` (Centrifuge side of post/highlight apply, so you know what the server does with each op)
- `sub-plan-18.md`: `fields-map.ts` (`POST_FIELDS`), `outbox.ts`, the `posts-apply.ts` stub signatures, `cf_field_observed_at` on posts
- `sub-plan-19.md`: `ids.ts` (`cfPostId`, `localPostId`, `cfHighlightId`, `localHighlightId`), `share.ts`, `media-upload.ts` (`uploadOriginal`), `account-commits.ts` (copy its style), and `docs/centrifuge-writer-audit.md` in PRM (the "for sub-plan 22" list)
- `sub-plan-20.md`: `match.ts` (`resolveReference`), `apply-account.ts` (copy the B9 logic), `media-jobs.ts`, the pull dispatch table
- In PRM: `shared/schema.ts` (`socialAccountPosts`, `socialAccountPostTags`, `instagramHighlights`, `instagramHighlightMemberships`, `socialPostComments`, `StorySeenBy`), `server/routes/tracking.ts` (lines ~60–210 comments and highlights, ~440–600 posts and tags), `server/routes/stories.ts` (~287 insert, ~474 seen-by), `server/storage.ts` (~5249 insert, ~5257 update), `server/social-account-history.ts` `recordPostsCapture`

## You own
- new `server/centrifuge/post-commits.ts`
- new `server/centrifuge/post-builder.ts` (pure)
- `server/centrifuge/posts-apply.ts` (replace the stub bodies; **keep the signatures exactly**)
- `test/centrifuge/posts/**`

## Shared files you may edit
| File | Change |
|---|---|
| `server/routes/tracking.ts`, `server/routes/stories.ts`, `server/storage.ts` | Only the post/story/comment/tag/highlight/seen-by write sites on the audit's "for sub-plan 22" list. Each gets one `await enqueuePostChanges(...)` / `enqueueHighlightChanges(...)` call **inside the same transaction** as the write. Where the write isn't in a transaction today, wrap the write and the enqueue in `db.transaction`. |
| `server/social-account-history.ts` | `recordPostsCapture`: add an optional last argument `opts?: { tx?: DbExec; skipCommit?: boolean }` (same pattern as 19). Nothing else. |
| `server/centrifuge/pull-worker.ts` | Only if the dispatch table doesn't already call `applyPostCommit` / `applyHighlightCommit` (20 should have wired them to the stubs). |
| `docs/centrifuge-writer-audit.md` | Tick off each "for sub-plan 22" line with the function you added. |

Don't touch the account writers or `account-commits.ts`. If you need something from them, import it.

## Rules
- **Share mode** decides whether a post is pushed: a post is pushed only if `await mayPushAccount(post.socialAccountId)` is true. Stories and highlights follow the same rule.
- **Banned (D44):** before enqueueing anything for a post, call `isBannedImport({ typeId, platformUserId, username })` for the **poster**. If banned, the writer must not write the post at all. Return early **before** the local insert, the same way 19 did for accounts. References to a banned account from other accounts' posts (tags, co-authors, seen-by, mentions) are kept. `resolveReference` already returns the shell.
- **Ids:** Centrifuge post ids come from `cfPostId(localId)`. A post's `account_id` is `cfAccountId(socialAccountId)`. Before the first post commit for an account, call `ensureAccountCreated` (19) so the account exists first. The outbox order (bigserial id) guarantees the account create goes out first.
- **One post = one entity.** Every change to a post is one commit for `entityType: "post"`. The first is a create (`parentHash: null`); later ones are observations.
- **B9:** stamp each changed post field into `social_account_posts.cf_field_observed_at` on push. On pull, apply a `set` only when the commit's `observedAt` is newer than the stamp for that field.
- **B11:** comments go as `upsert` on `comments`, keyed by `id` (the Centrifuge comment id = `uuidv5(postCfId + ":" + instagramCommentId)` with the protocol's namespace) and carrying `platform_comment_id`.
- **B18:** never put more than 500 commits in one enqueue loop. For a capture of 2000 posts, enqueue them all, but 19's push worker sends them in batches.

## Field mapping
Use `POST_FIELDS` from `fields-map.ts` for the `set` fields. Add-remove fields, upserts and media:

| PRM | Protocol op | How |
|---|---|---|
| `coauthorAccountIds` (local ids) | `add`/`remove` `coauthors` | diff old vs new; map each with `cfAccountId` (ensure stubs exist with `ensureStubCreated` first) |
| `socialAccountPostTags` rows with `removedSeenAt` null | `add`/`remove` `tags` | rows added → add; `removedSeenAt` set → remove |
| `mentionedAccounts` (JSON text of `{imageIndex, accounts}[]`) | `add`/`remove` `mentioned_accounts` | each entry encoded as the string `"<imageIndex>:<username>"`. `// DECISION:` the protocol stores strings as PRM sends them (sub-plan 3); this keeps the image index |
| `seenBy.viewers[]` | `add` `seen_by` | each viewer → `resolveReference({ typeId: instagram, platformUserId: v.pk, username: v.username })` → `cfAccountId`. Only `add` (viewers never leave). `liked`, `reply`, `viewerCount` and `capturedAt` stay local. `// DECISION:` the protocol's `seen_by` is a list of ids only; record this in your report so it can go into PLAN §14. |
| `socialPostComments` rows | `upsert` `comments` | rows `{ id, platform_comment_id, username, text, like_count, posted_at }` (posted_at ISO) for rows inserted or changed in this write |
| `content` image URLs, after upload | `media` `post_media` with `index` | the writer already downloads media to PRM-S3; after that, `uploadOriginal(bytes, mime)` (19) gives sha256/key. Write the sha256 into `media_sha256s[index]` on the post row and add the op. LQ/HQ from `isHqImage`, `replaces` = the old sha at that index when the new copy is HQ and the old one was LQ of the same picture (use whatever `profile-image.ts` uses to decide "same picture"; if posts have no such check, never set `replaces` and write a `// DECISION:`) |
| `faceIds`, `vectorId`, `aiSummary`, `videoTranscript` | — | not here (`faceIds` and `vectorId` are local; summaries/transcripts are analysis, sub-plan 23) |

Highlights (`instagramHighlights` + open `instagramHighlightMemberships`):

| PRM | Protocol |
|---|---|
| `socialAccountId` | `set account_id` (Centrifuge id) |
| `instagramId` | `set platform_highlight_id` |
| `title` | `set title` |
| open memberships ordered by `position` | `set items` = array of story pks (strings), in order |
| cover image (if PRM stores one; check `tracking.ts` ~187) | `media highlight_cover` |
| `color`, `firstSeenAt`, `lastSeenAt`, `deletedSeenAt` | local only |

## Files

### `server/centrifuge/post-builder.ts` (pure, no db)
```ts
export interface PostState {                     // what the builder compares
  fields: Partial<Record<(typeof POST_SET_FIELDS)[number], unknown>>;   // already converted with POST_FIELDS.toCf
  coauthors: string[]; tags: string[]; mentioned: string[]; seenBy: string[];   // Centrifuge ids / encoded strings
  comments: Array<{ id: string; platform_comment_id: string; username: string; text: string; like_count: number; posted_at: string | null }>;
  media: Array<{ index: number; sha256: string; key: string; mime: string; width: number; height: number; quality: "lq" | "hq"; replaces?: string }>;
}
export function diffPost(before: PostState | null, after: PostState): Op[];   // before null = create: every non-null field as set{from:null}
export function highlightOps(before: HighlightState | null, after: HighlightState): Op[];
export function encodeMention(imageIndex: number, username: string): string;
export function decodeMention(s: string): { imageIndex: number; username: string } | null;
export function commentCfId(postCfId: string, instagramCommentId: string): string;
```
- `diffPost` returns `[]` when nothing changed. Callers must not enqueue an empty commit.
- Order of ops in the array: `set` (in `POST_SET_FIELDS` order), `add`, `remove`, `upsert`, `media` (by index). Fixed order keeps tests stable.

### `server/centrifuge/post-commits.ts`
```ts
/** Reads the post (and its tags, comments) inside `tx`, builds `after`, diffs against `before`, enqueues one commit. */
export async function enqueuePostChanges(tx: DbExec, p: {
  postId: string; before: PostState | null; source: ChangeSource; observedAt: Date; batchId?: string;
}): Promise<void>;
export async function loadPostState(tx: DbExec, postId: string): Promise<PostState>;   // call this BEFORE the write to get `before`
export async function enqueueHighlightChanges(tx: DbExec, p: {
  highlightId: string; before: HighlightState | null; source: ChangeSource; observedAt: Date;
}): Promise<void>;
export async function loadHighlightState(tx: DbExec, highlightId: string): Promise<HighlightState>;
/** For bootstrap (26): one create commit with the whole post as it is now. */
export async function enqueueFullPost(tx: DbExec, postId: string, source: ChangeSource): Promise<void>;
export async function enqueueFullHighlight(tx: DbExec, highlightId: string, source: ChangeSource): Promise<void>;
```
How a writer uses it (example for `routes/tracking.ts`):
```ts
await db.transaction(async (tx) => {
  const before = existing ? await loadPostState(tx, existing.id) : null;
  // ... existing insert/update code, but using tx ...
  if (centrifugeEnabled()) await enqueuePostChanges(tx, { postId, before, source: "prm-stories", observedAt: now, batchId });
});
```
- `enqueuePostChanges` does nothing when Centrifuge is off, when `mayPushAccount` is false, or when the post row has `centrifuge_id` null **and** `before` is not null (i.e. a post that existed before Centrifuge and was never bootstrapped: leave it to bootstrap). `// DECISION:` say so in a comment.
- The draft: `entityType: "post"`, `localEntityId: postId`, `source`, `observedAt`, `batchId`, `ops`. `parentHash` is filled by the push worker (19).
- Stamp `cf_field_observed_at[field] = observedAt` for every `set` field in the commit.

### `server/centrifuge/posts-apply.ts`
Keep the six signatures from sub-plan 18.

`applyPostCommit(tx, c, localAccountId)`:
1. Find the local post: `localPostId(c.entityId)`. If none, match by `(socialAccountId = localAccountId, instagramPk = set platform_pk)`. If still none and the commit is a create, insert a new row with `centrifuge_id = c.entityId`.
2. For each op:
   - `set`: map with `POST_FIELDS.fromCf`. Apply only when `c.observedAt > cf_field_observed_at[field]` (missing = apply). Then update the stamp.
   - `add/remove coauthors`: `resolveReference` each id → local id; union/difference into `coauthorAccountIds`, keeping order.
   - `add/remove tags`: insert / set `removedSeenAt` on `socialAccountPostTags`.
   - `add/remove mentioned_accounts`: `decodeMention`, rebuild `mentionedAccounts` JSON grouped by imageIndex.
   - `add seen_by`: resolve each id to a local account; add `{ pk: instagramUserId ?? "", username, fullName: nickname, liked: false, reply: null }` to `seenBy.viewers` if not there (match on pk, then username). Create `seenBy` with `capturedAt: c.observedAt, viewerCount: viewers.length` when null. Never lower `viewerCount`.
   - `upsert comments`: by `instagramCommentId = row.platform_comment_id`; insert or update `username`, `text`, `likeCount`, `postedAt`.
   - `media post_media`: write `media_sha256s[index] = sha256`, then `queueMediaCopy({ sha256, target: { kind: "post_media", postId, index } })` (20).
3. Set `head_commit_hash = c.hash`.
4. Insert one `social_account_history` row for the **account** with `captureScope: "posts"`, `origin: "remote"`, `commit_hash: c.hash`, `author_nickname`, `postsAdded: 1` on create. Use the `recordPostsCapture` you extended, passing `{ tx, skipCommit: true }`.

`applyHighlightCommit`: same pattern on `instagramHighlights`. `set items`: close open memberships not in the list (`leftSeenAt = observedAt`, `leftReason: "removed"`); open new ones at their position; update `position` on others. A new highlight gets `color = nextHighlightColor(...)` for that account.

`applyPostSnapshots(tx, page, localAccountId)` (used by `trackLocally` and bootstrap): for each `{ post, analysis }` in `page.items`, upsert the post from `SharedPost` the same way as a create commit, setting every stamp to `post.updatedAt` (or now). Ignore `analysis` here (sub-plan 23's `applyAnalysisCurrent` takes it; call it if 23 is merged, else leave a `// TODO(23)` — check by whether `applyAnalysisCurrent` still has the stub header).

`applyHighlightSnapshots(tx, res, localAccountId)`: same for highlights.

`attachPulledPostMedia({ postId, index, sha256, s3Url, photoId })`: called by the media job when the copy is in local S3. Set `content[index] = s3Url` (keep the array length; pad with null) and link the `photos` row (`photoId`) to the post the way the local importer does today (find it with `grep -n "photos" server/routes/tracking.ts`). Return `true`. Return `false` (retry later) when the post row doesn't exist yet.

`attachPulledHighlightCover`: same for the highlight cover; return `false` if the highlight is missing.

## Tests
`test/centrifuge/posts/` with the real test DB and sub-plan 18's fake:
- **builder (pure):** create, field change, no change → `[]`, coauthor add and remove, tag remove, mention encode/decode round trip, comment id stable for the same input, op order.
- **push:** a tracking capture with 3 new posts writes 3 outbox rows after the account create row, in that order; a re-capture with one changed like count writes one commit with one `set`; a capture with nothing new writes nothing; Centrifuge off → no rows; share mode `none` → no rows; a banned poster → no post row **and** no outbox row.
- **seen-by:** viewers with unknown pks create stubs (via `resolveReference`) and the commit carries their Centrifuge ids.
- **pull:** a create commit makes a post; an older `observedAt` doesn't overwrite a newer local field (B9); comments upsert by platform id; tags add/remove; highlight `items` reorder opens and closes memberships; a post commit for a banned poster is skipped by the pull worker (that's 20's check; just assert it still holds with real post commits).
- **round trip:** push a post from instance A (the fake records it), inject the same commit as a remote commit into instance B's DB → the post rows match on every shared column.
- **media:** `attachPulledPostMedia` returns false before the post exists and true after; `content[index]` is set.

## Done when
- [ ] Every "for sub-plan 22" line in `docs/centrifuge-writer-audit.md` is ticked with the function that handles it.
- [ ] All six `posts-apply.ts` signatures are unchanged (`git diff` shows only bodies and imports).
- [ ] Tests pass. `npm run check` and `npm run build` pass. `CENTRIFUGE_ENABLED` unset → the existing PRM tests and a manual capture behave exactly as before (R7).
- [ ] Your report lists the `// DECISION:` lines (mentions encoding, seen-by detail, `replaces` for posts, pre-Centrifuge posts).
