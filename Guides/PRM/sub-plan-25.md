# Sub-plan 25 — PRM on-demand UI and history UI

| | |
|---|---|
| Wave | P2 |
| Repo | `C:\Repos\PRM` |
| Needs | 19, 20, 21 (merged). Runs at the same time as 23 and 24: you import 24's `BanAccountDialog` (21 leaves a stub that renders nothing) and call 23's `GET /api/centrifuge/analysis/history` (until 23 merges it answers 404; `AnalysisAttribution` must then render nothing). |
| Blocks | 26 |
| PLAN.md | §7.6, §7.7, §15.5 (all bullets), §15.7 (D45, D50, D53), §16 phases 10–11 |

## Goal
All the PRM UI that shows Centrifuge data:
1. **History** entries show who and which commit, with a ✅/⚠ verify badge. "Load older from Centrifuge". A **"Show analysis updates"** toggle. Merge entries show "undone by admin **x**".
2. **Attribution** on summaries, OCR, transcripts and descriptions: "Summary by **Laptop PRM** · `llama3.1:8b` · 3d ago", plus "**1 of 3** summaries for this version".
3. **Search:** Centrifuge results below local results.
4. **Remote account page** (read-only, from on-demand queries) with **Track locally** and **Ban**.
5. Account page: **Shared** badge, **share toggle** (in `selected` mode), **image history** strip.
6. **"N banned accounts hidden"** on follower/following/tag/co-author/seen-by lists (D50).
7. The **conflict dialog** for 409 edits.
8. Old links to a merged account redirect to the survivor.

## Read first
- `split-plan.md`: R1–R7
- `PLAN.md` §7.6, §7.7, §15.5, §15.7 (D45, D50, D53)
- `sub-plan-2.md`: `StoredCommit`, `AnalysisCurrent`, `AnalysisHistoryResponse`, `SharedAccountSummary`, `AccountImage`
- `sub-plan-18.md`: history columns (`commit_hash`, `author_instance`, `author_nickname`, `origin`, `is_analysis`, `analysis_kind`, `analysis_model`), `share_to_centrifuge`, `account_merges.undone_by_admin`
- `sub-plan-19.md`: the PATCH 409 `centrifuge_conflict` body (`{ code, head }`) and `expectedHeadHash`
- `sub-plan-20.md`: `verifyPulledCommit`, `resolveMerged`, `trackLocally`
- `sub-plan-21.md`: every hook in `client/src/lib/centrifuge.ts`, the proxy routes, `WithLocal<T>`, `FilteredPage.hiddenBanned`
- `sub-plan-23.md`: `GET /api/centrifuge/analysis/history?target=&kind=` (`analysisHistoryFor`)
- `sub-plan-24.md`: `BanAccountDialog` props
- In PRM: `client/src/components/social-account-history-tab.tsx`, `social-account-history-modal.tsx`, `client/src/pages/social-account-profile.tsx`, `client/src/pages/social-accounts-list.tsx` (search box, `debouncedSearch`), `client/src/App.tsx` (routes ~230), `server/routes/social-media.ts` (`GET /api/social-accounts/:id` ~586, `/history` ~970), `server/storage.ts` `getSocialAccountHistory`

## You own
- new `server/centrifuge/history-view.ts`
- new `server/routes/centrifuge-ui.ts` (`registerCentrifugeUiRoutes(app)`)
- new `client/src/components/centrifuge/` files: `commit-badge.tsx`, `analysis-attribution.tsx`, `centrifuge-search-results.tsx`, `image-history-strip.tsx`, `shared-badge.tsx`, `share-toggle.tsx`, `hidden-banned-note.tsx`, `conflict-dialog.tsx`, `load-older-history.tsx`
- new `client/src/pages/centrifuge-account.tsx`
- `test/centrifuge/ui/**`

