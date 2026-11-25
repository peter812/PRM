# Sub-plan 21 — PRM Centrifuge client and Settings page

| | |
|---|---|
| Wave | P1 (runs alongside 19 and 20) |
| Repo | `C:\Repos\PRM` |
| Needs | 18 |
| Blocks | 23, 24, 25, 26 |
| PLAN.md | §6.2, §15.1 (Settings page), §15.3 "New on-demand client", §15.7 "Setting (D45)" and "Short pages (K6)" |

## Goal
- `server/centrifuge-client.ts`: one typed client for every on-demand query PRM makes (search, lookup, snapshots, paged lists, image history, commit history, merges, analysis lookup/claim/release/stale/history, media URLs).
- **Proxy routes** under `/api/centrifuge/*` so the browser can use the client (the browser never talks to Centrifuge directly: it has no key).
- The **Settings → Centrifuge** page with status, counts and buttons.
- Browser-side hooks (`client/src/lib/centrifuge.ts`) that sub-plans 24 and 25 build their UI on.

The banned-account filter (D45) lives in the client, but the **ban check itself** comes from sub-plan 24 through `bans-guard.ts`. You call `isBannedCentrifugeId`; 18's stub returns false until 24 fills it.

## Read first
- `split-plan.md`: R1–R7
- `PLAN.md` §6.2, §15.1, §15.5, §15.7 (D45, K6)
- `sub-plan-2.md`: `api/accounts.ts`, `api/analysis.ts`, `api/media.ts`, `api/merges.ts`, `api/common.ts`
- `sub-plan-14.md`: what each on-demand route returns, cursors, limits
- `sub-plan-18.md`: `transport.ts`, `handshake.ts`, `state.ts`, `outbox.ts` (`outboxSize`), `account-types.ts` (`parkedByTypeName`), `bans-guard.ts`, the stub signatures for `centrifuge-client.ts` and `routes/centrifuge.ts`
- In PRM: `server/routes/events.ts` (route style, `requireAuth`), `client/src/lib/queryClient.ts` (`apiRequest`, `getQueryFn`), `client/src/pages/settings-layout.tsx`, `client/src/components/settings-sidebar.tsx`, one existing settings page for style (e.g. `client/src/pages/settings-home.tsx`)

## You own
- `server/centrifuge-client.ts` (replace stub)
- `server/routes/centrifuge.ts` (replace stub)
- new `server/centrifuge/status.ts`
- new `client/src/lib/centrifuge.ts`
- new `client/src/pages/centrifuge-settings.tsx`
- `test/centrifuge/client/**`

## Shared files you may edit
| File | Change |
|---|---|
| `client/src/pages/settings-layout.tsx` | One import and one `<Route path="/centrifuge" component={CentrifugeSettingsPage} />`. |
| `client/src/components/settings-sidebar.tsx` | One top-level item `{ title: "Centrifuge", url: "/settings/centrifuge", icon: Share2 }` after "Intelligence". |

## Rules
- Every proxy route uses `requireAuth` (from `server/auth`) like the other routes.
- When Centrifuge is disabled, every `/api/centrifuge/*` route except `GET /api/centrifuge/status` answers `404 { code: "centrifuge_disabled" }`. `status` answers `{ enabled: false }`. The sidebar item is shown only when `status.enabled` is true (the page fetches status; the sidebar item reads the same query).
- Errors from the transport map to: `CentrifugeHttpError` → same status and body; `CentrifugeUnreachableError` → `503 { code: "centrifuge_unreachable" }`.
- Validate every proxy route's query/body with the protocol's zod schemas before sending (400 `validation_failed` on bad input).
- Ids the browser sends and gets back are **Centrifuge** ids. Every result row that is also local gets `localId` added (look it up with one query per page: `select id, centrifuge_id from social_accounts where centrifuge_id = any($1)`).

## Files

