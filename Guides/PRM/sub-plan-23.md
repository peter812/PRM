# Sub-plan 23 — PRM analysis hooks

| | |
|---|---|
| Wave | P2 |
| Repo | `C:\Repos\PRM` |
| Needs | 19, 20, 21 (merged into PRM) |
| Blocks | 26 |
| PLAN.md | §9 (all), §15.2 (model columns), §15.3 "Analysis", §15.4 step 4 "Analysis", D29–D38, D46, D47 |

## Goal
Each piece of analysis is computed once across all instances:
1. **Before** an image task or a summary job runs, ask Centrifuge. If a result exists, store it and skip the job. If someone else holds a claim, skip for now. Otherwise claim it and run.
2. **After** the job, push the result as an `analysis` sub commit.
3. **On pull**, store results from other instances: newest wins (D47), except summaries, where this PRM's own result for the current version wins (D46).
4. Pulled **faces** go through a new path that cuts crops locally and feeds face review (§9.2).
5. **Account summaries** are driven by Centrifuge's stale list instead of local invalidation (§9.6).

## Read first
- `split-plan.md`: R1–R7, B21
- `PLAN.md` §9, §15.3 "Analysis", §15.4 step 4
- `sub-plan-2.md`: `analysis.ts` (kinds, `analysisResultSchemas`, `AnalysisTarget`, `formatTarget`, `analysisEntityId`, `MEDIA_KINDS`, `SUMMARY_KINDS`, `MODEL_RE`), `api/analysis.ts`, the `analysis` op and `validateCommitShape` rules for analysis
- `sub-plan-15.md` (Centrifuge side: lookup, claim, release, stale, current/alternates)
- `sub-plan-18.md`: the stubs `analysis/apply.ts` and `analysis/gate.ts` (**keep their signatures**), `centrifuge_analysis_history`, model columns, `photos.centrifuge_analysis`, `faces.centrifuge_analysis_id`/`face_index`/`model`
- `sub-plan-19.md`: `ids.ts`, `share.ts`, outbox drafts
- `sub-plan-21.md`: `centrifugeClient.analysisLookup/Claim/Release/Stale/History`, `ANALYSIS_STATE_KEYS`
- In PRM: `server/task-worker.ts` (dispatch ~line 270–295 and each `processAnalyzeImg*` / `processTranscribeVideo`), `server/summary-queue.ts` (`enqueueSummaryJob`, `runPostSummaryJob`, `savePostSummary`, `runAccountSummaryJob`, `claimNextSummaryJob`, `runFixNotes`), `server/recognition.ts` (`runFaceRecognition`, `autoAssignFaces`, `associateProfileFaces`, `relinkIdentity`), `server/banned-actions.ts`, `shared/schema.ts` (`photos`, `faces`, `historicalAccountSummaries`, `summaryJobs`)

## You own
- `server/centrifuge/analysis/gate.ts`, `server/centrifuge/analysis/apply.ts` (replace stub bodies; keep signatures)
- new `server/centrifuge/analysis/targets.ts`
- new `server/centrifuge/analysis/convert.ts` (pure)
- new `server/centrifuge/analysis/pulled-faces.ts`
- new `server/centrifuge/analysis/stale-summaries.ts`
- new `server/centrifuge/analysis/history.ts`
- `test/centrifuge/analysis/**`

## Shared files you may edit
| File | Change |
|---|---|
| `server/task-worker.ts` | In each of `processAnalyzeImgFace`, `processAnalyzeImgOcr`, `processAnalyzeImgLlm`, `processAnalyzeImgMetadata`, `processTranscribeVideo`: one `beforeAnalysisJob` call at the top (return `"skipped: centrifuge"` when it says `"skip"`) and one `afterAnalysisJob` call after the local result is saved. `processAnalyzeImgFull` calls the others; check it doesn't double-gate. Nothing else. |
| `server/summary-queue.ts` | Same two hooks in `runPostSummaryJob` and `runAccountSummaryJob`. In `runFixNotes` (the "append" fix flow), one call to `pushAppendedFix(...)`. In `startSummaryRunner`, one call to `startStaleSummaryPoller()`. Report the model as `name:size` (see Rules). |
| `server/recognition.ts` | Export one new function `insertPulledFaces` only if `pulled-faces.ts` can't do it without private helpers; prefer importing existing exports. |
| `server/routes/summaries.ts` | The "Regenerate" path (line ~382): after saving, call `afterAnalysisJob`. Nothing else. |

