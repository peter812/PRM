# First-Time Setup Flow: Plan

This plan replaces the current linear 7-step wizard (`client/src/components/unified-setup-dialog.tsx`) with the branching flow from the canvas. Most screens already exist as stage components or settings pages. The work is mostly re-sequencing them, adding two yes/no branches, splitting two pages so their parts can be reused, and writing a few new screens.

## 1. Where things stand today

| Piece | Today |
|---|---|
| Entry | `welcome-page.tsx` creates the account, then renders `UnifiedSetupContent` until `onboarding_completed` or `onboarding_dismissed` is set |
| Engine | `STAGES` array, numeric `currentStep`, free jumping in the sidebar, "Skip Step" = Next |
| Persistence | `GET/POST /api/setup/onboarding-status` (`server/routes/setup-services.ts:273`) stores `onboarding_completed`, `onboarding_dismissed`, `onboarding_step` (number) |
| Stages | services → ai → data-types → tracking → experimental → import → complete |
| Also mounted at | `/settings/setup` (`UnifiedSetupPage`) |

## 2. Canvas node → implementation map

| # | Canvas node | Source to reuse | Work |
|---|---|---|---|
| 1 | Welcome! | none | **New** `stage-welcome.tsx`: greeting and a short "what we'll set up" list (can reuse `FEATURES` from `welcome-page.tsx`) |
| 2 | Let's get your services set up | `stage-services.tsx` | Split into three sub-steps (below) |
| 2a | PRM-s3-scale → test buckets | S3 card in `stage-services.tsx`; `POST /api/image-storage/prm-s3/test` already runs `probePrmS3Buckets` | Show the per-bucket probe results as a checklist instead of a toast |
| 2b | PRM-compute → config | Compute card in `stage-services.tsx` (URL + setup code) | Move it as-is |
| 2c | PRM-chrome → download & install → link | `prm-stories-setup.tsx` steps 1–3 (Install, Address/key, Log in to Instagram) | **Extract** those step components so both the page and the wizard use them |
| 3 | Ready to go! | `HEALTH_KEY` query + `ServiceStatusBadge` | **New** summary gate: three green/red rows, "Continue anyway" allowed |
| 4 | LLMs? (yes/no) | none | **New** generic `StageQuestion` (yes/no) |
| 4y | Configure endpoints and setup types | `stage-ai.tsx` (providers + text/vision/events models) | Reuse as-is |
| 5 | Data types: relationships & interactions | `stage-data-types.tsx` | Reuse as-is |
| 6 | Import your contacts | `stage-import-contacts.tsx` | Reuse as-is |
| 6b | ELO game for relationship types + basic rank | `pages/elo-ranking.tsx` (already sets relationships via `POST /api/relationships` and votes via `/api/people/elo/vote`) | **Extract** the game body into `EloGame` so it can be embedded; show only when at least 2 people were imported |
| 7 | Add groups (optional) | `/groups`, `/groups/potential` | **New** small stage: quick-create a few groups and link to potential groups |
| 8 | Automatically scan social accounts? (yes/no) | `StageQuestion` | Branch point |
| 8y-1 | Copy of the "connect to PRM-stories" prompts | `prm-stories-setup.tsx` steps 4–6 (Me account, Follows, Weekly) | Reuse the extracted step components |
| 8y-2 | Social account tracking cadences | cadence card in `stage-tracking.tsx` (`tracking_level_defaults`, `tracking_skip_recent`) | **Split** `stage-tracking.tsx`: cadences stay here; graph view and search priority move to the Next steps hub or are left to Settings |
| 8y-3 | Configure face, OCR, summaries one by one | see below | **New** `stage-auto-features.tsx` with three sequential cards |
| | setup face tracking | Compute health + recognition settings | Toggle and threshold; disabled with an explanation if Compute is not green |
| | setup auto OCR | **Needs checking**: no auto-OCR setting key found | Find the existing switch, or add one (setting + queue hook) |
| | auto account summaries | `summary_account_auto_enabled` via `server/routes/summaries.ts:103` (`accountAutoEnabled`) | Toggle; disabled if no LLM is configured (`useLlms = no`) |
| 8y-4 | Explain how face review works; "do some manual things first, then you can do [auto]" | `/face-review` page; `face_auto_assign_min_score` (`server/face-lookalikes.ts:47`) | **New** `stage-face-review-intro.tsx`: annotated walkthrough with a "review 5 faces now" link. Auto-assign is described as something to turn on later, after some manual reviews |
| 9 | Next steps (both branches merge here) | none | **New** `stage-next-steps.tsx` hub of cards, each done in place or linked out |
| 9a | Enable demos? | `stage-experimental.tsx` | Embed |
| 9b | Messages imports (+ AI / image recognition tracking options) | `/settings/import-export/messages`, `intelligence-images-settings.tsx` auto-describe switch | Link plus inline toggles |
| 9c | Confirm backup settings | `backups-page.tsx` schedule (`GET/PUT /api/backups/schedule`) | **Extract** `BackupScheduleCard` and embed it |
| 9d | Daily notes | `/daily-notes` | Short intro card with a link |
| 9e | Advanced section (coming soon) | none | Disabled card |
| end | Finish | `stage-completion.tsx` | Fold its stat counts into the hub footer, then finish → `/me` |

