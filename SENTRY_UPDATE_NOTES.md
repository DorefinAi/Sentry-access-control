# Sentry Update Notes

Summary of changes completed across Phases 1, 2, and 3 in `sentry` (no git commits, pushes, or external folder modifications were made).

---

## Phase 1 — Codebase Registry & Probes

- **Single codebase registry** (`src/config/registry.ts`):
  - Lists every monitored system with `id`, `name`, `group`, `port`, `urlEnv`, `defaultUrl`, `healthPath`, `repoPath`, `enabled` (toggle flag), and `whereHint`.
  - Retains all 18 existing systems (`samvadia-api`, `samvadia-worker`, `socia-api`, `socia-ingest`, `socia-render`, `socia-publish`, `socia-crons`, `postgres`, `backups`, `ftp`, `ollama`, `assignment-desk`, `reporter-portal`, `digital-desk`, `whatsapp`, `outlook`, `octopus`, `x`).
  - Adds 5 new systems:
    1. `reporter-portal-cloud` (`finreporter.vartamaanai.com` HTTP probe + `supabaseQueueLagProbe` placeholder reporting `unknown` / not configured when `REPORTER_SUPABASE_URL` / `SUPABASE_URL` is unset).
    2. `website-push` (`digital/backend/apps/website-push`, HTTP probe via `WEBSITE_PUSH_URL` reporting `unknown` / not configured when unset, plus git log pathspec support).
    3. `x-videos` (`127.0.0.1:8300` + `xvworker`, controlled by reading **only** the `XVIDEOS` key from `digital/.env` via `parseXVideosFlag`; reports `unknown` when disabled or unset).
    4. `socia-site` (HTTPS uptime via `SOCIA_SITE_URL`, reports `unknown` / not configured if unset).
    5. `product-site` (HTTPS uptime via `PRODUCT_SITE_URL`, reports `unknown` / not configured if unset).
- **Catalog, git history, and resilience**:
  - `src/server/catalog.ts` and `src/lib/labels.ts` now derive system definitions, URLs, and labels from `src/config/registry.ts`.
  - `src/server/changes.ts` derives watched repositories from enabled registry entries (plus `sentry`), deduplicates shared repo paths, and supports monorepo subfolder pathspecs (such as `digital/backend/apps/website-push`) when `.git` lives in an ancestor directory.
  - `src/server/probes/probes.ts` guards probes with `safeProbe` and `httpProbe` timeouts so missing or unreachable services never crash `runProbes()`.
  - `src/server/probes/probes.test.ts` adds unit coverage for `parseXVideosFlag` and all new registry probes (17/17 passing).

---

## Phase 2 — Cloudflare-Style UI

- **Light-first theme & typography** (`src/providers/MuiProvider.tsx`, `src/app/layout.tsx`, `src/server/account.ts`):
  - Replaced the dark ops-room grid/scanline theme with a light-first design (`#F9FAFB` canvas, `#FFFFFF` cards, `1px solid #E5E7EB` borders, `Inter` + system sans font, `tabular-nums`, Cloudflare accents `#0051C3` and `#F6821F`, green `#16A34A` / amber `#D97706` / red `#DC2626` status dots).
  - Kept dark mode as an optional toggle in the top bar and Settings → Appearance.
- **Shell, top bar, and slim sidebar** (`src/components/shell/AppShell.tsx`, `src/providers/OverviewProvider.tsx`):
  - Top bar includes dynamic breadcrumb, live search input, `1h` / `24h` / `7d` time range selector, `Refresh` button, light/dark toggle, notifications, launcher, and `Ask`.
  - Slim left sidebar maps to existing pages: **Overview** (`/`), **Analytics & Logs** (`/logs`), **Pipelines** (`/pipelines`), **Incidents & Alerts** (`/alerts`), **Trace** (`/trace`), **Changes** (`/changes`), **Access & People** (`/people` for owners, `/?settings=team` otherwise), and **Settings** (opens `?settings=profile`).