### `server/centrifuge-client.ts`
```ts
export type WithLocal<T> = T & { localId: string | null; banned: boolean };
export interface CentrifugeClient {
  search(q: AccountSearchQuery): Promise<{ items: WithLocal<SharedAccountSummary>[]; nextCursor: string | null }>;
  lookup(q: AccountLookupQuery): Promise<WithLocal<SharedAccountSummary> | null>;
  account(id: string): Promise<(AccountSnapshot & { localId: string | null; banned: boolean }) | null>;   // null on 404
  followers(id: string, page: { cursor?: string; limit?: number }): Promise<FilteredPage<WithLocal<SharedAccountSummary>>>;
  following(id: string, page: { cursor?: string; limit?: number }): Promise<FilteredPage<WithLocal<SharedAccountSummary>>>;
  posts(id: string, page: { cursor?: string; limit?: number; kind?: "posts" | "stories" }): Promise<PostsPageResponse>;
  highlights(id: string): Promise<HighlightsResponse>;
  images(id: string): Promise<ImagesResponse>;
  commits(id: string, page: { cursor?: string; limit?: number; includeAnalysis?: boolean }): Promise<AccountCommitsResponse>;
  merges(id: string): Promise<AccountMergesResponse>;
  merge(hash: string): Promise<MergeResponse | null>;
  analysisLookup(req: LookupRequest): Promise<LookupResponse>;
  analysisClaim(req: ClaimRequest): Promise<ClaimResponse>;
  analysisRelease(req: ReleaseRequest): Promise<void>;
  analysisStale(q: StaleQuery): Promise<StaleResponse>;
  analysisHistory(analysisId: string): Promise<AnalysisHistoryResponse>;
  mediaUrls(sha256s: string[], endpoint?: "internal" | "public"): Promise<Record<string, string | null>>;   // batches of 500
}
export type FilteredPage<T> = { items: T[]; nextCursor: string | null; hiddenBanned: number };
export const centrifugeClient: CentrifugeClient;
```
Each method is a thin `cfRequest` call with the protocol schema. Then:

