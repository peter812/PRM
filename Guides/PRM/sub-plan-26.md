# Sub-plan 26 — PRM bootstrap and live integration

| | |
|---|---|
| Wave | P3 (last) |
| Repo | `C:\Repos\PRM` (tests also start the Centrifuge apps from `C:\Repos\Centrifuge`) |
| Needs | 22, 23, 24, 25 merged into PRM. Centrifuge 17 merged (the e2e compose and a working server). |
| Blocks | – |
| PLAN.md | §15.6 (all), §9.5, §16 phases 5 and 9, D24, D46, D47, R7 |

## Goal
1. `npm run centrifuge:bootstrap` loads an existing PRM's data into Centrifuge in four steps (PLAN §15.6). It can be re-run safely and resumes where it stopped.
2. A **live integration test** runs a real Centrifuge with **two real PRM instances** (Desk and Laptop) and checks the whole flow end to end.
3. A hand-run **e2e checklist** for the UI.

## Read first
- `split-plan.md`: R1–R7
- `PLAN.md` §15.6, §9.5
- `sub-plan-17.md`: `docker-compose` test profile, `test/e2e/two-instances.test.ts` (copy how it starts the apps on random ports)
- `sub-plan-18.md`: the `bootstrap.ts` stub, `bootstrap-cli.ts`, `migrateAccountTypes`, `centrifuge_state`
- `sub-plan-19.md`: `ensureAccountCreated`, `enqueueFullAccount`, `uploadOriginal`, `mayPushAccount`, `pushNow`
- `sub-plan-20.md`: `subscribeAccounts`, `pullNow`
- `sub-plan-21.md`: `centrifugeClient.lookup`, `analysisLookup`
- `sub-plan-22.md`: `enqueueFullPost`, `enqueueFullHighlight`
- `sub-plan-23.md`: `targetForPhoto`, `targetForPost`, `targetForAccount`, the `*ToCf` converters, `afterAnalysisJob`, `storeResult`
- In PRM: how `profile-image.ts` keeps old profile pictures (the table or column that lists them, and their PRM-S3 keys), and the S3 read helper (`grep -rn "GetObjectCommand" server`)

