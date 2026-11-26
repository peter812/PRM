# PRM Security Audit Report

**Audit date:** 2026-11-25
**Branch:** `3-centrifuge`
**Method:** Read-only static analysis. Six specialist reviews, each finding then re-checked by an independent verification pass.
**Scope:** React SPA and Vite middleware; public token-authenticated APIs; the session-authenticated internal API and workers; outbound integrations (Centrifuge hub/peers, PRM-S3, PRM-Compute, AI providers, SSO IdP, SMS gateway, Whisper).
**Companion document:** [`SECURITY_MAP.md`](SECURITY_MAP.md) (architecture and trust boundaries).
**Secrets:** No secret values appear in this report. Credentials are referenced by location only.

---

## 1. Executive Summary

**Attack surface.**
- PRM is a single-tenant Express 4 monolith. It serves the SPA and `/api` on `0.0.0.0:5000`.
- A global gate (`server/routes/auth-setup.ts:117-120`) applies `requireAuth` and a CSRF Origin check to `/api`. A set of public prefixes is exempt and authenticates itself: the extension pairing code and token, tracking and stories run tokens, the MCP bearer token, and setup/SSO.
- Everything outside `/api` is served by the Vite dev middleware in the shipped Docker image, with no authentication.
- Outbound, the app talks to a federated Centrifuge hub and its peers, an S3-compatible store, a compute/face service, AI providers, an OIDC IdP, an SMS gateway and Whisper.

**Findings by severity:**

| Critical | High | Medium | Low | Total | Needs manual verification |
|---|---|---|---|---|---|
| 1 | 3 | 4 | 10 | 18 | 8 |

**Top systemic risks**

1. **The "production" container is a development server.**
   - `Dockerfile:21` runs `npm run dev`, which forces `NODE_ENV=development`.
   - That exposes Vite's unauthenticated `/@fs/` file server over the whole repo, including nightly full-database XML backups that contain every integration secret (CRIT-01, HIGH-02).
   - It also turns off the secure-cookie, `SESSION_SECRET` and error-redaction guards.
2. **Client IP is trusted from a header no proxy sets.**
   - `trust proxy = 1` is set with no reverse proxy in the shipped compose file, so attackers choose `req.ip` through `X-Forwarded-For`.
   - Every limiter is keyed on `req.ip`, so all of them can be bypassed. That makes the 4-digit extension pairing code brute-forceable (HIGH-01) and leaves login unthrottled (MED-02).
3. **Data from the federation is treated as trusted.**
   - Centrifuge signing keys come from the same hub that relays the commits (MED-04).
   - Federated `accountUrl` values reach `window.open` / `href` without scheme checks (HIGH-03).
   - The `safeUrl()` helper exists but nothing calls it.
4. **Request bodies are parsed before authentication.**
   - multer `memoryStorage` and a 100 MB JSON parser run before token checks on public routes, so a single process (which also runs all workers) can be exhausted (MED-01).
5. **Configuration import and settings writes lack allowlists.**
   - Importing XML can install a rogue SSO IdP (MED-03).
   - `POST /api/settings` writes any key, bypassing validated setters for outbound endpoints and security toggles (LOW-01).

---

## 2. Prioritized Findings Table

