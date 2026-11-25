# Centrifuge integration plan for PRM

These are the PRM-side sub-plans (18–26) from the Centrifuge build plan, copied from `C:\Repos\Centrifuge` on 2026-11-19. They are the work to do in this repo.

The source of truth for **what** to build is `PLAN.md` in the Centrifuge repo. The rules, build decisions (B1–B14) and the full wave schedule are in Centrifuge's `split-plan.md`. Check both when something here is unclear.

## Rules for PRM work

- PRM has **no test runner** today. Sub-plan 18 adds vitest. PRM uses `drizzle-kit push` (no migration files).
- Never change behaviour when `CENTRIFUGE_ENABLED` is not `true`. PRM must work exactly as today without Centrifuge.
- PRM gets the protocol package as a tarball: Centrifuge's `npm run pack:protocol` writes `packages/protocol/pack/centrifuge-protocol-<version>.tgz`; copy it into `PRM/vendor/` and depend on `"@centrifuge/protocol": "file:vendor/centrifuge-protocol-<version>.tgz"`. The protocol package must run on Node 20.
- Media storage is PRM-s3-Scale, never MinIO.

## Sub-plans

PRM work can start once Centrifuge sub-plan 2 (protocol package) is Done.

| Wave | # | Sub-plan | Needs | Size |
|---|---|---|---|---|
| P0 | 18 | [PRM foundation: protocol, config, schema, account types, stubs](sub-plan-18.md) | Centrifuge 2 | L |
| P1 | 19 | [PRM push: choke point, writer audit, outbox, push worker](sub-plan-19.md) | 18 | L |
| P1 | 20 | [PRM pull and apply, blocklist, merges, Events](sub-plan-20.md) | 18 | L |
| P1 | 21 | [PRM Centrifuge client and Settings page](sub-plan-21.md) | 18 | M |
| P2 | 22 | [PRM posts, stories, highlights sync](sub-plan-22.md) | 19, 20 | M |
| P2 | 23 | [PRM analysis hooks](sub-plan-23.md) | 19, 20, 21 | L |
| P2 | 24 | [PRM local bans](sub-plan-24.md) | 19, 20, 21 | M |
| P2 | 25 | [PRM on-demand UI and history UI](sub-plan-25.md) | 19, 20, 21 | M |
| P3 | 26 | [PRM bootstrap and live integration](sub-plan-26.md) | 22–25, and Centrifuge 17 | M |

Real end-to-end runs (PRM talking to a real Centrifuge) only happen in sub-plan 26. Before that, test against the fake Centrifuge that sub-plan 18 builds.