- **Overview dashboard** (`src/components/monitor/OverviewView.tsx`, `src/components/common/Panel.tsx`, `src/components/common/Health.tsx`, `src/components/common/Bits.tsx`):
  - Replaced knobs and jog wheel with KPI summary cards, a clean time-series area/bar chart (`Throughput & Errors`) and system load bar chart (`Errors & Queue Load`).
  - Added a filterable grid of one card per registry system displaying status pill/dot, error rate (`errorsInRange` / `errorRatePerHour` via `src/server/systems.ts`), queue depth, and last commit (`latestChangeForSystem` in `src/server/changes.ts`).
  - Added a right-hand active-alerts rail (`activeAlerts` in `src/server/overview.ts`), pipelines summary, and priority fixes.
  - Kept all existing routes (`/pipelines`, `/systems`, `/systems/[id]`, `/telemetry`, `/alerts`, `/logs`, `/trace`, `/changes`, `/reports`, `/people`, `/notifications`, `/login`) working.

---

## Phase 3 — Storage Layer Interface

- **Unified `StorageBackend` interface** (`src/server/storage/types.ts`, `src/server/storage/index.ts`):
  - Abstracts database operations (`db`), team accounts (`users`), active sessions (`sessions`), audit log (`audit`), and thresholds (`thresholds`).
- **Default SQLite/JSON backend** (`src/server/storage/sqliteJson.ts`):
  - Preserves existing `node:sqlite` (`sentry.local.db`) and atomic JSON file persistence (`users.local.json`, `sessions.local.json`, `audit.local.json`, `thresholds.local.json`) with unchanged behavior.
  - `src/server/db.ts`, `src/server/users.ts`, `src/server/liveSessions.ts`, `src/server/store.ts`, and `src/server/thresholds.ts` now delegate through `storage()`.
- **Postgres skeleton** (`src/server/storage/postgres.ts`):
  - Selected only when `STORAGE=postgres` (disabled by default; `sqlite` is default).
  - Includes `POSTGRES_SCHEMA` DDL and explicit `501 postgres_storage_not_implemented` stubs for all interface methods.
  - Added `src/server/storage/storage.test.ts` verifying default selection and `STORAGE=postgres` selection.

---

## Files Touched

### Created
- `src/config/registry.ts`
- `src/server/storage/types.ts`
- `src/server/storage/sqliteJson.ts`
- `src/server/storage/postgres.ts`
- `src/server/storage/index.ts`
- `src/server/storage/storage.test.ts`
- `SENTRY_UPDATE_NOTES.md`

### Modified
- `src/types/control.ts`
- `src/lib/labels.ts`
- `src/lib/api.ts`
- `src/server/catalog.ts`
- `src/server/changes.ts`
- `src/server/probes/probes.ts`
- `src/server/probes/probes.test.ts`
- `src/server/monitor.ts`
- `src/server/systems.ts`
- `src/server/mission.ts`
- `src/server/overview.ts`
- `src/server/account.ts`
- `src/server/db.ts`
- `src/server/users.ts`
- `src/server/liveSessions.ts`
- `src/server/store.ts`
- `src/server/thresholds.ts`
- `src/app/api/overview/route.ts`
- `src/app/layout.tsx`
- `src/providers/MuiProvider.tsx`
- `src/providers/OverviewProvider.tsx`
- `src/components/common/Panel.tsx`
- `src/components/common/Health.tsx`
- `src/components/common/Bits.tsx`
- `src/components/shell/AppShell.tsx`
- `src/components/monitor/OverviewView.tsx`

---

## Verification Results

All checks ran after the final code edit:
- `npm run typecheck`: passed (0 errors)
- `npm run lint`: passed (0 errors, 0 warnings)
- `npm run build`: passed (Next.js 16.2.4 Turbopack production build)
- All 14 test files (`node --no-warnings --import ./scripts/test-resolve.mjs <file>`): passed (`FAILED COUNT: 0`):
  - `src/lib/safeNext.test.ts` (23 checks)
  - `src/server/ai/verifyNumbers.test.ts` (24 checks)
  - `src/server/audit.test.ts` (5 passed)
  - `src/server/auth.test.ts` (21 checks)
  - `src/server/detect/detect.test.ts` (25 passed)
  - `src/server/guards.test.ts` (5 passed)
  - `src/server/logs.test.ts` (11 passed)
  - `src/server/logSource.test.ts` (4 passed)
  - `src/server/logSummary.test.ts` (4 passed)
  - `src/server/ops/ops.test.ts` (17 passed)
  - `src/server/people.test.ts` (32 passed)
  - `src/server/probes/probes.test.ts` (17 passed)
  - `src/server/redact.test.ts` (23 cases)
  - `src/server/storage/storage.test.ts` (2 passed)