| ID | Severity | Confidence | Surface | Category | Location (file:line) | Summary |
|---|---|---|---|---|---|---|
| CRIT-01 | Critical | High | Public (non-API) | Info disclosure / missing access control | `server/vite.ts:23-39` | Vite `/@fs/` serves repo files (incl. `backups/*.xml` with all secrets & PII) unauthenticated; config `fs.deny` overridden |
| HIGH-01 | High | High | Public API | Broken authentication | `server/routes/auth-setup.ts:1183-1290`, `server/auth.ts:70` | 4-digit extension code + spoofable per-IP limiter → permanent extension token |
| HIGH-02 | High | High | Cross-Boundary (infra) | Security misconfiguration | `Dockerfile:21`, `package.json:7`, `Dockerfile.production:13,36` | Shipped Docker stack runs dev mode; prod Dockerfile unbuildable |
| HIGH-03 | High | High | Cross-Boundary → React | Stored XSS | `server/centrifuge/fields-map.ts:49` → `client/src/pages/social-account-profile.tsx:919` | Federated `accountUrl` with `javascript:` reaches `window.open`/`href` |
| MED-01 | Medium | High | Public API | Resource exhaustion | `server/routes/tracking.ts:70,1068,1135,1175`, `server/index.ts:31-61` | multer memoryStorage / 100 MB JSON parsed before auth |
| MED-02 | Medium | High | Public API | Authentication | `server/auth.ts:100`, `server/middleware/rate-limit.ts:14-51` | Login has no dedicated limiter; global limiter spoofable |
| MED-03 | Medium | High | Internal API | Insecure import / persistence | `server/task-worker.ts:1897-1943,2703-2723` | XML import plants SSO config, ssoEmail, endpoints, any app setting |
| MED-04 | Medium | High | Third-Party | Integrity | `server/centrifuge/verify.ts:27-55` | Signing keys fetched from the hub being verified; no pinning; snapshots unverified |
| LOW-01 | Low | High | Internal API | Mass assignment | `server/routes/auth-setup.ts:1694-1707,1651-1690` | `POST /api/settings` writes any key; GET returns SMS password |
| LOW-02 | Low | High | Internal API | Session management | `server/routes/auth-setup.ts:993-1053` | Password change keeps sessions/tokens; ssoEmail change w/o reauth |
| LOW-03 | Low | High | Third-Party / Internal | SSRF (blind) | `server/centrifuge/media-jobs.ts:332-362`, `server/task-worker.ts:5022-5031` | Outbound fetches with no IP filter / size cap |
| LOW-04 | Low* | High | Infra | Secrets management | `docker-compose.yml:9-13` | Static DB password tracked + published 5432; `.env` in git history |
| LOW-05 | Low | High | Infra | Data exposure | `.dockerignore`, `Dockerfile:15` | backups/uploads/exports copied into image layers |
| LOW-06 | Low | Medium | React | Stored XSS (minor) | `client/src/components/stories-tab.tsx:292,316`, `true-db-tab.tsx:450,473`, `message-bubble.tsx:107` | Other imported URLs reach `href` unchecked |
| LOW-07 | Low | High | Cross-Boundary | Missing hardening | `server/index.ts` (no header middleware) | No CSP / XFO / nosniff / HSTS; `X-Powered-By` on |
| LOW-08 | Low | High | Public API | Race condition | `server/routes/auth-setup.ts:838-857` | Setup initialize check-then-insert race |
| LOW-09 | Low | Medium | Third-Party | Authentication (SSO) | `server/routes/auth-setup.ts:1398-1443,1535-1628` | No `email_verified`/nonce; secret kept on IdP URL change |
| LOW-10 | Low | High | Public API | CSRF | `server/routes/pending-imports.ts:77-93`, `auth-setup.ts:118` | Cookie-authed public routes skip CSRF Origin check |

\* LOW-04 becomes **Critical** if port 5432 is reachable, or if `pbe.im` or the GitHub repository is public. See the appendix.

---

## 3. Confirmed Findings

### Critical

#### [CRIT-01] Unauthenticated read of database backups and repo files via Vite `/@fs/`

**Location & call chain**
- `Dockerfile:21` (`CMD npm run dev`)
- → `package.json:7` (`cross-env NODE_ENV=development`)
- → `server/index.ts:201-202` (`setupVite`)
- → `server/vite.ts:23-39`. Here `createViteServer({ ...viteConfig, server: serverOptions })` replaces the whole `server` block from `vite.config.ts:72-77`, which drops `fs.strict` and `fs.deny: ["**/.*"]`. It also sets `allowedHosts: true`.
- → `app.use(vite.middlewares)` is mounted outside `/api`, so the auth gate never runs.
- Vite 6.4.6 resolves `fs.allow` to the workspace root, which is the repo root. Its default deny list covers only `.env*`, `*.{crt,pem}` and `.git`.
- Target: `server/backup-scheduler.ts:14` writes `backups/` under `cwd`, with predictable names (`:86`, `MM-DD-YYYY-autobackup.xml`). Auto-backup is on by default (`:30-31`).
- Contents: the export (`server/task-worker.ts:594-607, 708, 1277, 1419`) includes the SSO client secret, AI provider keys, the stories service secret, every `app_settings` row (S3, compute, SMS and Whisper credentials) and all CRM PII.

**Root cause.** The dev server ships as production, and Vite's file-system hardening is silently discarded by the object spread in `setupVite`.

**Security impact.** Anyone who can reach port 5000 can download the complete database and every integration credential without logging in. Because `allowedHosts: true` is set, DNS rebinding also works against an instance bound to localhost.

**Remediation**
- Primary fix: HIGH-02 (never run Vite in the container).
- Defence in depth: merge the server options instead of replacing them, and deny the data directories explicitly.

```ts
// server/vite.ts
const vite = await createViteServer({
  ...viteConfig,
  configFile: false,
  customLogger: viteLogger,
  server: {
    ...viteConfig.server,              // keep fs.strict / fs.deny from vite.config.ts
    middlewareMode: true,
    hmr: { server },
    allowedHosts: ["localhost", "127.0.0.1"],
    fs: {
      ...viteConfig.server?.fs,
      strict: true,
      deny: [...(viteConfig.server?.fs?.deny ?? []), "**/backups/**", "**/uploads/**", "**/exports/**"],
    },
    warmup: { clientFiles: ["./src/main.tsx", "./src/pages/me-profile.tsx"] },
  },
  appType: "custom",
});
```