## You own
- `server/centrifuge/bootstrap.ts` (replace 18's stub; the new signature below adds options and a return value, and `bootstrap-cli.ts` is the only caller)
- `server/centrifuge/bootstrap-steps/` (new): `types.ts`, `accounts.ts`, `subscribe.ts`, `analysis.ts`
- `test/centrifuge/bootstrap/**`
- `test/centrifuge/live/**` (new: the live integration test and its helpers)
- `docs/centrifuge-e2e-checklist.md` (new)
- `docs/centrifuge-bootstrap.md` (new)
- `package.json` script `test:live` only

## Shared files you may edit
| File | Change |
|---|---|
| `server/centrifuge/bootstrap-cli.ts` (18) | Pass `--restart` and print the step results. Nothing else. |
| `package.json` | Add `"test:live": "vitest run test/centrifuge/live"`. Nothing else. |
| `vitest.config.ts` | Exclude `test/centrifuge/live/**` from the default `npm test` run. Nothing else. |
| `server/centrifuge/status.ts` (21) | Add `bootstrap?: { step: number; done: number; total: number; finishedAt: string \| null }` to `CentrifugeStatus`, read from `centrifuge_state`. Nothing else. |
| `client/src/pages/centrifuge-settings.tsx` (21) | In the Sync section, one line: "Bootstrap: step 2 of 4 · 1,204 / 5,310" or "Bootstrap finished {date}". Nothing else. |

If you find a bug in another sub-plan's code, fix the smallest thing that works, add a test for it, and list it under **Fixes in other files** in your report (file, line, what and why).

## Rules
- The CLI refuses to run when `CENTRIFUGE_ENABLED` isn't `true`: print "Centrifuge is disabled" and exit 1. It also refuses when `getHandshake(true)` (18) throws or returns null: print the error and exit 1.
- **Re-runnable.** Every step keeps a cursor in `centrifuge_state` (`bootstrap_step1_done`, `bootstrap_step2_cursor`, `bootstrap_step3_done`, `bootstrap_step4_cursor`). On restart a step continues after its cursor. `--restart` clears the cursors.
- **Batches:** 100 accounts per transaction in step 2; call `pushNow()` after each batch and wait for the outbox to drain below 500 rows before the next one. Never load all accounts into memory: page by `id` (`where id > $cursor order by id limit 100`).
- **Share mode:** only accounts where `mayPushAccount` is true. Others are skipped (stubs referenced by them are still created by 19's builders as usual).
- **Banned and deleted:** skip accounts with `banned_at` set and accounts whose `centrifuge_id` is blocked (`isBlocked`).
- Existing local history stays local. Never push old `social_account_history` rows as commits.
- Never change PRM behaviour when Centrifuge is disabled (R7). Bootstrap is only run by hand.
- Log one line per batch (`[bootstrap] step 2: 1200/5310 accounts, 38 media uploaded, 2 failed`). Failures of one account are logged and skipped, never stop the run. At the end, print a summary table per step.

## Files

### `bootstrap-steps/types.ts`
```ts
export interface StepResult { step: 1 | 2 | 3 | 4; done: number; skipped: number; failed: number; notes: string[] }
export type Progress = (done: number, total: number) => void;
```

### `bootstrap.ts`
```ts
export async function runBootstrap(opts: { steps?: number[]; restart?: boolean; log?: (s: string) => void }): Promise<StepResult[]>;
```
Runs the chosen steps (default `[1, 2, 3, 4]`) in order. Writes `bootstrap_progress` to `centrifuge_state` as `{ step, done, total, finishedAt }` after every batch (21's status reads it). Update `bootstrap-cli.ts` (18) to pass `--restart` and print the results.

### Step 1 — `accounts.ts` `runTypeMigration()`
Call `migrateAccountTypes()` (18). It already runs on startup; calling it here again is a no-op check. Report `remapped` and `parked`. Set `bootstrap_step1_done`.

### Step 2 — `accounts.ts` `runAccountStep(p: { log; onProgress }): Promise<StepResult>`
For each account (paged, rules above):
1. If `centrifuge_id` is already set and an outbox create row or a pushed commit exists → treat as **found**.
2. Else `centrifugeClient.lookup({ type: typeSlug, pk: instagramUserId })` if there is a PK, else `{ type, username }`.
3. **Not found:**
   - `ensureAccountCreated(tx, id, "bootstrap", account.updatedAt)`, then `enqueueFullAccount(tx, id, "bootstrap")`.
   - **Old profile pictures**: read every old picture PRM keeps for this account from PRM-S3, oldest first, and `uploadOriginal` each one (quality from the same LQ/HQ check `profile-image.ts` uses). For each uploaded picture enqueue an image op through `enqueueAccountChanges` with `extraOps: [imageMediaOp(...)]` and `observedAt` = when PRM first saw that picture. The current picture last.
   - Posts and highlights: for each post `enqueueFullPost(tx, postId, "bootstrap")`, for each highlight `enqueueFullHighlight(tx, highlightId, "bootstrap")`. Their media go up through `uploadOriginal` inside 22's builders.
4. **Found:** push one **observation** commit: `enqueueFullAccount(tx, id, "bootstrap")` (19 skips the create when one exists). Set the commit's `observedAt` to `account.updatedAt`, so Centrifuge's "newest observedAt wins" picks the right value. For the picture: upload the local copy; if local is HQ and Centrifuge's current is LQ of the same picture, pass `replaces` (HQ beats LQ). Posts the same as "not found" (22's builders send a create only when the post isn't on Centrifuge).
5. Save the cursor after each batch.
An account that fails (upload error, bad data) → `failed++`, log the id and reason, keep going.

### Step 3 — `subscribe.ts` `runSubscribeStep()`
`subscribeAccounts(ids)` (20) for every local account with `centrifuge_subscribed = false`, not banned, in batches of 200. Then `pullNow()` once. Set `bootstrap_step3_done`.

### Step 4 — `analysis.ts` `runAnalysisStep(p): Promise<StepResult>`
For each shared photo, post and account (in that order, paged):
1. Build targets with `targetForPhoto` / `targetForPost` / `targetForAccount` (23). `null` → skip.
2. Group 500 targets per call: `centrifugeClient.analysisLookup({ targets, kinds })`, kinds = the kinds PRM has a **local** result for (face rows → `faces`; `ocrData` → `ocr`; `imageDescription` → `description`; `metadata` → `metadata`; `videoTranscript` → `transcript`; `aiSummary` → `post_summary` / `account_summary`; a linked account face → `account_face`).
3. For each local result:
   - Centrifuge has **none** for that target/kind → push ours: call `afterAnalysisJob(...)` (23) with the converted result (`*ToCf`), its model (or `DEFAULT_MODELS[kind]`), and `basedOn`, `subOf` and `localAccountId` straight from the `ResolvedTarget`.
   - Centrifuge has one with the **same `basedOn` and an identical result** (compare `JSON.stringify` of the parsed result with sorted keys) → don't push. Count it as a confirmation (PLAN §15.6).
   - Same `basedOn`, **different result** → push ours too; both stay as alternates (§9.5). For summaries, D46 keeps ours shown locally.
   - Centrifuge's result is for a **newer** `basedOn` → don't push; `storeResult(tx, current, { pulled: true })` so the local copy updates (D47 for media kinds; D46 for summaries).
4. Never push a pulled result (23's `afterAnalysisJob` already refuses).
5. Save the cursor after each group.

### `docs/centrifuge-bootstrap.md`
For the user: what it does, how long it takes (one line per 1,000 accounts from your test run), how to run it, how to resume, how to read the progress line in Settings, and what to do with failures.

## Tests

### Unit (`test/centrifuge/bootstrap/`, against 18's fake Centrifuge)
- CLI exits 1 when disabled, and when the handshake fails (fake stopped).
- Step 2, not found: one create, one set, the old profile pictures uploaded in order with their `observedAt`s, all posts and highlights enqueued.
- Step 2, found: no create, one observation commit with `observedAt = updatedAt`; an HQ local picture against an LQ remote one sends `replaces`.
- Step 2 skips private accounts in `public` mode, banned accounts and blocked ids.
- Step 2 resumes: kill after batch 1 (throw from a stubbed `pushNow`), re-run, and no account is enqueued twice.
- Step 3 subscribes only unsubscribed, not-banned accounts.
- Step 4: none on Centrifuge → pushed; identical → not pushed; different → pushed; newer remote → `storeResult` called, not pushed. A pulled local result is never pushed.
- Running all four steps twice makes no new outbox rows the second time.

### Live (`test/centrifuge/live/two-prm.test.ts`, run with `npm run test:live`)
Setup (`live/setup.ts`):
1. Start Postgres and MinIO with the Centrifuge test compose profile (17). Skip the whole file with a clear message when Docker isn't available.
2. Start the Centrifuge admin and data apps from `C:\Repos\Centrifuge` (path from env `CENTRIFUGE_REPO`, default `../Centrifuge`) on random ports, set up an admin, storage, and two instances **Desk** (`all`) and **Laptop** (`public`); keep their keys.
3. Start **two PRM servers** from this repo on random ports, each with its own Postgres database and its own PRM-S3 bucket in the same MinIO, `CENTRIFUGE_ENABLED=true` and its instance's keys.
4. Seed Desk's PRM with fixtures: 20 accounts (2 private), 50 posts with images, 3 highlights, follow edges, a few analysis results (faces, OCR, a post summary).

Scenario (one `it` per step, in order):
1. Both PRMs handshake; `/api/centrifuge/status` says connected.
2. Desk runs `runBootstrap()` → Centrifuge has the 18 public accounts + stubs, the posts, highlights and media; the 2 private ones too (Desk is `all`).
3. Laptop searches Centrifuge and finds them; Laptop's search hides the 2 private ones (`public` mode). Laptop **tracks** one account → its posts, images and analysis arrive.
4. Laptop's image task for a post image that Desk already analysed **skips** (gate lookup) and the result is stored with Desk's attribution.
5. Laptop and Desk both start `faces` on a new image at the same time → one runs, the other skips with `taken`, then gets the result later.
6. Desk edits a bio while Laptop edits the same bio → one gets the 409; resending with `expectedHeadHash` works.
7. Desk scrapes a follower change → Laptop's pull applies it; the history entry on Laptop shows Desk's nickname and a valid ✅ hash.
8. Desk merges two duplicates → Laptop's old link redirects to the survivor.
9. Laptop **bans** an account → its local data is gone, the shell stays hidden, a later pull doesn't bring it back, and Desk sees no change.
10. Turn Centrifuge off on Laptop and restart it → PRM makes no request to Centrifuge (count requests in the Centrifuge data app's request log: zero from Laptop), and PRM pages work as before.
11. Re-run Desk's bootstrap → no new commits.

### `docs/centrifuge-e2e-checklist.md`
A checklist for a person to run by hand, with the two live PRMs from the setup left running (`npm run test:live -- --keep`): every PLAN §15.5 UI item, the Settings page, the ban dialog and banned list, the conflict dialog, the bootstrap progress line, and "Centrifuge off looks exactly like before". One line per item with the expected result.

## Done when
- [ ] Unit tests pass. `npm test`, `npm run check` and `npm run build` pass.
- [ ] `npm run test:live` passes on a machine with Docker (paste the output in your report).
- [ ] Running the bootstrap twice makes no new commits.
- [ ] The e2e checklist exists and you ran it once; your report lists any item that failed.
- [ ] Your report lists every **Fix in other files**.