## Rules
- Everything is a no-op when `centrifugeEnabled()` is false: `beforeAnalysisJob` returns `"run"`, `afterAnalysisJob` returns.
- **Never push** a result that came from Centrifuge. Mark pulled rows (`faces.centrifuge_analysis_id` not null; `photos.centrifuge_analysis[kind]` = pulled hash; posts/accounts: `centrifuge_analysis_history` row with `is_own = false` for the stored result). `afterAnalysisJob` checks this and returns.
- **Share mode:** push only when `mayPushAccount(localAccountId)` is true. Lookups and claims are still made in every mode (reading is fine; claims are lost if you never push, so in `none` mode **don't claim**: `beforeAnalysisJob` does lookup only and returns `"run"` when nothing exists).
- **`banned_actions`** (PLAN §9.6): if the account's processing is banned locally for that job, the job doesn't run today, so the hooks are never reached. Also skip stale-list items for those accounts.
- **Models (D31):** every result's `model` must match `MODEL_RE` (`name:size`). PRM-Compute's responses already include a model; if a field is missing, use the constant from `convert.ts` (`DEFAULT_MODELS`, e.g. `faces: "buffalo_l:r50"`), and write the same string into the local model column. For summaries use the Ollama model tag as is (it's already `name:size`, e.g. `llama3.1:8b`). Update the local columns `photos.image_description_model`, `ocr_model`, `metadata_model`, `faces.model`, `social_account_posts.video_transcript_model`, `aiSummaryModel` when the local job saves.
- **Targets:** media kinds → `formatTarget("media", photo.fileHash)`; `post_summary` → `post:<cfPostId>`; `account_summary` / `account_face` → `account:<cfAccountId>`. If the photo has no `fileHash`, or the post/account has no `centrifuge_id` yet, skip Centrifuge entirely (`"run"`, and no push). `// DECISION:` comment.
- **`basedOn`:** media kinds → the sha256. Post summary → the post's `head_commit_hash`. Account summary → the account's `head_commit_hash`. If the head is null, skip the push.
- **`subOf`:** media kinds → the first post that uses the image (`photos` → post link; if none, the account whose profile picture it is, `entityType: "social_account"`). Summaries → the post / account itself.

## Files

### `server/centrifuge/analysis/targets.ts`
```ts
export interface ResolvedTarget { target: AnalysisTarget; basedOn: string; subOf: { entityType: "social_account" | "post"; localEntityId: string }; localAccountId: string }
export async function targetForPhoto(photoId: string): Promise<ResolvedTarget | null>;
export async function targetForPost(postId: string): Promise<ResolvedTarget | null>;
export async function targetForAccount(accountId: string): Promise<ResolvedTarget | null>;
/** Reverse: find the local photo / post / account rows for a target. A media target can match several photos (same sha in two posts). */
export async function localRowsForTarget(t: AnalysisTarget): Promise<
  { type: "media"; photoIds: string[] } | { type: "post"; postId: string | null } | { type: "account"; accountId: string | null }>;
```

### `server/centrifuge/analysis/convert.ts` (pure)
One pair of functions per kind, between PRM's stored shape and the protocol's result schema:
```ts
export const DEFAULT_MODELS: Record<AnalysisKind, string>;
export function facesToCf(rows: Face[]): FacesResult;             export function facesFromCf(r: FacesResult): PulledFace[];
export function ocrToCf(photo: Photo): OcrResult;                 export function ocrFromCf(r: OcrResult): Photo["ocrData"];
export function descriptionToCf(photo: Photo): DescriptionResult; export function descriptionFromCf(r): string;
export function metadataToCf(photo: Photo): MetadataResult;       export function metadataFromCf(r): Pick<Photo, "metadata" | "ogMetadata">;
export function transcriptToCf(v: VideoTranscript): TranscriptResult; export function transcriptFromCf(r): VideoTranscript;
export function postSummaryToCf(s: PostAiSummary): PostSummaryResult; export function postSummaryFromCf(r, appended): PostAiSummary;
export function accountSummaryToCf(s: AccountAiSummary): AccountSummaryResult; export function accountSummaryFromCf(r): AccountAiSummary;
export function accountFaceToCf(p: { imageSha256: string; faceIndex: number }): AccountFaceResult;
```
- Faces: embeddings go through the protocol's `encodeEmbedding` / `decodeEmbedding`. `face_index` is the face's position in the result array (sort by bbox x then y before pushing so it's stable).
- Every `*ToCf` output must pass `analysisResultSchemas[kind].parse` (test it). If PRM's stored shape lacks a required field, fill the protocol's default and add a `// DECISION:`.

### `server/centrifuge/analysis/gate.ts`
Keep the stub signatures from sub-plan 18.

`beforeAnalysisJob({ target, kind, localAccountId })`:
1. Off → `"run"`.
2. `centrifugeClient.analysisLookup({ targets: [target], kinds: [kind] })`.
3. Result exists → `storeResult(tx, current, { pulled: true })` (see apply.ts), bump `analysis_skipped_existing`, return `"skip"`.
   - Exception: faces whose `model` differs from `DEFAULT_MODELS.faces` → `"run"` (PLAN §9.2, last paragraph).
4. A live claim by another instance → return `"skip"`. The task is re-queued by the existing retry logic? **Check** how `task-worker.ts` handles a returned string: if a skipped task is marked done, add the photo to a small in-memory retry list in `gate.ts` (`retryAfterClaim(photoId, kind, expiresAt)`) that re-enqueues the same task type at `expiresAt + 1 min`. Write which one you did in the report.
5. Share mode `none` → `"run"` without claiming.
6. `analysisClaim({ target, kind })`:
   - `claimed` → bump `analysis_open_claims`, remember the claim in a `Map<target:kind, expiresAt>`, return `"run"`.
   - `taken` → same as step 4.
   - `exists` → same as step 3.
7. Any Centrifuge error (`CentrifugeUnreachableError`, 5xx) → `"run"`. Analysis must never stall because Centrifuge is down. Log once per minute, not per job.

`afterAnalysisJob({ target, kind, model, basedOn, result, localAccountId, subOf })`:
1. Off, or `mayPushAccount` false, or the stored result is a pulled one → if we hold a claim, `analysisRelease` it; return.
2. `result` → `analysisResultSchemas[kind].parse` (throw away and log if it fails; release the claim).
3. Enqueue an outbox draft: `entityType: "analysis"`, `entityId: analysisEntityId(target, kind)`, `localEntityId: analysisEntityId(...)` (19's builder treats analysis drafts as "id already Centrifuge"), `subOf: { entityType, entityId }` where `entityId = await cfPostId(localEntityId)` or `cfAccountId(localEntityId)` (19's worker does **not** map `subOf`, so you do it here. Targets without a `centrifuge_id` were already skipped by `targets.ts`), `source: "prm-compute"` (media kinds) or `"ai-summary"` (summaries), `observedAt: now`, `ops: [{ op: "analysis", target, kind, model, basedOn, result }]`. Analysis never 409s, so `parentHash` can be whatever 19 fills.
4. Pushing the result releases the claim server-side. Remove it from the map, bump `analysis_pushed`, decrement `analysis_open_claims`.
5. Insert into `centrifuge_analysis_history` with `is_own = true`, `target`, `kind`, `based_on`, `model`, `result`, `accepted_at = now` and `commit_hash = "local:" + <outbox row id>` (`enqueueCommit` returns the row id; the real hash is only known when 19 signs it, and D46 needs only target, kind and `based_on`). This is how D46 knows "this PRM made one for this version". When the commit later comes back on pull as our own, 20 just confirms it and doesn't call you.

Also export:
```ts
/** The append-fix flow: push an upsert on `appended` for the post_summary entity. */
export async function pushAppendedFix(p: { postId: string; fix: { id: string; text: string; createdAt: string } }): Promise<void>;
```

### `server/centrifuge/analysis/apply.ts`
Keep the stub signatures.
```ts
/** Shared by gate (lookup results), pull (commits) and snapshots. */
export async function storeResult(tx: DbExec, a: AnalysisCurrent | { target; kind; model; basedOn; result; appended?; commitHash; authorNickname }, opts: { pulled: true }): Promise<"stored" | "history_only">;
```
Rules, per kind:
- **Media kinds (D47, newest wins):** for every photo that matches the target (`localRowsForTarget`), write the field (`ocrData`, `imageDescription`, `metadata` + `ogMetadata`, or the post's `videoTranscript` for every post whose video sha matches) and its model column, and set `photos.centrifuge_analysis[kind] = commitHash`. Faces → `pulled-faces.ts`. Re-index vectors the same way the local job does after saving (find the call in each `process*` function and call the same thing).
- **Summaries (D46, own-first):** look in `centrifuge_analysis_history` for an `is_own = true` row with the same target, kind and `basedOn`. If one exists → `"history_only"`: insert the pulled result as a history row only. Otherwise write `aiSummary`, `aiSummaryAt`, `aiSummaryModel` (`appended` is merged in by `postSummaryFromCf`). If the pulled result's `basedOn` is for a **newer** version than our own local result (different `basedOn` and the commit is newer), it wins.
- **Account summary:** also insert into `historical_account_summaries` (that table is filled from analysis history now, PLAN §15.3).
- **`account_face` (D29):** find the local `faces` row for `(imageSha256 → photo, faceIndex)`; if the account isn't `noFace`, link that face's group to the account with `relinkIdentity({ socialAccountId }, group)`. If the face isn't there yet (crop not cut), store it in `centrifuge_analysis_history` and retry from `onPulledImageLocal`.
- Always insert one `centrifuge_analysis_history` row (`is_own: false`, `commit_hash`, `author_nickname`, `model`, `based_on`, `result`), unique on `commit_hash`. A repeat is a no-op.

`applyAnalysisCommit(tx, c)`: if the commit has an `analysis` op → `storeResult`. If it has only `upsert appended` ops → merge the fixes into the post's `aiSummary.appended` (by fix id). Also insert a `social_account_history` row with `is_analysis = true`, `analysis_kind`, `analysis_model`, `origin: "remote"`, `commit_hash`, so sub-plan 25's "Show analysis updates" toggle can list it.

`applyAnalysisCurrent(tx, items)`: `storeResult` each (used by `trackLocally` and `applyPostSnapshots`). Skip faces whose image isn't local yet. They're applied by `onPulledImageLocal`.

`onPulledImageLocal(photoId)`: called by 20's media jobs when an original lands. Find the photo's sha (`fileHash`). Select `centrifuge_analysis_history` rows with `is_own = false` and `(target = "media:<sha>", kind = "faces")`, newest `accepted_at` first, take the first; if its `commit_hash` differs from `photos.centrifuge_analysis.faces`, run `insertPulledFaces`. Then do the same for `account_face` rows whose `result.imageSha256` is this sha (target is `account:<id>`). Idempotent: running it twice changes nothing.

### `server/centrifuge/analysis/pulled-faces.ts`
```ts
export async function insertPulledFaces(tx: DbExec, p: { photoId: string; analysisId: string; commitHash: string; model: string; faces: PulledFace[] }): Promise<string[]>;   // returns new face ids
```
1. If the photo already has faces with `centrifuge_analysis_id = analysisId` and the same commit → return [] (idempotent).
2. Delete the photo's earlier **pulled** faces (never local ones).
3. For each face: cut the crop from the bbox the same way PRM-Compute's crops are stored today (find how crops are saved: `grep -rn "crop" server/recognition.ts server/task-worker.ts`). Insert a `faces` row with the pulled embedding, bbox, scores, `model`, `centrifuge_analysis_id`, `face_index`, and `personface_uuid` **null**.
4. After the transaction: `autoAssignFaces(newIds)` and re-index the face vectors the same way `runFaceRecognition` does.
5. If this photo is an account's current profile picture, call whatever `associateProfileFaces` does for one account (check for a per-account variant; if none, leave it to the scheduler).

### `server/centrifuge/analysis/stale-summaries.ts`
```ts
export function startStaleSummaryPoller(): void;   // every 10 min, and once 1 min after startup
```
- Only when Centrifuge is on and the handshake says `summariesEnabled`.
- `analysisStale({ kind: "account_summary", limit: 50 })` and `({ kind: "post_summary", limit: 50 })`. For each item whose target maps to a local account/post (and whose processing isn't banned): `enqueueSummaryJob(...)` the same way PRM does for a local invalidation. The job then goes through `beforeAnalysisJob`, which claims it.
- **Stop** local invalidation from queueing account summaries when Centrifuge is on: find where `aiSummaryInvalidated` is set and the job enqueued, and gate the enqueue with `!centrifugeEnabled()`. (That's an edit in `summary-queue.ts`. It's in your shared-edit list.)

### `server/centrifuge/analysis/history.ts`
```ts
/** For sub-plan 25: alternates and history for one analysis, merged from Centrifuge + local rows. */
export async function analysisHistoryFor(p: { target: AnalysisTarget; kind: AnalysisKind }): Promise<Array<{ commitHash: string; basedOn: string; model: string; nickname: string; acceptedAt: string; isOwn: boolean; isShown: boolean; result: unknown }>>;
```
Add a route `GET /api/centrifuge/analysis/history?target=&kind=` that calls it. Register it from `registerCentrifugeRoutes` by adding **one line** there (`routes/centrifuge.ts` is 21's file; a one-line edit is allowed, and say so in the report).

## Tests
`test/centrifuge/analysis/` with the test DB, the fake, and PRM-Compute mocked (`vi.mock` on `computeFetch`):
- **convert:** each `*ToCf` passes the protocol schema; `fromCf(toCf(x))` round-trips the shared fields; face order is stable.
- **gate:**
  - lookup hit → `"skip"`, the result is stored, `computeFetch` never called;
  - claim taken → `"skip"`;
  - claim won → `"run"`, then `afterAnalysisJob` writes one analysis outbox row;
  - Centrifuge down → `"run"`;
  - share mode `none` → no claim, no push;
  - pulled result → `afterAnalysisJob` pushes nothing;
  - off → nothing touches the fake.
- **D46:** own local summary for version V and a pulled summary for V → own stays shown, pulled goes to history; pulled for V+1 → pulled is shown.
- **D47:** two OCR results, the newer replaces the older.
- **faces:** pulled faces are inserted with null `personface_uuid` and `centrifuge_analysis_id` set; a second apply of the same commit adds nothing; local faces are never deleted.
- **account_face:** links the group when the face exists; waits and links from `onPulledImageLocal` when it doesn't; `noFace` accounts ignore it.
- **stale poller:** enqueues local summary jobs for stale items; skips banned-action accounts; local invalidation no longer enqueues account summaries when on.
- **append fix:** produces an `upsert appended` commit with `parentHash` non-null.

## Done when
- [ ] Tests pass. `npm run check` and `npm run build` pass. With Centrifuge off, PRM's existing analysis behaviour is unchanged (R7).
- [ ] `analysis/apply.ts` and `analysis/gate.ts` signatures are unchanged.
- [ ] Each hook site in `task-worker.ts` and `summary-queue.ts` is listed in your report with its line number.
- [ ] Your report says how claim-skipped tasks get retried (step 4).