Also consider moving `BACKUPS_DIR` outside the project root, for example to a `/data/backups` volume.

### High

#### [HIGH-01] Extension pairing code can be brute-forced through a spoofable per-IP limiter, yielding a non-expiring token

**Location & call chain**
- `POST /api/extension-auth/verify` is public (`server/routes/auth-setup.ts:83`) and handled at `:1237-1290`.
- The limiter `verifyAttempts` (`:1183-1195`) allows 5 tries per 60 s, keyed by `req.ip` (`:1240`).
- `server/auth.ts:70` sets `app.set("trust proxy", 1)`, while `docker-compose.yml` publishes `5000:5000` directly. Express therefore takes `req.ip` from the right-most `X-Forwarded-For` entry, which the client controls.
- The code is `randomInt(1000, 10000)`, i.e. 9,000 possibilities (`:1217`), valid for 60 s.
- The lookup is global (`server/storage.ts:2868-2873`). The session is minted at `:1264-1272`, and the code is deleted only afterwards (`:1275`), so two requests can redeem the same code.
- `client/src/pages/chrome-extension-settings.tsx:90-130` refreshes a valid code continuously while that page is open.
- `extension_sessions` has no expiry (`shared/schema.ts:795-802`; `server/auth.ts:150+`).
- The token then unlocks `requireExtensionSession` (`server/routes/tps.ts:34-50`: contact search `:238`, add `:202`, link `:289`) and `server/routes/pending-imports.ts:77-93`.

**Root cause.** A low-entropy secret is guarded only by a per-IP limit, and the client chooses the IP.

**Security impact.** While the owner has the extension settings page open, an unauthenticated attacker making about 150 requests per second can obtain a permanent token that reads and modifies contacts.

**Remediation**

```ts
// server/auth.ts — trust proxies only when explicitly configured
app.set("trust proxy", process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : false);

// server/routes/auth-setup.ts — higher-entropy code + global failure budget + atomic consume
const code = crypto.randomBytes(5).toString("base64url").toUpperCase(); // ~40 bits, 8 chars
let globalFailures = { count: 0, resetAt: 0 };
// in /verify, before lookup:
if (Date.now() > globalFailures.resetAt) globalFailures = { count: 0, resetAt: Date.now() + 60_000 };
if (globalFailures.count >= 20) return res.status(429).json({ error: "Too many attempts" });
// consume atomically, then mint:
const [row] = await db.delete(extensionAuthCodes)
  .where(and(eq(extensionAuthCodes.code, code), gt(extensionAuthCodes.expiresAt, new Date())))
  .returning();
if (!row) { globalFailures.count++; return res.status(401).json({ error: "Invalid code" }); }
```

Also add an `expiresAt` column to `extension_sessions`, for example 90 days with sliding renewal, and enforce it in `authenticateExtensionToken`.

#### [HIGH-02] The shipped "production" Docker stack runs in development mode

**Location & call chain**
- `start-prod.sh:3-8` → `docker-compose.yml` (`build: Dockerfile`, `5000:5000`, `env_file: .env`, bind mount `.:/app`) → `Dockerfile:21` `CMD npm run dev` → `package.json:7` forces `NODE_ENV=development`. This overrides anything set in `.env`.
- `Dockerfile.production` cannot be built:
  - `npm ci` (`:13`) runs before `vendor/` is copied, but the lockfile references `file:vendor/*.tgz`.
  - `:36` copies `/app/client/dist`, while Vite writes to `dist/public`.
  - `vite` is a devDependency imported by `dist/index.js`, yet the image installs with `--omit=dev`.

**Root cause.** The production image path is broken, so the dev image became the de-facto deployment.

**Security impact**
- Enables CRIT-01.
- Skips the `SESSION_SECRET` guard (`server/auth.ts:49-53`). The local `.env` currently uses the published `.env.example` placeholder.
- `cookie.secure = false` (`auth.ts:65`).
- `DISABLE_AUTH` is honoured (`server/index.ts:79`).
- Raw `err.message` is returned to clients (`index.ts:174-177`).
- The container runs as root, and the source tree is mounted read-write.

**Remediation**

```dockerfile
# Dockerfile.production (sketch)
FROM node:20-slim AS build
WORKDIR /app
COPY package*.json ./
COPY vendor ./vendor
RUN npm ci
COPY . .
RUN npm run build            # -> dist/index.js + dist/public

FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/index.js"]
```

```ts
// server/index.ts — keep vite out of the production bundle
if (app.get("env") === "development") {
  const { setupVite } = await import("./vite");
  await setupVite(app, server);
} else {
  serveStatic(app);
}
```

