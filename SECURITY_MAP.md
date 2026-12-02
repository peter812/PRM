# PRM Security Map

## 1. Layout & Stack
- **Monolith**: one Express 4 process (`server/index.ts`) serves API + SPA on `0.0.0.0:PORT` (5000). Dev: Vite middleware (`server/vite.ts`); prod: `serveStatic` from `dist/public`.
- **Frontend**: `client/src` — React 18, Vite, wouter, TanStack Query, Radix/shadcn, Leaflet/MapLibre, three/pixi. No SSR / RSC / server actions.
- **Backend**: `server/` — Express, Drizzle ORM (`shared/schema.ts`, ~75 tables, Postgres via `server/db.ts`), zod/drizzle-zod, multer (memory), adm-zip, AWS SDK S3 (PRM-S3 / MinIO), Qdrant, MCP SDK, axios + global `fetch`.
- **Shared**: `shared/` (schema, constants). Vendored `vendor/centrifuge-protocol-0.3.0.tgz`.
- **Background workers** (same process, started in `server/index.ts:222-238`): task-worker, OSINT scan, summaries, stories scheduler, face auto-assign/clustering, backups, Centrifuge push/pull/media jobs.

## 2. AuthN / AuthZ
- **Sessions**: `express-session` + `connect-pg-simple`, passport-local, scrypt hashes (`server/auth.ts`). Cookie `httpOnly`, `sameSite=lax`, `secure` only in prod. `trust proxy = 1`. Dev bypass `DISABLE_AUTH=true` (non-prod only, `server/index.ts:75-83`).
- **Global gate**: `server/routes/auth-setup.ts:117-120` — `app.use("/api")` → `requireAuth` + `csrfOriginCheck` (`server/middleware/csrf.ts`, Sec-Fetch-Site/Origin/Referer vs Host) except `PUBLIC_API_PATHS` / prefixes (`auth-setup.ts:75-114`): setup, SSO login/callback, extension-auth, `/v1/tps/*`, `/v1/posts/*`, `/v1/pending-imports*`, `/v1/scrape-results*`, `/v1/account-status*`, `/v1/stories*`, `/v1/tracking*`, `/mcp`.
- **Token auth for public-listed routes** (each handler must self-check): Chrome extension tokens (`authenticateExtensionToken`, SHA-256 lookup, `auth.ts:150+`), API keys (`x-api-key`), MCP bearer key (`routes/mcp.ts` `mcpAuth`), stories run token (`x-stories-token`), tracking run tokens (`routes/tracking.ts`).
- **Authorization model**: effectively **single-tenant** — data tables are not user-scoped (only sessions/api-keys/extension tables carry `user_id`). Any authenticated user/token = full data access. No RBAC. Account creation only via `/api/setup/initialize` gated by `isUserCreationAllowed`/user count.
- **SSO**: OIDC-style `/api/sso/login` + `/api/sso/callback` with session `ssoState`/`ssoReturnTo` (`auth-setup.ts:1353-1700`); config via `/api/sso-config`.
- **Rate limit**: in-memory, 600 req/min per user/IP (`middleware/rate-limit.ts`), no stricter login limit visible.

## 3. Entry Points & Boundaries
- **Public API**: ~33 route modules in `server/routes/*.ts`, registered in `server/routes.ts` (order matters: `messages.ts` mounts a catch-all `/api` router).
- **Machine/extension APIs**: `routes/tps.ts`, `routes/pending-imports.ts`, `routes/tracking.ts` (`/api/v1/tracking/jobs/:id/*`, 100MB JSON scan upload), `routes/stories.ts` (`/api/v1/stories*`), `routes/mcp.ts` (AI tools over MCP → `server/ai-tools.ts`).
- **SSE**: `middleware/sse.ts`, `routes/ai-vector.ts:2161,2240,3126`. No WebSockets server-side.
- **Uploads/files**: multer in auth-setup/tracking/social-media; `/api/prm-s3/:kind/:filename` proxy; backups (`routes/backups.ts`, restore); XML import/export (`task-worker.ts`, `xml-utils.ts`), zip import (adm-zip).
- **Outbound clients (SSRF surface)**: AI providers (`server/ai/*`, Ollama/OpenAI, user-set `baseUrl`), PRM-Compute (`routes/ai-vector.ts`), Whisper, OSINT (`osint-client.ts`), stories importer `serviceUrl` (`stories-scheduler.ts`), PRM-S3 endpoints (`prm-s3.ts`, `routes/social-media.ts`), image/multi-image downloads (`task-worker.ts`, `image-pass-in-utils.ts`, `photo-source.ts`), geocoder (`map-geocoder.ts`), SMS (`sms.ts`), Qdrant (`vector*.ts`), Centrifuge peer hub (`server/centrifuge/transport.ts`, `sse-client.ts`, HTTP+SSE outbound, signed via handshake `serverPublicKey`). Helpers: `server/url-validation.ts`, `server/ai/http.ts` (`isMetadataUrl`).
- **Prior audit**: `SECURITY_AUDIT.md` (2026-11-17) lists earlier findings — re-verify, don't assume fixed or unfixed.

## 4. Env & Infra
- `.env` (gitignored, present locally), `.env.example`, `drizzle.config.ts`, `vite.config.ts`, `Dockerfile`, `Dockerfile.production` (non-root), `docker-compose*.yml` (Postgres `5432` published with static password), `.dockerignore`, `start-*.sh/.bat`, `scripts/`. No reverse-proxy/nginx or CI workflows in repo; no security-header middleware (no helmet) visible.