**Banned filter (D45, K6).** For `search`, `followers`, `following`, `lookup` and `account`:
1. Mark each row `banned = await isBannedCentrifugeId(row.id)` (do one call per row; sub-plan 24 may add a batch version later).
2. Read setting `hide_banned_results` from `centrifuge_sync_state` (`"true"` / missing = false).
3. **Off** (default): return everything, with `banned` set (the UI shows a "Banned" badge).
4. **On**: drop banned rows. For the paged lists, if the page is now short and `nextCursor` isn't null, fetch the next page and keep going until the page is full or the end is reached (K6). Stop after 10 extra fetches. `hiddenBanned` = how many rows were dropped. `lookup` / `account` of a banned account return `null`.
5. `hiddenBanned` is returned **in both modes** (in "off" mode it counts banned rows, so lists can say "1 banned account hidden" when sub-plan 25's UI hides them; D50).

**Bans never leave PRM.** No request carries ban information. Tests check that request URLs and bodies the fake receives don't change between a banned and a non-banned run.

### `server/routes/centrifuge.ts`
```ts
export function registerCentrifugeRoutes(app: Express): void;
```
| Route | Calls |
|---|---|
| `GET /api/centrifuge/status` | `getStatus()` (below) |
| `POST /api/centrifuge/sync/push` | `pushNow()`; returns status |
| `POST /api/centrifuge/sync/pull` | `pullNow()`; returns status |
| `POST /api/centrifuge/sync/retry-failed` | `retryFailed()` from push-worker (sub-plan 19 adds it; until merged, answer 501) |
| `PUT /api/centrifuge/settings` | body `{ hideBannedResults?: boolean }` → `setState` |
| `GET /api/centrifuge/accounts/search` | `search` |
| `GET /api/centrifuge/accounts/lookup` | `lookup` |
| `GET /api/centrifuge/accounts/:id` | `account` (404 when null) |
| `GET /api/centrifuge/accounts/:id/followers` · `/following` · `/posts` · `/highlights` · `/images` · `/commits` · `/merges` | same names |
| `GET /api/centrifuge/merges/:hash` | `merge` |
| `POST /api/centrifuge/accounts/:id/track` | `trackLocally(id)` (sub-plan 20) → `{ localId }` |
| `GET /api/centrifuge/analysis/:id/history` | `analysisHistory` |
| `POST /api/centrifuge/media/urls` | `mediaUrls(body.sha256s)` |
| `GET /api/centrifuge/deleted` | `listDeleted()` (sub-plan 20) |
| `POST /api/centrifuge/deleted/:id/restore` | `forgetDeleted(id)`, then `trackLocally(row.centrifugeId)` when it has one |

`analysisLookup`, `analysisClaim`, `analysisRelease` and `analysisStale` are **server-side only** (sub-plan 23 calls them). Don't expose them to the browser.

Register `search` and `lookup` before `:id`. Sub-plan 24 adds ban routes; give it a clear place: end the function with
```ts
  // Sub-plan 24 adds ban routes below this line via registerBanRoutes(app).
```
and import + call `registerBanRoutes` from `server/centrifuge/bans-routes.ts`, which **you create as a stub** (`export function registerBanRoutes(app: Express): void {}` with the "Owned by sub-plan 24" header).

### `server/centrifuge/status.ts`
```ts
export interface CentrifugeStatus {
  enabled: boolean;
  reachable?: boolean;                 // handshake worked within the last 5 minutes
  nickname?: string; shareMode?: string; pullMode?: string; summariesEnabled?: boolean;
  url?: string; instanceUuid?: string;
  lastPulledSeq?: number;
  outbox?: { pending: number; failed: number; conflict: number };
  lastPushError?: string | null; lastPullError?: string | null; failingSince?: string | null;
  applyErrors?: Array<{ seq: number; hash: string; message: string }>;   // apply_error:* keys, newest 20
  subscribedCount?: number;            // count(*) where centrifuge_subscribed
  sharedCount?: number;                // count(*) where centrifuge_id is not null
  mediaJobs?: { pending: number; failed: number };
  analysis?: { skippedExisting: number; openClaims: number; pushed: number };   // counters, see below
  parked?: Array<{ typeName: string; count: number }>;
  deletedCount?: number;
  hideBannedResults?: boolean;
}
export async function getStatus(): Promise<CentrifugeStatus>;
```
Analysis counters are `centrifuge_sync_state` keys `analysis_skipped_existing`, `analysis_open_claims`, `analysis_pushed`. Sub-plan 23 increments them; you only read them (0 when missing). Add them to the `STATE_KEYS` object in **your** file as `ANALYSIS_STATE_KEYS` and export it, so 23 imports the names from you.

Never put the private key in the status. Show `instanceUuid` and `url` only.

### `client/src/lib/centrifuge.ts`
TanStack Query hooks using `getQueryFn` / `apiRequest`, with query keys starting `["/api/centrifuge", ...]`:
```ts
export function useCentrifugeStatus(): UseQueryResult<CentrifugeStatus>;            // refetch every 15 s while the page is open
export function useCentrifugeSearch(q: string, type?: string): UseQueryResult<...>;  // enabled when q.length >= 2; 300 ms debounce in the caller
export function useCentrifugeAccount(id: string | null): UseQueryResult<...>;
export function useCentrifugeFollowers(id: string, kind: "followers" | "following"): UseInfiniteQueryResult<...>;
export function useCentrifugePosts(id: string, kind?: "posts" | "stories"): UseInfiniteQueryResult<...>;
export function useCentrifugeImages(id: string): UseQueryResult<...>;
export function useCentrifugeCommits(id: string, includeAnalysis: boolean): UseInfiniteQueryResult<...>;
export function useCentrifugeMerges(id: string): UseQueryResult<...>;
export function useTrackLocally(): UseMutationResult<{ localId: string }, Error, string>;
export function useMediaUrls(sha256s: string[]): UseQueryResult<Record<string, string | null>>;   // dedupe and batch
export function shortHash(h: string): string;   // first 7 chars
```
Import the response types from `@centrifuge/protocol` (it's a pure package and works in the browser, B19). Put `CentrifugeStatus` in `shared/centrifuge-status.ts` (new file, yours) so the server and client share it.

### `client/src/pages/centrifuge-settings.tsx`
Use the same layout components as the other settings pages (Card, Badge, Button, Switch from `@/components/ui`). Sections, top to bottom:
1. **Connection:** nickname, URL, instance uuid, reachable ✅/⚠, share mode, pull mode, summaries on/off. Text under it: "Share mode, pull mode and summary work are set by your Centrifuge admin." *(There's no data-port route to change them; `// DECISION:` comment. PLAN §6.1 says pull mode can be set in PRM Settings; that needs a new Centrifuge route and is left for later.)*
2. **Sync:** last pulled seq; outbox pending / failed / conflict; media jobs pending / failed; last push error, last pull error, failing since. Buttons **Push now**, **Pull now**, **Retry failed**. Each shows a toast with the result.
3. **Apply errors:** table of seq, short hash, message (hidden when empty).
4. **Accounts:** shared count, subscribed count.
5. **Analysis:** jobs skipped because a result existed, open claims, results pushed, summaries enabled.
6. **Parked accounts:** table of old type name and count, with the text from PLAN §8 ("These accounts are hidden until Centrifuge lists their type").
7. **Deleted accounts:** count, and a list (from `/api/centrifuge/deleted`) with **Restore** on each. Restore calls the restore route and toasts.
8. **Banned accounts:** a placeholder `<div id="centrifuge-banned-section" />` and a comment `{/* Sub-plan 24 renders <BannedAccountsSection /> here. */}`. Create `client/src/components/centrifuge/banned-accounts-section.tsx` as a stub that renders nothing (header "Owned by sub-plan 24"), import it and render it here. Also create `client/src/components/centrifuge/ban-account-dialog.tsx` as a stub with header "Owned by sub-plan 24" that exports `BanAccountDialog` with exactly the props in sub-plan 24 (`open`, `onOpenChange`, `target`, `onBanned?`) and renders `null`. Sub-plan 25 imports it while 24 is still being built.
9. **Search results:** switch "Hide banned accounts in Centrifuge results" (off by default) → `PUT /api/centrifuge/settings`.

When `status.enabled` is false the page shows one card: "Centrifuge is off. Set `CENTRIFUGE_ENABLED=true` and the connection in `.env`, then restart PRM." and nothing else.

## Tests
Server (vitest + supertest against the Express app with routes registered, and sub-plan 18's fake Centrifuge):
- each proxy route returns the fake's data with `localId` filled for a local account and null otherwise;
- disabled → every route 404 `centrifuge_disabled`, status `{ enabled: false }`;
- fake stopped → 503 `centrifuge_unreachable`;
- bad query → 400 before any request reaches the fake (`fake.requests` empty);
- unauthenticated → 401 (whatever `requireAuth` returns today);
- **K6:** with `hide_banned_results = true` and `isBannedCentrifugeId` mocked (`vi.mock`) to ban 3 of the first page's 5 rows and the fake paging 5 at a time, `followers` returns a full page from two fetches and `hiddenBanned = 3`; at the end of the list it returns a short page with `nextCursor: null`;
- the fake receives identical requests with and without bans (bans never leave PRM);
- status never contains the private key (search the JSON for it);
- `mediaUrls` with 1200 hashes makes three requests.

Client: no test runner for React in PRM today; check the page by hand (start PRM with the fake or a dev Centrifuge) and put a screenshot path in your report.

## Done when
- [ ] Tests pass, `npm run check` and `npm run build` pass.
- [ ] The Settings → Centrifuge page renders in both enabled and disabled states.
- [ ] `bans-routes.ts`, `banned-accounts-section.tsx` and `ban-account-dialog.tsx` stubs exist for sub-plan 24.
- [ ] `ANALYSIS_STATE_KEYS` is exported for sub-plan 23.