Point `docker-compose.yml` at `Dockerfile.production`, remove the `.:/app` bind mount, and refuse to start when `DISABLE_AUTH` is set without `NODE_ENV=development`.

#### [HIGH-03] Stored XSS via federated `accountUrl` reaching `window.open` / `href`

**Location & call chain**
- In `@centrifuge/protocol`, `dist/api/common.js:33` declares `accountUrl: z.string().nullable()`.
- `server/centrifuge/fields-map.ts:49` maps it with the identity function.
- It is stored through two paths:
  - commits: `server/centrifuge/apply-account.ts:147-149` (`updates[mapping.prm] = fromCf(op.to)`)
  - snapshots: `server/centrifuge/apply-snapshot.ts:76` → `match.ts:130` `createLocalAccount`
- It is then read via `server/storage.ts:3469`.
- The client sinks are:
  - `client/src/pages/social-account-profile.tsx:919`: `window.open(accountUrl, "_blank")`, with no `noopener`
  - `client/src/pages/social-accounts-list.tsx:760, 897`
  - `<a href>` at `social-account-profile.tsx:1481` and `client/src/pages/social-graph-3d.tsx:1789`
- First-party ingest is sanitized (`server/routes/social-media.ts:488, 526` use `sanitizeHttpUrl`). The federation path and XML restore (`task-worker.ts` around `2251`, `3266`) are not.
- `client/src/lib/safe-url.ts` `safeUrl()` has no callers.

**Root cause.** URL fields arriving from peers get no scheme validation, and the client sinks trust whatever is stored.

**Security impact.** Any peer can plant a `javascript:` URL, and so can the hub (see MED-04). The peer's own signature passes verification. One click by the owner runs script in the owner's session, which gives full API access. See chain B2.

**Remediation**

```ts
// server/centrifuge/fields-map.ts
import { sanitizeHttpUrl } from "../url-validation";
// in the account_url mapping:
{ prm: "accountUrl", cf: "accountUrl", fromCf: (v) => sanitizeHttpUrl(typeof v === "string" ? v : null), toCf: (v) => v },
```

```tsx
// client/src/pages/social-account-profile.tsx (and list / graph sinks)
import { safeUrl } from "@/lib/safe-url";
const href = safeUrl(account.accountUrl);
{href && <Button onClick={() => window.open(href, "_blank", "noopener,noreferrer")}>Open</Button>}
<a href={safeUrl(account.accountUrl)} target="_blank" rel="noopener noreferrer">…</a>
```

Apply `sanitizeHttpUrl` in `apply-snapshot.ts:76` and in the XML import too.

### Medium

#### [MED-01] Unauthenticated memory DoS: request bodies are parsed before auth

**Location & call chain**
- **Multipart.** `server/routes/tracking.ts:70` sets up multer `memoryStorage` with 50 MB per file and no `files` limit. It is mounted as route middleware before `jobFor`/`authedRun` (`:255-273`) on:
  - `:1068` (`single`)
  - `:1135` (`any()`)
  - `:1169` (`storyUpload`)
  - `:1175` (`any()`)
  - `server/routes/stories.ts:231` → `:466`

  All of these sit under the public prefixes (`auth-setup.ts:109-110`).
- **JSON.** In `server/index.ts:31-61`, `POST /api/v1/tracking/jobs/<x>/scan` with `Content-Type: application/json` is parsed up to 100 MB before any auth. That path is also exempt from the 5-minute body timeout (`:33-34`; `requestTimeout` is 60 min, `:212`).

**Root cause.** Bodies are parsed before the run token is checked, and file count is unbounded.

**Security impact.** A few concurrent requests can make the single Node process run out of memory. That process also hosts every background worker. Prior audit #16 is still open.

**Remediation**

```ts
// server/routes/tracking.ts
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 20, fields: 50 } });
// authenticate first, then parse:
app.post("/api/v1/tracking/jobs/:id/result", requireRunToken, upload.any(), handler);

// server/index.ts — don't JSON-parse the scan route at all (handler streams to disk)
app.use((req, res, next) => (SCAN_UPLOAD.test(req.path) ? next() : jsonParser(req, res, next)));
```

`requireRunToken` should be the existing `jobFor`/`authedRun` token check, pulled out into middleware.

#### [MED-02] Login has no dedicated brute-force limiter

**Location & call chain.**
- `server/auth.ts:100` (`POST /api/login`) is covered only by the global 600/min limiter (`server/middleware/rate-limit.ts:14-20`).
- That limiter is keyed by the spoofable `req.ip` (HIGH-01) and evicts entries past 10k (`:47-51`).

**Root cause.** There is no per-account failure tracking.

**Security impact.** Online password guessing is unlimited, and every guess costs scrypt CPU. Prior audit #22 is still open.

**Remediation**