## 3. Engine change: from a linear list to a step graph

Replace `STAGES` with a declarative graph in `client/src/components/setup-flow.ts`:

```ts
type Answers = { useLlms?: boolean; scanSocial?: boolean };
type Step = {
  id: string;                     // stable string id, persisted
  section: "Welcome" | "Services" | "AI" | "Your people" | "Social" | "Next steps";
  title: string;
  render: (ctx) => ReactNode;
  next: (a: Answers) => string | null;   // null = finish
  skippable?: boolean;
};
```

- **Path**: compute the visible path from the current answers by walking `next` from `"welcome"`. The sidebar shows that path grouped by `section`, so switching a yes/no answer updates the sidebar immediately.
- **Back**: go to the previous step on that path. Do not keep a separate history stack.
- **Jumping**: allow jumping only to steps on the current path.
- **Question steps**: `StageQuestion` writes to `answers` and advances. "Skip" on a question means "no".
- **Persistence**: extend `POST /api/setup/onboarding-status` to accept `currentStepId: string` and `answers: object`, stored as `onboarding_step` (now a string id) and `onboarding_answers` (JSON). A numeric or unknown stored step falls back to `"welcome"`.
- `/settings/setup` keeps working with the same component. Revisiting it starts at the stored step.

## 4. File-level changes

**New**
- `client/src/components/setup-flow.ts`: step graph and path helper
- `setup-stages/stage-welcome.tsx`
- `setup-stages/stage-services-ready.tsx`
- `setup-stages/stage-question.tsx`: generic yes/no
- `setup-stages/stage-groups.tsx`
- `setup-stages/stage-auto-features.tsx`: face / OCR / summaries
- `setup-stages/stage-face-review-intro.tsx`
- `setup-stages/stage-next-steps.tsx`

**Split / extract (shared by the page and the wizard, no behaviour change on the page)**
- `stage-services.tsx` → `ServiceS3Card`, `ServiceComputeCard` (the Chrome card is replaced by the stories steps)
- `pages/prm-stories-setup.tsx` → export `InstallStep`, `AddressStep`, `LoginStep`, `MeAccountStep`, `FollowsStep`, `WeeklyStep`
- `pages/elo-ranking.tsx` → `components/elo-game.tsx`
- `pages/backups-page.tsx` → `components/backup-schedule-card.tsx`
- `stage-tracking.tsx` → cadences only (graph view and search priority are left to Settings → App)

**Modified**
- `unified-setup-dialog.tsx`: drive from the graph; the sidebar groups steps by section
- `server/routes/setup-services.ts`: string step id plus `onboarding_answers`
- `server/routes/auth-setup.ts:80,105`: no change expected (the onboarding-status POST is already allowed); confirm

**Deleted**
- `stage-completion.tsx`, once the hub absorbs it

## 5. Build order (each phase ships working)

1. **Engine.** Step graph, string-id persistence, answers, and the sectioned sidebar, using only the existing stages in the new order. Verify that resume, Back, and jumping work.
2. **Welcome + services.** Welcome screen, the three service sub-steps (S3 bucket checklist, Compute, Chrome install/link from the extracted stories steps), and the "Ready to go!" gate.
3. **Your people.** LLM question → AI stage, data types, contacts with the embedded ELO game, and groups.
4. **Social branch.** Scan question, stories steps 4–6, cadences, auto features (settle the auto-OCR key first), and the face review intro.
5. **Next steps hub.** Demos, messages and image options, backup schedule, daily notes, the advanced placeholder, and finish. Delete `stage-completion.tsx`.

## 6. Verification

- Fresh run: set `onboarding_completed=false` and `onboarding_dismissed=false` (or use a fresh DB), open `/welcome`, and walk both branches (LLM yes/no × social yes/no) in the browser preview.
- Reload mid-flow and confirm it resumes on the same step with the same answers.
- Open `/settings/instagram` setup and `/demos/elo-ranking` and confirm the extracted components behave exactly as before.
- Type-check with `npm run check` after each phase.

## 7. Open questions

1. **Auto OCR**: is there an existing "run OCR automatically on new media" setting? None was found by key search. If there isn't one, phase 4 needs a small server change.
2. **Auto face detection**: is face detection on new media always on when Compute is connected, or is it switchable? The step should configure whatever switch exists, not invent one.
3. **ELO in onboarding**: embed the full game, or cap it at about 20 rounds with a "keep playing later" link? Capping is suggested.
4. **"Do some manual things first, then you can do ___"**: the canvas node is unfinished. This plan assumes the sentence ends with "auto-assign faces" (`face_auto_assign_min_score`).