## Shared files you may edit
| File | Change |
|---|---|
| `server/routes/centrifuge.ts` | One line: `registerCentrifugeUiRoutes(app)` next to the ban routes line. |
| `server/storage.ts` | `getSocialAccountHistory`: add option `includeAnalysis?: boolean` (default false → `where is_analysis = false or is_analysis is null`). Nothing else. |
| `server/routes/social-media.ts` | `/history` route: pass `includeAnalysis: req.query.includeAnalysis === "true"`. `GET /api/social-accounts/:id`: at the top, `const target = await resolveMerged(id)`; if it differs, respond with the survivor and `mergedFrom: id`. **Only those two edits.** (19 edited the PATCH handler in this file earlier; don't touch it.) |
| `client/src/App.tsx` | One lazy import and `<ProtectedRoute path="/centrifuge/accounts/:id" component={CentrifugeAccountPage} />` next to the social-accounts routes. |
| `client/src/components/social-account-history-tab.tsx` (and `-modal.tsx` if it renders entries itself) | Render `<CommitBadge>` per entry, the "Show analysis updates" toggle, `<LoadOlderHistory>` at the bottom, and the merge "undone by admin" line. |
| `client/src/pages/social-account-profile.tsx` | Add `<SharedBadge>`, `<ShareToggle>`, `<ImageHistoryStrip>`, `<AnalysisAttribution>` next to the account summary, handle `mergedFrom` (show "Merged into this account" banner), and wrap the account edit `PATCH` call with the conflict flow. Plus `<HiddenBannedNote>` under follower/following lists if the profile page renders them. Keep each change small and list them in the report. 24 already added one menu item here; don't move it. |
| `client/src/pages/social-accounts-list.tsx` | Render `<CentrifugeSearchResults q={debouncedSearch} typeId={selectedTypeId} />` below the local results when `debouncedSearch.length >= 2`. |
| Post / story detail components that show `aiSummary`, OCR, transcript or image description | Add `<AnalysisAttribution>`. Find them with `grep -rln "aiSummary\|ocrData\|videoTranscript\|imageDescription" client/src/components client/src/pages`. List the ones you changed. |

## Rules
- Everything Centrifuge-specific renders **nothing** when `useCentrifugeStatus().data?.enabled` isn't true. With Centrifuge off, every page must look exactly as before (R7). Take screenshots of the profile page before and after with Centrifuge off and compare.
- No new UI library. Use `@/components/ui/*` (Badge, Button, Card, Switch, Tooltip, AlertDialog, Dialog) and `lucide-react` icons that PRM already imports.
- Use `shortHash` from `client/src/lib/centrifuge.ts` for hashes and the existing relative-time helper PRM uses (find it: `grep -rn "formatDistanceToNow\|timeAgo" client/src/lib`).
- Never show an instance uuid in the UI; show the nickname. Never show a private key.
- Test ids: every new interactive element gets `data-testid="cf-..."`.

## Files

### `server/centrifuge/history-view.ts`
```ts
export interface HistoryCommitView { hash: string; nickname: string | null; acceptedAt: string | null; verified: "ok" | "bad" | "unknown"; reason?: string }
/** Verifies the given hashes, using the local copy of the commit when there is one. Cached in memory by hash (verification never changes). */
export async function verifyHashes(hashes: string[]): Promise<Record<string, HistoryCommitView>>;
/** One page of older history from Centrifuge, as rows shaped like local history entries (so the tab can render both the same way). */
export async function olderHistory(localAccountId: string, cursor: string | null, includeAnalysis: boolean): Promise<{ items: OlderHistoryRow[]; nextCursor: string | null }>;
```
- `verifyHashes`: for each hash, get the commit from `centrifugeClient.commits(...)` (the account's page that has it) or a local cache, then `verifyPulledCommit` (20). `"unknown"` when Centrifuge can't be reached.
- `olderHistory`: `centrifugeClient.commits(cfAccountId, { cursor, includeAnalysis })`, skip commits already in local history (`commit_hash`), map each to `{ hash, nickname, observedAt, source, summary: string, ops, isAnalysis, verified }`. `summary` is a one-line text built from the ops: "bio changed", "+3 followers", "new profile picture", "merged @a into this account", "Post summary updated · `llama3.1:8b`".

### `server/routes/centrifuge-ui.ts`
| Route | Calls |
|---|---|
| `POST /api/centrifuge/verify` | body `{ hashes: string[] }` (max 100) → `verifyHashes` |
| `GET /api/centrifuge/accounts-local/:localId/older-history?cursor=&includeAnalysis=` | `olderHistory` |
| `PUT /api/centrifuge/accounts-local/:localId/share` | body `{ share: boolean }` → set `share_to_centrifuge`; if true and the account isn't on Centrifuge yet, `enqueueFullAccount` (19) in the same transaction |

All with `requireAuth` and the "disabled → 404" rule from 21.

### Components
| Component | Props | Renders |
|---|---|---|
| `CommitBadge` | `{ hash: string \| null; nickname: string \| null; at: string; origin: "local" \| "remote" \| null }` | "**Desk PRM** · `a1b2c3d` · 2h ago ✅". Local entries not yet pushed (null hash) show "This PRM · not shared yet". Verification is fetched in **one** batch per history page through `POST /api/centrifuge/verify` (a `useQuery` in the tab, keyed by the page's hashes). ⚠ shows the `reason` in a tooltip. |
| `LoadOlderHistory` | `{ localAccountId; includeAnalysis }` | A "Load older from Centrifuge" link; each click loads the next page and appends rows rendered like local ones, marked with a small "from Centrifuge" label. Hidden when the account has no `centrifuge_id`. |
| "Show analysis updates" | a `Switch` in the history tab header | Off: `includeAnalysis=false`. On: analysis entries appear **nested** under their post/account entry when one is on the page (match on `subOf`), else in place, indented, with "Post summary updated by **Laptop PRM** · `llama3.1:8b`". |
| Merge entries | – | "Merged **@dup** into this account". If `account_merges.undone_at` is set: "· undone by admin **{undone_by_admin}**". No undo button (D19). |
| `AnalysisAttribution` | `{ target: AnalysisTarget; kind: AnalysisKind; localModel?: string \| null }` | "Summary by **Laptop PRM** · `llama3.1:8b` · 3d ago". Data from `GET /api/centrifuge/analysis/history?target=&kind=` (23): the row with `isShown`. When more than one row shares that row's `basedOn`: "**1 of 3** summaries for this version" as a button that opens a `Dialog` listing the alternates (nickname, model, time, the text). Own results say "by **this PRM**". Hidden when nothing is on Centrifuge. |
| `CentrifugeSearchResults` | `{ q: string; typeId?: string }` | A section titled "On Centrifuge". Uses `useCentrifugeSearch` with the type's slug. Rows that have a `localId` link to the local profile and are **left out** (they're already in the local results above). Other rows: avatar (via `useMediaUrls([imageSha256])`), @username, nickname, type badge, a "Banned" badge when `banned`, and buttons **Open** (→ `/centrifuge/accounts/:id`), **Track locally** (`useTrackLocally`, then navigate to `/social-accounts/:localId`) and **Ban** (`<BanAccountDialog target={{ centrifugeId, typeSlug, platformUserId: null, username }}>`; the dialog disables confirm without a platform id, so fetch it from `useCentrifugeAccount(id)` when the dialog opens). `<HiddenBannedNote count={hiddenBanned} />` at the bottom. |
| `HiddenBannedNote` | `{ count: number }` | Nothing when 0; "1 banned account hidden" / "N banned accounts hidden" (D50). |
| `SharedBadge` | `{ account }` | "Shared" badge when `centrifugeId` is set and `mayPush` would be true (use `status.shareMode` + `isPrivate` + `shareToCentrifuge` with the same table as 19's `share.ts`; copy the table into `client/src/lib/centrifuge.ts` as `wouldShare(account, shareMode)`). Tooltip: "Last updated by **Laptop PRM**" from `last_updated_by_nickname`. |
| `ShareToggle` | `{ account }` | Only in `selected` mode: a `Switch` "Share to Centrifuge" → `PUT .../share`. |
| `ImageHistoryStrip` | `{ centrifugeId: string }` | `useCentrifugeImages` → a horizontal strip of thumbnails (via `useMediaUrls`), newest first, current one outlined, "HQ"/"LQ" chip, first/last seen in a tooltip. Hidden when the list has ≤ 1 image. |
| `ConflictDialog` | `{ open; head: StoredCommit; mine: Record<string, unknown>; onRetry: (expectedHeadHash: string) => void; onCancel }` | Title "Someone changed this account first". A table of each field you edited: **yours**, **theirs** (the value from the `set` op in `head` for that field, or "unchanged"), and who/when (`head.authorNickname`, `head.acceptedAt`). Buttons **Keep mine** (calls `onRetry(head.hash)`: re-sends your PATCH with `expectedHeadHash = head.hash`) and **Use theirs** (cancel and refetch the account). |

### Conflict flow on the profile page
The account edit form today calls `apiRequest("PATCH", "/api/social-accounts/:id", body)`. Change it to:
1. Send `{ ...body, expectedHeadHash: account.headCommitHash }`.
2. On `409` with `code === "centrifuge_conflict"`: open `ConflictDialog` with `head` from the response body and `mine = body`.
3. On `503 centrifuge_unreachable`: toast "Centrifuge is unreachable; this change needs it. Try again later." and keep the form open.
`apiRequest` throws on non-2xx; check how it exposes the status and body (read `queryClient.ts`) and parse them from the error.

### `client/src/pages/centrifuge-account.tsx` (remote account page)
Route `/centrifuge/accounts/:id`. Read-only:
- If `useCentrifugeAccount(id)` returns a `localId` → redirect to `/social-accounts/:localId`.
- If `null` (banned and hidden, or not found) → "This account isn't available."
- Header: avatar, @username, nickname, type, bio, counts (as reported, D53), "Banned" badge if banned, `<SharedBadge>`-style "On Centrifuge" label, buttons **Track locally** and **Ban** (`BanAccountDialog`).
- Tabs: **Posts** and **Stories** (`useCentrifugePosts`, infinite scroll, images via `useMediaUrls`, each with `<AnalysisAttribution>` for its `post_summary`), **Highlights**, **Followers** / **Following** (`useCentrifugeFollowers`, rows link to `/centrifuge/accounts/:id` or the local profile, `<HiddenBannedNote>`), **History** (`useCentrifugeCommits` + `<CommitBadge>`, the analysis toggle), **Images** (`<ImageHistoryStrip>`).
- Nothing on this page writes anything except Track locally and Ban.

## Tests
Server (`test/centrifuge/ui/`, supertest + fake):
- `verifyHashes`: a good commit → `ok`; a commit with a changed op → `bad` with a reason; fake down → `unknown`; a second call for the same hash makes no request.
- `olderHistory` skips commits already in local history and builds the `summary` strings for set / add followers / media / merge / analysis commits.
- `getSocialAccountHistory` hides analysis rows unless `includeAnalysis`.
- `GET /api/social-accounts/:dupId` for a merged duplicate returns the survivor with `mergedFrom`.
- `PUT .../share` in `selected` mode enqueues the full account once; a second call doesn't enqueue again.
- `wouldShare` matches 19's `mayPushAccount` table for every mode × private × toggle (import the server table in the test and compare).

Client: no React test runner in PRM. Check by hand against a dev Centrifuge (or 18's fake run as a script) and list, in your report, a screenshot path for: history with badges and the toggle on, attribution with "1 of 3", search with Centrifuge results, the remote account page, the conflict dialog, the image strip, and the profile page with Centrifuge **off** (must match the before screenshot).

## Done when
- [ ] Server tests pass. `npm run check` and `npm run build` pass.
- [ ] Every item in PLAN §15.5 is listed in your report with the component that implements it.
- [ ] With Centrifuge off, no new UI appears anywhere and no `/api/centrifuge/*` request is made except `status` (check the browser network tab).
- [ ] All new interactive elements have `data-testid="cf-…"`.