```ts
// server/auth.ts
const loginFailures = new Map<string, { count: number; until: number }>();
app.post("/api/login", (req, res, next) => {
  const key = String(req.body?.username ?? "").toLowerCase();
  const f = loginFailures.get(key);
  if (f && f.until > Date.now()) return res.status(429).json({ message: "Too many attempts, try later" });
  passport.authenticate("local", (err, user) => {
    if (err) return next(err);
    if (!user) {
      const n = (f?.count ?? 0) + 1;
      loginFailures.set(key, { count: n, until: n >= 5 ? Date.now() + Math.min(2 ** (n - 5) * 30_000, 3_600_000) : 0 });
      return res.status(401).json({ message: "Invalid credentials" });
    }
    loginFailures.delete(key);
    req.login(user, (e) => (e ? next(e) : res.json(user)));
  })(req, res, next);
});
```

Combine this with the `TRUST_PROXY` fix from HIGH-01.

#### [MED-03] Importing an untrusted XML file rewrites security configuration

**Location & call chain**
- Entry points: `POST /api/tasks/import-xml` (`server/routes/social-media.ts:1795`) and backup upload/restore (`server/routes/backups.ts:198`, `356-387`).
- These reach `server/task-worker.ts`, which:
  - sets `ssoEmail` if it is empty (`:1897-1913`)
  - inserts `sso_config` with attacker-chosen IdP URLs and secret (`:1915-1943`, `onConflictDoNothing`)
  - inserts `ai_providers` (around `:2655-2680`)
  - upserts any `app_settings` key (`:2703-2723`)
- SSO login then uses the first enabled config (`server/routes/auth-setup.ts:1481-1497`, `1535-1556`) and calls `getUserBySsoEmail` → `req.login` (`:1612-1628`).

**Root cause.** The restore format and the share/import format are the same, and imports have no allowlist for security-relevant tables.

**Security impact.** An owner who imports a "shared" export gives the attacker's IdP persistent login. Integration endpoints can also be redirected.

**Remediation**

```ts
// server/task-worker.ts — import path
const SECURITY_SETTING_KEYS = new Set([
  "whisper_api_url", "prm_compute_api_url", "prm_face_api_url", "sms_gateway_url", "sms_gateway_password",
  "mcp_enabled", "mcp_allow_writes", "ai_tools_enabled", "ai_tools_execution_mode", "daily_notes_pin",
]);
const restoringOwnBackup = job.options?.fullRestore === true; // set only by the explicit restore UI after confirmation
if (!restoringOwnBackup) {
  // skip sso_config, ai_providers, user_profile.ssoEmail
}
for (const s of appSettings) {
  if (!restoringOwnBackup && SECURITY_SETTING_KEYS.has(s.key)) continue;
  await storage.setAppSetting(s.key, s.value);
}
```

#### [MED-04] Centrifuge verification trusts the hub that supplies the keys

**Location & call chain**
- `server/centrifuge/verify.ts:27-45` fetches `/v1/instances/:id/keys` or `/v1/server-key` from the hub via `cfRequest`, and caches the result for 10 minutes.
- `server/centrifuge/pull-worker.ts:219` (`verifyPulledCommit`) relies on those keys.
- Snapshots fetched for missed creates are applied unverified (`apply-account.ts:97-104` → `applySnapshot`; also `link-account.ts:64`, `subscriptions.ts:110`).
- Revocation is compared against the author-controlled `createdAt` (`verify.ts:49-55`, `81-84`).
- The handshake `serverPublicKey` is stored but never pinned (`handshake.ts`).
- `config.ts:16` accepts `http:` hub URLs.

**Root cause.** The key directory and the commit relay are the same party, with no independent trust anchor.

**Security impact.** A compromised or malicious hub, or an attacker on the network when the hub URL is `http:`, can forge any peer's commits. That feeds HIGH-03, account merges, and the media fetches in LOW-03.

**Remediation**

```ts
// server/centrifuge/verify.ts
const pinned = await storage.getAppSetting("centrifuge_server_pubkey"); // stored at first handshake
const res = await cfRequest(`/v1/instances/${id}/keys`);
if (!ed25519.verify(res.signature, canonicalJson(res.keys), pinned)) throw new Error("key list not signed by pinned hub key");
// revocation: compare against hub-assigned acceptedAt, not author createdAt
if (key.revokedAt && commit.acceptedAt >= key.revokedAt) return false;
```

Also require `https:` in `config.ts`, except for `localhost`. Run snapshot fields through the same validation as commit fields.

### Low

#### [LOW-01] `POST /api/settings` writes any key; `GET /api/settings` returns the SMS password

