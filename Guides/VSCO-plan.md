# VSCO Plan

Add VSCO as a second social platform beside Instagram: VSCO accounts, their
**Recent** and **Reposts** lists, VSCO posts with their own UI, and a VSCO
lane in PRM-stories that runs in parallel with Instagram in its own Chrome
window and profile.

**The rule above everything else: no Instagram post is broken, lost or
altered.** The one change Instagram rows get is a renamed `post_type` value
(`story` → `instagram-story`). That rename is done in one counted transaction,
can be reversed, and the Centrifuge wire format does not change (§2.4).

## Decisions (from Q&A)

- **Platform lives in `post_type`.** Values become
  `instagram-post`, `instagram-story`, `instagram-reel` (and any other legacy
  value `x` becomes `instagram-x`); VSCO posts are `vsco-post`.
- **Reposts:** a reposted image is stored once, under its **original author's**
  VSCO account (created if PRM doesn't have it). The reposter gets a row in a
  repost link table, which is its Reposts list.
- **PRM-stories:** one service, two lanes. The same install/port runs an
  Instagram lane and a VSCO lane at the same time, each with its own Chrome
  profile and window.
- **Camera make/model** come from VSCO's `image_meta.make` / `image_meta.model`
  when present (trimmed: VSCO pads `"JK Imaging, Ltd.       "`). Null when VSCO
  didn't record them. No EXIF parsing of our own.
- **VSCO account page** has its own tabs: Account, Posts, Reposts, Faces,
  Connections, Insights, Summary (§5.2).
- **VSCO post summaries switch**, default off. While off, nothing runs per
  VSCO post (no scene descriptions, no post summaries; faces still run), and
  no VSCO account summary is made (§5.2.4).
- **VSCO connections** are scored from reposts in both directions, with a
  separate VSCO weights card (§5.2.2).
- **VSCO Insights** shows VSCO stats only (§5.2.3).

## Assumptions (not asked; change here if wrong)

- **Plan location:** `Guides/VSCO-plan.md`.
- **Time fields:** taken = `capture_date_ms`, edited = `last_updated`, posted =
  `upload_date`. Posted time reuses the existing `posted_at` column rather than
  adding a second one.
- **Filter** = the VSCO preset. `filter` holds `preset.short_name` (`"M5"`);
  the full preset object (`key`, `color`) stays in `vsco_extra_data`.
- **`vsco_extra_data` is a JSON object**, not an array: the post's raw `image`
  record minus the fields that got their own column. An object keeps keys
  readable (`image_meta.iso`, `preset.color`); say if you really want an array.
- **Dedup key** is the VSCO media `_id`, read from `vsco_extra_data->>'_id'`
  through a unique expression index, so no extra id column is needed.
- **VSCO account identity:** `social_accounts.type_id` = a new fixed
  `VSCO_TYPE_ID`; `username` = `perma_subdomain`; `account_url` = the
  permalink; `bio` and `image_url` as for Instagram. VSCO's `site_id` is the
  rename-proof id (like `instagram_user_id`) and gets a column `vsco_site_id`.
- **VSCO videos** (`is_video: true`) are out of scope for v1: stored as a
  post with the cover image and flagged in `vsco_extra_data`, no mp4.
- **Centrifuge:** VSCO accounts and posts are not shared in v1 (§2.4).
- **No login needed for VSCO** if public profiles and their JSON load without
  one; the VSCO lane still has its own profile and a `login` button in case
  VSCO starts requiring it (§4.4 step 0 settles this).

---

## 1. Data model

### 1.1 Account type

- `shared/constants.ts`: add `VSCO_TYPE_ID` beside `INSTAGRAM_TYPE_ID`.
- `server/db-init.ts`: seed the `social_account_types` row (`name: "VSCO"`,
  a color) with `ON CONFLICT DO NOTHING`, the same way Instagram's is seeded.
- `social_accounts`: add `vsco_site_id text` + partial unique index
  `WHERE vsco_site_id IS NOT NULL`.

### 1.2 Posts: new columns on `social_account_posts`

All nullable, so every existing row is untouched by the `ALTER`:

| column | type | VSCO source |
| --- | --- | --- |
| `camera_make` | text | `image_meta.make` (trimmed) |
| `camera_model` | text | `image_meta.model` (trimmed) |
| `filter` | text | `preset.short_name` |
| `taken_at` | timestamptz | `capture_date_ms` |
| `edited_at` | timestamptz | `last_updated` |
| `posted_at` *(exists)* | timestamp | `upload_date` |
| `vsco_extra_data` | jsonb | the rest of `image` (see below) |

Other mappings onto existing columns: `description` ← `description`;
`content` ← `["<PRM S3 url of responsive_url>"]` (one image); `face_ids`,
AI summary, vectors work unchanged because they already key off `content`.
`like_count` / `comment_count` stay 0 and are never shown for VSCO.

`vsco_extra_data` keeps everything else verbatim: `_id`, `site_id`,
`user_id`, `permalink`, `share_link`, `responsive_url`, `width`, `height`,
`preset`, `copyright_classes`, `image_status`, `location_coords`,
`has_location`, `is_featured`, `feature_link`, `is_video`, and the whole
`image_meta` (aperture, iso, shutter_speed, flash_mode, white_balance,
orientation, software, file_hash, file_size…).

Indexes:
- `UNIQUE ((vsco_extra_data->>'_id')) WHERE post_type = 'vsco-post'` — the
  dedup key for VSCO.
- `taken_at` for sorting/filters later (cheap, optional).

### 1.3 Reposts: `social_account_post_reposts`

Mirrors `social_account_post_tags`:

```ts
postId          → social_account_posts.id (cascade)   // stored under the original author
socialAccountId → social_accounts.id (cascade)        // the reposter
position        integer                               // order on the Reposts tab, 0 = newest
firstSeenAt, lastSeenAt
removedSeenAt   nullable                              // a complete run no longer saw it
PK (postId, socialAccountId)
index on socialAccountId
```

The reposter's Reposts list = rows with `removed_seen_at IS NULL`, ordered by
`position`. The author's **Recent** list is just their own `vsco-post` rows by
`posted_at` desc, with `current_posts` / `deleted_posts` maintained the same
way Instagram's are.

### 1.4 Author created on demand

When a repost's author (`grid_name` / `site_id`) isn't in PRM, create a VSCO
`social_accounts` row (`internal_account_creation_type = "VSCO repost"`,
`interest_level = "none"`, `username`, `vsco_site_id`, profile image from
`site_profile_image_url`). It is not tracked until someone raises its interest.

---

## 2. `post_type` migration (Instagram safety)

### 2.1 One source of truth: `shared/post-types.ts` (new)

```ts
export const POST_TYPES = ["instagram-post","instagram-story","instagram-reel","vsco-post"] as const;
export type Platform = "instagram" | "vsco";
export const platformOf = (t: string): Platform => (t.startsWith("vsco-") ? "vsco" : "instagram");
export const isStory = (t: string) => t === "instagram-story";
/** Old value in, new value out. Accepts already-new values unchanged. */
export function normalizePostType(t: string | null | undefined): string;
/** New value in, the legacy Instagram value Centrifuge and deterministic ids expect. */
export function legacyPostType(t: string): string;
```

`normalizePostType` is applied at every boundary that can still hand PRM an
old value: PRM-stories deliveries, the Chrome extension, Centrifuge pulls,
imports (`local-import`, roster/social imports), and **backup restore** (old
backup files say `story`).

### 2.2 Replace every literal

~123 references in 35 files today (`grep -rnE "postType|post_type"`),
including 19 raw-SQL comparisons (`post_type <> 'story'` ×8,
`= 'story'` ×10, `= 'post'`, `= 'carousel'`, `= 'video'`). Every one moves to
the constants/helpers above, and raw SQL uses the constant in a template.
Done in the same change as the data migration, so code and data never disagree.

Places that mean "Instagram only" (stories, highlights, tagged, likes,
comments, `instagram_pk`) get an explicit platform check rather than relying on
"not a story".

### 2.3 Data migration (in `server/db-init.ts`, idempotent)

1. **Before:** log `SELECT post_type, count(*) … GROUP BY 1` and take a backup
   through the existing backup job. Abort if any value is unexpected (anything
   other than the known legacy set and the new values), so nothing is guessed.
2. **One transaction:**
   ```sql
   UPDATE social_account_posts
      SET post_type = 'instagram-' || post_type
    WHERE post_type NOT LIKE 'instagram-%' AND post_type NOT LIKE 'vsco-%';
   ALTER TABLE social_account_posts ALTER COLUMN post_type SET DEFAULT 'instagram-post';
   ```
   `updated_at` is **not** touched, so recency sorts and sync stay as they were.
3. **After:** re-count; every old bucket must equal its `instagram-` bucket and
   the row total must be unchanged, or the transaction rolls back.
4. **Reverse** (kept in the file, run by hand only):
   `SET post_type = substr(post_type, 11) WHERE post_type LIKE 'instagram-%'`.

Nothing else on an Instagram row changes: no column is dropped, renamed or
rewritten.

### 2.4 Centrifuge stays on the old wire format

- `server/centrifuge/fields-map.ts`: `postType` gets `toCf: legacyPostType`,
  `fromCf: normalizePostType` instead of `identity`. Other instances keep
  seeing `story` / `post`.
- `server/centrifuge/posts-apply.ts` `localIdForPk` keys the deterministic
  UUID on the **legacy** value, so ids computed before and after the rename are
  identical.
- `server/centrifuge/post-commits.ts` story filter uses `isStory`.
- VSCO accounts and posts are skipped by the push side in v1
  (`platformOf(...) === "vsco"` → not shared).

### 2.5 Tests (vitest)

- `normalizePostType` / `legacyPostType` round-trip every legacy value.
- Migration on a fixture DB: counts per type before/after, row total, a sample
  row's every column byte-identical apart from `post_type`.
- Centrifuge: `localIdForPk(pk, "instagram-story") === localIdForPk(pk, "story")`.
- Backup restore of an old file lands `instagram-*` values.

---

## 3. PRM server

### 3.1 VSCO ingest routes

Same token + job model as Instagram tracking (`server/routes/tracking.ts`),
new handlers in `server/vsco-ingest.ts`:

- `POST /api/v1/tracking/jobs/:id/vsco/info` — username, permalink, bio,
  profile picture (multipart image), `site_id`. Writes `social_accounts`
  and `social_account_history` like Instagram's info.
- `POST /api/v1/tracking/jobs/:id/vsco/posts/check` — list of media `_id`s;
  answers which PRM lacks.
- `POST /api/v1/tracking/jobs/:id/vsco/posts` — new posts (image + raw `image`
  JSON). Maps per §1.2, uploads the image through the same S3 path as
  Instagram posts, queues faces/summary like Instagram.
- `POST /api/v1/tracking/jobs/:id/vsco/reposts` — the ordered list of the
  Reposts tab: for each, ensure the author account (§1.4), ensure the post
  (dedup on `_id`), upsert the repost row and its `position`; on a complete
  list, stamp `removed_seen_at` on rows not seen.
- Recent: a complete Recent read marks unseen own posts deleted exactly as
  Instagram's posts job does.

### 3.2 Tracking kinds per platform

Jobs already carry `social_account_id`, so a job's platform = its account's
type. VSCO uses kinds `scan`, `info`, `posts`, plus a new `reposts`
(added to `TRACKING_KINDS`). `follows`, `tagged`, `highlights` and stories
never get claimed for VSCO accounts.

### 3.3 Scheduler: two lanes per importer

- `story_scrape_runs` gets `lane text not null default 'instagram'`.
- `server/stories-scheduler.ts`: `tickTracking` runs once per lane;
  `hasRunInFlight`, `serviceIdle`, `rateLimitedUntil`, reaping and
  `already_running` are per `(importer, lane)`. Claiming filters jobs by
  account type for the lane.
- `story_importers` gets `vsco_enabled boolean default false` and its own
  quiet hours / max jobs / min batch (`vsco_*` columns), so VSCO can be
  scheduled without touching Instagram's settings.
- Stories runs stay Instagram-only.

### 3.4 Username lookups

~95 places resolve an account by `lower(username)`. Instagram and VSCO
usernames can collide (`audrey` on both). Every Instagram ingest path
(stories, tracking, extension, Centrifuge, imports) adds
`type_id = INSTAGRAM_TYPE_ID`; VSCO paths match `vsco_site_id` first, then
username + `VSCO_TYPE_ID`. Search and UI lookups that aren't ingest keep
matching both and show the platform badge.

---

## 4. PRM-stories: one service, two lanes

### 4.1 Lanes

- `src/config.ts`: `profileDir` becomes `profile/instagram` and
  `profile/vsco`. On first start, an existing `profile/` is **moved** to
  `profile/instagram` so the Instagram login survives.
- `src/index.ts`: the single `running` flag becomes `running[lane]`.
  `/run` (stories) is Instagram-only; `/track` takes `lane`; `/login` takes
  `lane` and opens that profile's window. `already_running` is per lane, so an
  Instagram run and a VSCO run can be live together, each in its own Chrome
  window.
- `runs/<stamp>-track/` becomes `runs/<stamp>-<lane>-track/`.

### 4.2 Code layout

```
src/vsco/
  run.ts        job loop for the VSCO lane (info, posts, reposts, scan)
  intercept.ts  captures VSCO's JSON responses while the page loads/scrolls
  normalize.ts  VSCO JSON → the payloads in §3.1
  deliver.ts    posts to /api/v1/tracking/jobs/:id/vsco/*
```

Shared pieces (`browser.ts` launch with a `profileDir` argument, `human.ts`,
`log.ts`, `manifest.ts`) are reused, not copied.

### 4.3 What a VSCO job does

1. Open `vsco.co/<username>/gallery`; read profile JSON (bio, picture,
   `site_id`) → `info`.
2. Scroll Recent down to PRM's scan limit, collecting media records from the
   intercepted gallery responses; ask `posts/check`; download only new
   `responsive_url`s (as `https://`), deliver with their raw records.
3. Open the Reposts tab, scroll the same way, deliver the ordered list and
   any images PRM lacks.
4. Raw responses saved to `runs/.../raw/` like Instagram, so a payload change
   is fixed in `normalize.ts` without re-scraping.

### 4.4 Step 0 (before writing the lane)

Open a few real profiles by hand in the VSCO profile and save the raw
responses: confirm the gallery and reposts endpoints/payloads, paging,
whether anything needs a login, and the rate limits. The lane is written
against those captures.

---

## 5. UI

### 5.1 Post components branch on platform

- `client/src/components/social-posts-grid.tsx`, `post-dialog.tsx`,
  `post-detail-dialog.tsx`, `pages/social-posts-feed.tsx`: read
  `platformOf(post.postType)`.
  - **Instagram:** exactly as today (likes, comments, carousel, stories…).
  - **VSCO:** no likes, comments, coauthors or carousel. A **VSCO details**
    block: camera make + model, filter (chip with the preset's color), taken,
    edited and posted times. EXIF extras (aperture, ISO, shutter, flash,
    white balance) shown when present.
- Split the VSCO bits into `vsco-post-details.tsx` rather than growing the
  Instagram components with conditionals.

### 5.2 VSCO account page

VSCO account pages look different from Instagram ones. `social-account-profile.tsx`
(2,100 lines) picks a tab list by `platformOf(account)`; the Instagram list and
its contents stay exactly as they are. VSCO-only content goes in new
components (`components/vsco/…`) instead of more conditionals in that file.

**Tabs, in order:**

| Tab | Contents | Reuses |
| --- | --- | --- |
| **Account** | §5.2.1 | the page's existing account dashboard, trimmed |
| **Posts** | the account's own `vsco-post`s (Recent), newest first | `social-posts-grid.tsx` with the VSCO post details (§5.1) |
| **Reposts** | the Reposts list (§1.3) by `position`; each tile names and links the original author | `social-posts-grid.tsx` |
| **Faces** | faces found in the account's own posts | `account-faces-tab.tsx` unchanged |
| **Connections** | §5.2.2 | `connections-tab.tsx` layout, VSCO events |
| **Insights** | §5.2.3 | new `vsco-insights-tab.tsx` |
| **Summary** | §5.2.4 | `account-summary.tsx` |

No Follow, Tagged, Stories, Messages, Notes or History tab for VSCO.

#### 5.2.1 Account tab

- **Keep** the top bar of four buttons: Edit Account, Retrieve Posts (queues a
  VSCO `scan` job; for VSCO it fetches Recent and Reposts), Open in Graph,
  Account Info.
- **Keep** the Posts card, which now spans the full width.
- **Remove** the Stories card.
- **Remove** the account summary card (`AccountSummaryCard`). The summary is
  on the Summary tab only.
- **Keep** the Kadence card. For VSCO it has one row, posts: VSCO has no
  stories or notes.
- **Keep** Activity & Import History. "Account Creation" is hidden, because
  that date comes from Instagram's About dialog.
- **Right column:** large profile picture links to the VSCO permalink
  ("Open VSCO profile"), then the bio.

#### 5.2.2 Connections tab

Measures how connected this account is to other VSCO accounts, from reposts
only:

- **Repost out:** this account reposted the other account's post (repost row
  where reposter = this account, post author = other).
- **Repost in:** the other account reposted this account's post.
- Each repost is one event, dated `first_seen_at` (when PRM first saw the
  repost; VSCO gives no repost date). If the repost is later removed, its
  `removed_seen_at` is kept so the running graph can show when it dropped
  off.
- Same row and graph design as the Instagram tab: one row per other account,
  score, in/out counts, running-strength graph.

Math in a new `shared/vsco-connection-strength.ts`, kept apart from
Instagram's `shared/connection-strength.ts`:

```ts
export const VSCO_CONNECTION_STRENGTH_KEY = "vsco_connection_strength";
export type VscoConnectionKind = "repost_out" | "repost_in";
export const DEFAULT_VSCO_CONNECTION_WEIGHTS = { repost_out: 5, repost_in: 5 };
```

A separate **VSCO connection weights** card sits under the existing
`ConnectionWeightsCard` in `social-graph-settings.tsx`. Instagram's weights
and scores do not change.

#### 5.2.3 Insights tab (VSCO stats only)

Built from the account's own posts. Reposts are counted only where it says so.

- **Cameras:** posts per make + model, plus the share with no camera
  recorded.
- **Filters:** posts per preset, with the preset's color chip.
- **Shooting settings:** ISO / aperture / shutter ranges, flash on vs off,
  where `image_meta` has them.
- **Timing:** taken → posted delay (median, distribution), edited → posted
  delay, and posting by hour of day and day of week (from `posted_at`).
- **Reposts:** how many reposts, the accounts this account reposts most, and
  who reposts it most.

The server builds this in one endpoint
(`GET /api/social-accounts/:id/vsco-insights`) from SQL over the new columns
and `vsco_extra_data->'image_meta'`.

#### 5.2.4 Summary tab and the VSCO switch

- **Summaries page** (`pages/instagram-summaries.tsx`, Post summaries card):
  a new switch **"Enable VSCO post summaries"**, app setting
  `summary_vsco_post_enabled`, **default off**.
- **Switch off:** nothing runs per VSCO post: no per-image scene description
  and no post summary. Faces still run. `server/summary-queue.ts` checks this
  where it decides to enqueue, for automatic and bulk runs alike, and also for
  the "unsummarized recent posts" an account summary pulls in. VSCO posts are
  left out of the "not yet summarized" counts, so the queue doesn't look
  stuck.
- **VSCO account summaries run only when the switch is on.** While it is off,
  the Summary tab shows a short note ("VSCO post summaries are off") with a
  link to the Summaries page, no generate button, and no account summary is
  queued for VSCO accounts (auto or bulk).
- **Switch on:** VSCO posts are summarized like Instagram posts, and the
  account summary is built from them plus the bio. Its prompt says the source
  is VSCO and leaves out likes, comments and stories.

### 5.3 Elsewhere

- Person page (`person-profile.tsx`, mirrored to `me-profile`) lists VSCO
  accounts with a VSCO badge.
- On an author's post that has repost rows, the post dialog shows "Reposted
  by @a, @b…".
- Importer card (Settings → Import & Export) gets a VSCO lane section:
  enable, schedule settings, **Open VSCO login**, and its own run history
  filtered by `lane`.

---

## 6. Order of work

1. `shared/post-types.ts` + tests (§2.1, §2.5).
2. Replace every `post_type` literal, add normalizers at all boundaries,
   Centrifuge mapping (§2.2, §2.4). Data migration (§2.3). **Verify on a copy
   of the real DB before merging:** counts, a sample diff, Centrifuge ids, an
   old backup restore, and a click-through of Instagram feed/account/post
   dialog/stories.
3. VSCO type, account/post columns, repost table (§1).
4. PRM ingest routes + scheduler lanes + username scoping (§3).
5. PRM-stories step 0 captures, then the lane split and VSCO lane (§4).
6. UI (§5).
7. End to end: one Instagram tracking run and one VSCO run at the same time;
   confirm both windows run, both deliver, and Instagram output matches a
   run from before the change.

Steps 1–2 ship on their own first: they change no behavior and prove the
rename is safe before any VSCO code lands.

## Open items

- "Open in Graph" for a VSCO account: the 3D graph is built from Instagram
  follows. For VSCO it opens the account in the graph with no edges until the
  graph learns repost edges (not in v1).

- Exact VSCO endpoints, paging and whether login is ever required (§4.4).
- VSCO videos (`is_video`) beyond the cover image.
- Whether VSCO should ever sync through Centrifuge.