- Local HTTP check on `http://127.0.0.1:3005`: `GET /login -> 200`, `GET / (unauth) -> 307`.

---

## Unfinished / Follow-Up Items

1. **Postgres storage driver (`STORAGE=postgres`)**: `src/server/storage/postgres.ts` is an intentional skeleton. Completing it requires installing a Postgres client (e.g., `pg`), running `POSTGRES_SCHEMA`, adapting async SQL queries (including replacing SQLite's synchronous `db().prepare(...).get/all/run` call sites with async queries or a compatible adapter), and configuring `DATABASE_URL`.
2. **Supabase queue lag probe**: `supabaseQueueLagProbe` in `src/server/probes/probes.ts` is a placeholder that reports `unknown` (`not configured` when env is unset, or placeholder status when configured). Implementing the live lag check requires wiring the Supabase query/RPC once credentials and table schema are finalized.
3. **Browser-rendered authenticated UI check**: Production server startup and unauthenticated routes (`/login` 200, `/` 307) were verified locally on `127.0.0.1:3005`; an interactive browser walkthrough of authenticated pages was not run without signing in.

---

## Phase 4 — Office Collector & Signed Ingest

- **Signed heartbeat ingest endpoint** (`src/app/api/ingest/heartbeat/route.ts`, `src/server/ingest.ts`):
  - Exposes `POST /api/ingest/heartbeat` accepting JSON snapshots of `probes`, `systems`, recent `logs` (or `recentLogs`), and optional `ops` state.
  - Verifies `x-sentry-signature` (HMAC-SHA256 over `${timestamp}.${rawBody}` using `INGEST_SECRET` via `timingSafeEqual`) and `x-sentry-timestamp` with a 5-minute replay window (`REPLAY_WINDOW_MS`), rejecting unsigned, misconfigured, invalid-signature, or out-of-window requests.
  - Redacts log lines/fields (`redactText`, `redactFields`) and writes through `storage().ingest.saveHeartbeat()`.
  - Updated `src/server/http.ts` (`handle(..., { allowIngest: true })`), `src/proxy.ts` (`SIGNED_INGEST_PATHS`), and `src/server/guards.test.ts` so machine-to-machine HMAC-authenticated ingest bypasses browser cookie/origin checks while preserving guard verification.
- **Storage layer support** (`src/server/storage/types.ts`, `src/server/storage/sqliteJson.ts`, `src/server/storage/postgres.ts`):
  - Added `IngestStore` (`saveHeartbeat`, `latestHeartbeat`) to `StorageBackend`.
  - `sqliteJson.ts` adds the `ingest_heartbeats` table and atomically stores snapshots, inserts recent logs into `logs`, and records `health_spans` for systems and `stack`.
  - `postgres.ts` adds `ingest_heartbeats` to `POSTGRES_SCHEMA` and `501` skeleton stubs for `ingest`.
- **Web vs. local mode** (`src/server/monitor.ts`, `src/server/moment.ts`, `src/server/logSync.ts`):
  - Added `sentryMode()` (`SENTRY_MODE=web` vs. default `SENTRY_MODE=local`).
  - When `SENTRY_MODE=web`, `latestProbes()`, `probeRound()`, `monitorOnce()`, `detectionContext()`, and `liveMoment()` read the latest ingested snapshot from `storage().ingest.latestHeartbeat()` instead of running local probes or pulling local backends; `logSync.ts` skips local backend pulls in web mode.
  - Default `SENTRY_MODE=local` preserves existing behavior unchanged.
- **Office collector script** (`scripts/collector.mjs`):
  - Imports `./test-resolve.mjs` and runs the existing probe logic (`runProbes`, `composeSystems`, `defaultProbeDeps`), optional ops/log collection, and recent log extraction every 30s (`SENTRY_COLLECTOR_INTERVAL_MS`, or `--once` for single shot).
  - Signs snapshots (`signHeartbeat`) and POSTs to `SENTRY_INGEST_URL` with exponential backoff + jitter (`postSnapshotWithRetry`), respecting `Retry-After` on `429` and catching all errors so it never crashes.
- **Tests** (`src/server/ingest.test.ts`):
  - Covers unsigned/misconfigured/tampered signature rejection, 5-minute replay window enforcement (past & future), storage persistence (snapshots, redacted logs, health spans), `SENTRY_MODE=web` vs. `local` switching, and collector signing + retry/backoff.

---

## Phase 5 — GitHub Changes Feed

- **Optional GitHub API source** (`src/server/changes.ts`):
  - Activated only when both `GITHUB_TOKEN` and `GITHUB_REPOS` are set (`githubChangesConfig()`); otherwise preserves the existing local `git log` behavior unchanged.
  - Supports comma-separated `owner/repo` specs with optional explicit `system:owner/repo` / `owner/repo=system` mapping, `@branch` selector, and registry-based system inference (`parseGithubRepos`).
  - Caches GitHub results for 60 seconds (`GITHUB_CACHE_MS`) and handles `403`/`429` rate limits (`x-ratelimit-remaining`, `x-ratelimit-reset`, `retry-after`) and HTTP/network errors without throwing, preserving previously cached entries.
- **Tests** (`src/server/changes.test.ts`):
  - Uses fake `fetch` to verify `GITHUB_TOKEN` + `GITHUB_REPOS` gating and local git fallback, commit mapping, 60-second caching, rate-limit handling without throwing, and recovery after the rate-limit window.

---

## Phase 4–5 Files & Verification

### Created
- `src/server/ingest.ts`
- `src/app/api/ingest/heartbeat/route.ts`
- `src/server/ingest.test.ts`
- `scripts/collector.mjs`
- `src/server/changes.test.ts`

### Modified
- `src/server/storage/types.ts`
- `src/server/storage/sqliteJson.ts`
- `src/server/storage/postgres.ts`
- `src/server/storage/storage.test.ts`
- `src/server/http.ts`
- `src/proxy.ts`
- `src/server/guards.test.ts`
- `src/server/monitor.ts`
- `src/server/moment.ts`
- `src/server/logSync.ts`
- `src/server/changes.ts`
- `SENTRY_UPDATE_NOTES.md`

### Verification Results (Post-Phase 4–5 Edits)
- `npm run typecheck`: passed (0 errors)
- `npm run lint`: passed (0 errors, 0 warnings)
- `npm run build`: passed (Next.js 16.2.4 Turbopack production build, includes `ƒ /api/ingest/heartbeat`)
- `node --no-warnings scripts/collector.mjs --once` (without env): exited cleanly with code 0
- All 16 test files (`node --no-warnings --import ./scripts/test-resolve.mjs <file>`): passed (`TOTAL TESTS: 16 FAILED COUNT: 0`), including `src/server/ingest.test.ts` (5 passed), `src/server/changes.test.ts` (3 passed), `src/server/guards.test.ts` (5 passed), and `src/server/storage/storage.test.ts` (2 passed).

---

## Security Fixes (Phase 4–5 Hardening)

- **HIGH-1 — Web-mode heartbeat staleness & missing-heartbeat handling** (`src/server/monitor.ts`, `src/server/moment.ts`, `src/server/detect/rules.ts`):
  - `latestProbes`, `probeRound`, `detectionContext`, `liveMoment`, `noDataReason`, and `opsFromSnapshot` now use server `receivedAtMs` (never collector `atMs`).
  - When no heartbeat has arrived in `SENTRY_MODE=web`, every system reports `unknown` with `"No heartbeat received yet"`.
  - When `now - receivedAtMs` exceeds `INGEST_STALE_SECONDS * 1000` (default `90`), every system is overridden to `unknown` with `"Office collector silent for N s"`, `ops` summaries are withheld, and the new `collector-silent` detection rule raises a `critical` alert that auto-resolves once heartbeats resume.
- **HIGH-2 — Server clock enforcement & health-history protection** (`src/server/ingest.ts`, `src/server/storage/sqliteJson.ts`, `src/server/probes/health.ts`):
  - `parseIngestSnapshot` rejects (400) body `atMs`/`at` more than 5 minutes from server `now`, stores `now` for `atMs` and `receivedAtMs`, and clamps `probe.at` and log timestamps to within 5 minutes of `now`.
  - `saveHeartbeat` passes server clock (`Math.min(snapshot.receivedAtMs, nowMs())`) to `recordHealthTx`, and `recordHealthTx` / `recordHealth` ignore `health_spans` rows with `to_ms > serverNow` so a future timestamp can never lock health history.
- **MEDIUM-3 — Pre-read header checks & 1 MB body cap** (`src/server/ingest.ts`):
  - `ingestHeartbeat` checks `Content-Length` (rejecting invalid headers with 400 and `> 1 MB` with 413) and validates the presence/format/window of `x-sentry-signature` and `x-sentry-timestamp` before reading the request stream, and enforces the 1 MB (`1048576` bytes) cap while reading the stream.
  - `verifyIngestSignature` runs before `JSON.parse` and storage writes (verified in `src/server/guards.test.ts`).
- **MEDIUM-4 — Replay protection & per-IP rate limit** (`src/server/ingest.ts`, `src/server/http.ts`):
  - Maintains a bounded in-memory store of seen signatures for the 5-minute replay window (409 on repeat) and requires strictly increasing `x-sentry-timestamp` and `atMs` per `collectorId` (409 on older/equal).
  - Adds per-IP rate limiting reusing `clientIp` and `pruneFailures` from `src/server/session.ts` (`429` with `Retry-After` via `HttpError.headers`), counting failed-signature attempts at 12x weight (`INGEST_FAIL_WEIGHT = 12`, `INGEST_RATE_MAX_WEIGHT = 60`).
- **MEDIUM-5 — JSON caps & `ops.summary` validation** (`src/server/ingest.ts`):
  - Caps `probes` at `200`, `systems[id].parts` at `20`, enforces JSON nesting depth checks, validates `ops.summary` through `readSummary` (rejecting malformed payloads with 400 instead of casting), and clamps all string lengths.
- **MEDIUM-6 — Control-char stripping, `slug`/`itemId` validation & UI audit** (`src/server/ingest.ts`):
  - Strips C0/DEL/C1 control characters from all ingested strings and `fields` keys/values; validates `slug` and `itemId` (and `ops.summary.stuck[].slug`) against `/^[\w.-]+$/` (dropping invalid values).
  - Audited `src/components` and `src/app`: zero `dangerouslySetInnerHTML` usages; log `message`, `logger`, `slug`, `itemId`, `fields`, `reason`, and `label` are not passed to `Markdown` and are rendered as plain React text or `encodeURIComponent`-encoded relative paths (`/trace/...`, `/trace?q=...`). No `src/components` edits were needed.
- **MEDIUM-7 — Ingested log row namespacing** (`src/server/storage/sqliteJson.ts`, `src/server/logs.ts`):
  - Replaced `splitLogId` with `ingestLogSource(collectorId)` (`ingest:<collectorId>`), preventing forged log IDs such as `samvadia-9001` from colliding with local `samvadia`/`socia` rows; updated `getLog` in `src/server/logs.ts` to resolve `ingest:*` IDs.
- **Additional hardening** (`src/server/ingest.ts`, `scripts/collector.mjs`, `src/server/changes.ts`):
  - All ingest 401 failures return a single generic body (`{ error: "unauthorized", message: "Unauthorized." }`) while logging specifics server-side.
  - `scripts/collector.mjs` enforces `https:` unless targeting `localhost` or loopback (`127.x.x.x`, `::1`), sets `redirect: "error"` on `fetch`, and retains `import "./test-resolve.mjs"` because direct `node scripts/collector.mjs` execution requires its `@/*` and extensionless `.ts` resolution hooks for `src/server/*`.
  - `src/server/changes.ts` rejects `.` and `..` repo segments in `parseGithubRepos`, requires `https:` for `GITHUB_API_URL`, and sets `redirect: "error"` on `fetch`.

### Verification Results (Post-Security Fixes)
- `npm run typecheck`: passed (0 errors)
- `npm run lint`: passed (0 errors, 0 warnings)
- `npm run build`: passed (Next.js 16.2.4 Turbopack production build)
- All 16 test files (`node --no-warnings --import ./scripts/test-resolve.mjs <file>`): passed (`TOTAL FILES: 16 FAILED: 0`), including `src/server/ingest.test.ts` (9 passed), `src/server/guards.test.ts` (6 passed), and `src/server/changes.test.ts` (4 passed).