**Location & call chain.**
- `server/routes/auth-setup.ts:1694-1707` calls `storage.setAppSetting(key, value)` for any key. That bypasses:
  - the `whisper_api_url` validation in `server/ai-providers.ts:237-248`. The Whisper fetch at `server/ai-vector.ts:2422-2470` sends Basic credentials and follows redirects.
  - the `prm_compute_api_url` validation in `ai-vector.ts:221-233`. About 30 direct `fetch(prmBase(...))` calls send `x-api-key` without going through `prmFetch` (`:189-197`).
  - the PIN-protected `daily_notes_pin` (`ai-vector.ts:2617-2645`)
  - the MCP and AI-tools toggles
- `GET` (`:1651-1690`) returns `sms_gateway_password`.

**Impact.** On its own this needs the owner's session. Chained after HIGH-03, it lets an attacker steal credentials by re-pointing endpoints.

**Remediation**

```ts
const WRITABLE_SETTINGS = new Set([TRACKING_BIG_ACCOUNTS_NONE_KEY, "theme", /* …non-security keys GET exposes… */]);
if (!WRITABLE_SETTINGS.has(key)) return res.status(400).json({ error: "Unknown or protected setting" });
// GET: replace sms_gateway_password with hasSmsPassword: Boolean(value)
```

Route the remaining direct compute calls through `prmFetch`. Add `redirect: "error"` to the Whisper fetch.

#### [LOW-02] Credentials persist after a password change

**Location.** `server/routes/auth-setup.ts:993-1053` (`PATCH /api/user`).
- A password change does not revoke other `session` rows, `extension_sessions` or API keys.
- `ssoEmail` and `username` can be changed without re-authenticating.

**Remediation**

```ts
if (passwordChanged) {
  await db.delete(sessionTable).where(and(sql`sess->'passport'->>'user' = ${String(req.user.id)}`, ne(sessionTable.sid, req.sessionID)));
  await db.delete(extensionSessions).where(eq(extensionSessions.userId, req.user.id));
}
if (body.ssoEmail !== undefined && !(await comparePasswords(body.currentPassword ?? "", req.user.password)))
  return res.status(403).json({ error: "Current password required" });
```

#### [LOW-03] Outbound fetches with no IP filter: Centrifuge media and multi-image download

**Location.**
- `server/centrifuge/media-jobs.ts:332-343` accepts hub-supplied URLs, and `:362` fetches them with no IP check, following redirects, with an unbounded `arrayBuffer`.
- `server/task-worker.ts:5022-5031` (`processMultiImageDownload`, authenticated, reached via `social-media.ts:1926-1979`) has no IP filter, timeout or size cap, and leaks status and headers into `ogMetadata`.
- Stored bodies are limited by the sha256 check and by the MIME allowlist plus magic-byte check in `upload-names.ts:131-137`. This is therefore blind SSRF, port scanning and memory pressure, not data theft.

**Remediation.** Reuse the existing guard:

```ts
import { fetchImageBuffer } from "../prm-s3"; // assertSafeExternalUrl per hop, size-capped
const { buffer, contentType } = await fetchImageBuffer(downloadUrl);
```

#### [LOW-04] Static Postgres password in tracked files, port published, and `.env` in git history

**Location.**
- `docker-compose.yml:9-13` holds a literal `POSTGRES_PASSWORD` and publishes `5432:5432`. Docker's port publishing bypasses ufw and firewalld.
- The same literal appears in `DATABASE_SETUP.md` (alongside host `pbe.im:3306`), `DOCKER.md:81` and `setup-database.sh:17`.
- `.env` was committed in `9bf5675` and `52448ec`, then removed in `8136c05`.

**Remediation.**
- Rotate the credentials.
- Replace the literal and stop publishing the port to all interfaces:

```yaml
environment:
  POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set in .env}
ports:
  - "127.0.0.1:5432:5432"   # or remove entirely; app reaches db over the compose network
```

- Scrub the docs.
- If the repo is or was public, treat the historical `.env` values as compromised.

#### [LOW-05] PII baked into Docker image layers

**Location.** `.dockerignore` does not exclude `backups/`, `uploads/`, `exports/` or `graphify-out/`, and `Dockerfile:15` / `Dockerfile.production:16` run `COPY . .`.

**Remediation.** Add these lines to `.dockerignore`:

```
backups/
uploads/
exports/
graphify-out/
.env*
```

#### [LOW-06] Other imported URLs reach `href` without a scheme check

**Location.**
- Stories passthrough metadata (`server/routes/stories.ts:43-53`) → `client/src/components/stories-tab.tsx:292, 316`
- TPS `propertyUrl` (`server/routes/tps.ts` around `:336, 353`, a plain `z.string()`) → `client/src/components/true-db-tab.tsx:450, 473`
- DM `share.link` (`server/instagram-dm-import.ts:229-232`) → `client/src/components/message-bubble.tsx:107`

The sources are token-holding services or uploaded exports, so confidence is Medium.

**Remediation.** Use `href={safeUrl(x)}` at each sink, and `sanitizeHttpUrl` at ingest (use `optionalHttpUrlSchema` from `server/url-validation.ts` in the zod schemas).

#### [LOW-07] No security response headers

**Location.** No helmet, CSP, `X-Frame-Options`, `X-Content-Type-Options` or HSTS anywhere under `server/`. `X-Powered-By` is enabled.

**Remediation**

```ts
// server/index.ts
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (app.get("env") === "production")
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob: https:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
  next();
});
```

A strict `script-src` also blocks the `javascript:` URL execution in HIGH-03.

#### [LOW-08] Setup initialize race

**Location.** `server/routes/auth-setup.ts:838-857`. The code checks the user count (`:841-847`), then runs `await hashPassword`, then calls `createUser`, with no transaction or lock. This is reachable only on a fresh install or right after `/api/reset-database` (`:796`).

**Remediation**

```ts
await db.transaction(async (tx) => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(4242)`);
  const [{ count }] = await tx.select({ count: sql<number>`count(*)` }).from(users);
  if (Number(count) > 0) throw new HttpError(403, "Already initialized");
  await tx.insert(users).values({ username, password: hashed });
});
```

Hash the password before opening the transaction.

#### [LOW-09] SSO callback weaknesses

**Location.**
- `server/routes/auth-setup.ts:1535-1628`: no `email_verified` check, no nonce or id_token validation, a configurable `userIdentifier`, and no axios timeouts.
- `POST /api/sso-config` (`:1398-1443`) keeps `clientSecret` when `tokenUrl` changes.

**Remediation**

```ts
if (config.userIdentifier === "email" && userInfo.email_verified !== true)
  return res.redirect("/auth?error=sso_unverified_email");
// in POST /api/sso-config, mirror ai-providers.ts:121-123:
if ((body.tokenUrl && body.tokenUrl !== existing.tokenUrl) && !body.clientSecret)
  return res.status(400).json({ error: "Re-enter client secret when changing IdP URLs" });
```

Pass `{ timeout: 10_000 }` to the axios calls.

#### [LOW-10] Cookie-authenticated public routes skip the CSRF Origin check

**Location.** `server/routes/auth-setup.ts:118` exempts public paths from `csrfOriginCheck`, while `server/routes/pending-imports.ts:77-93` also accepts a session cookie. `sameSite=lax` limits this to same-site attackers.

**Remediation.** Inside `authenticateSessionOrExtensionToken`, when authentication came from the cookie and not the bearer token, call `csrfOriginCheck(req, res, next)` before continuing.

---

## 4. Systemic Hardening Roadmap

| Order | Theme | Actions | Closes |
|---|---|---|---|
| 1 (now) | **Ship a real production image** | Fix `Dockerfile.production`, point compose at it, `NODE_ENV=production`, non-root user, no bind mount, refuse `DISABLE_AUTH` outside dev, extend `.dockerignore`. Until then, do not expose port 5000 beyond localhost. | CRIT-01, HIGH-02, LOW-05 |
| 1 (now) | **Rotate secrets** | DB passwords (compose, docs, `pbe.im`), `SESSION_SECRET` (replace placeholder), and any secret present in a backup that may have been reachable (SSO, AI, S3, compute, SMS, Whisper, stories). | LOW-04, CRIT-01 fallout |
| 2 | **Correct client-IP model** | `trust proxy` from env (default off); global + per-key limiters for login and extension codes; atomic code consumption; extension-token expiry. | HIGH-01, MED-02 |
| 2 | **Auth before body** | Token middleware ahead of multer/JSON on public routes; multer `files`/`fields` limits; drop JSON parsing on scan route. | MED-01 |
| 3 | **Treat federation as untrusted input** | Pin hub key, sign key lists, verify snapshots, `acceptedAt` revocation, https-only hub, sanitize every URL field in `fields-map.ts`. | HIGH-03, MED-04, LOW-03 |
| 3 | **Single URL policy** | Use `safeUrl()` at every `href`/`window.open` sink (lint rule: forbid raw `window.open(` and `href={…Url}` without `safeUrl`); `sanitizeHttpUrl`/`optionalHttpUrlSchema` at every ingest; all outbound fetches through `fetchImageBuffer` / `assertSafeServiceUrl` / `prmFetch` with `redirect: "error"`. | HIGH-03, LOW-03, LOW-06, LOW-01 |
| 4 | **Config integrity** | Allowlist `POST /api/settings`; never return secrets from GET; separate "share/import" from "restore my backup" and strip security tables on import; re-auth for ssoEmail; revoke sessions on password change; SSO `email_verified`. | MED-03, LOW-01, LOW-02, LOW-09 |
| 5 | **Baseline headers & CSRF consistency** | CSP, nosniff, XFO, HSTS behind TLS; CSRF check for any cookie-authenticated request regardless of path. | LOW-07, LOW-10 |
| Ongoing | **Supply chain** | Run `npm audit` in CI; bump vendored `@centrifuge/protocol` zod and express/qs. | Appendix |

---

## 5. Appendix: Needs Manual Verification

These items depend on runtime infrastructure or third-party behaviour that static analysis cannot settle.

1. **Network exposure.**
   - Is port 5000 or 5432 reachable from the internet on any deployment, and is there a reverse proxy?
   - Without a proxy, CRIT-01 and LOW-04 are internet-critical.
   - With a proxy that sets `X-Forwarded-For`, HIGH-01 and MED-02 are weaker.
2. **`pbe.im` and repository visibility.**
   - Is `pbe.im:3306` live and still using the documented password?
   - Is the GitHub remote public? That determines exposure of the historical `.env` (`9bf5675`, `52448ec`) and the passwords in the docs.
3. **Centrifuge trust model.** Who can join as a peer, and how far is the hub operator trusted? This sets the real-world severity of HIGH-03 and MED-04.
4. **Peer-driven account merge and absorption** (Medium/Low confidence).
   - `server/centrifuge/account-commits.ts:66-133` (`canCreate` ignores `isPrivate`), `policies.ts:91-101` (hub-set merge `commitAccountId`; commits with no account are accepted at `:140-145`) and `match.ts:29-53` (matches on `centrifuge_id` or a local id, and binds a `cfId` when it is null).
   - These may let a peer or hub merge local or private accounts. Impact depends on hub-side policy.
5. **IdP email ownership.** Does the configured IdP allow unverified or user-chosen emails (LOW-09)?
6. **`DISABLE_AUTH`.** Does any running instance's `.env` set it? Under the dev-mode container it would be honoured, which is full unauthenticated access.
7. **Dependency advisories.** Offline `npm audit` flagged vendored zod 3.24.2 (via `@centrifuge/protocol`) as high and `qs` 6.15.4 (via express 4.22.2) as moderate. Confirm the advisory IDs and whether they apply, using an online `npm audit`.
8. **Browser handling of `javascript:` in `<a target="_blank" rel="noopener">`** (LOW-06). Current browsers usually block it, while the `window.open` sinks in HIGH-03 are reliable. Confirm in the browsers you support.

### Prior-audit (`SECURITY_AUDIT.md`, 2026-11-17) status, spot-checked

| # | Status | Evidence |
|---|---|---|
| 2 AI provider secret exfil | Fixed | `server/ai-providers.ts:121-123,164-166` |
| 5 Stories service URL/secret | Fixed | `server/routes/stories.ts:174-199` (`timingSafeEqual`) |
| 6 SSRF / redirects | Partial | `prmFetch` exists (`ai-vector.ts:189-197`) but ~30 direct calls remain; Whisper lacks `redirect: "error"`; `/api/settings` bypass (LOW-01) |
| 7 `javascript:` URLs | Partial | First-party fixed; federation/XML open (HIGH-03) |
| 10 Extension-session IDOR | Fixed | `auth-setup.ts:1299,1318` |
| 12 Reveal-key | Accepted (auth-only, single-tenant) | `ai-vector.ts:210-219` |
| 15 Stories ready unauth | Fixed | `isAuthorizedStoriesReady` |
| 16 Pre-auth multipart DoS | **Open** | MED-01 |
| 18/39 Image content-type / magic bytes | Fixed | `server/upload-names.ts:131-137` |
| 19 Service health info leak | Fixed | `server/routes/setup-services.ts:183-192` |
| 22 Login brute force | **Open** | MED-02 |
| 23 Verbose errors | **Effectively open** | Prod-only guard, container runs dev (HIGH-02) |
| 27 Logout session | Mitigated | passport 0.7 regenerates session |
| 28 Fallback SESSION_SECRET | **Open** | HIGH-02 |
| 31 PIN verify rate limit | **Open** | `ai-vector.ts:2649-2665` |
| 42 `window.open` without noopener | **Open** | HIGH-03 sinks |

### Ruled out during the audit

- SQL injection: every `sql.raw` call uses constants.
- Command injection.
- XXE: a regex parser is used, and DOCTYPE is rejected.
- Path traversal in backups.
- Mass assignment on `PATCH /api/user`: it uses an allowlist.
- CORS: none is configured.
- `react-markdown`: no `rehype-raw`.
- Map pin HTML: it is escaped.
- `returnTo` open redirect: it is sanitized.
- Tokens in localStorage: none.
- `postMessage` handlers: none.
- Same-origin HTML/SVG via a peer-supplied Content-Type: the upload MIME allowlist plus magic bytes blocks it.
- Zip-slip: adm-zip sanitizes paths.
