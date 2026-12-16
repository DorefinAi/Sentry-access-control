# Deploying Sentry on Vercel + Neon Postgres

Sentry runs in serverless web mode (`SENTRY_MODE=web`, `STORAGE=postgres`) on Vercel while an office collector (`scripts/collector.mjs`) pushes signed health, ops, and recent log snapshots over HTTPS from the office PC.

---

## Required Environment Variables

Set these on Vercel (names only; generate and store values in Vercel Project Settings — never commit secrets):

### Core Runtime & Database
- `DATABASE_URL` — Pooled Neon Postgres connection string. Adding the Neon integration from the Vercel Marketplace sets this for you; use the pooled (`-pooler`) host on Vercel. SSL is required for non-localhost hosts, pool `max` is capped at 3 for serverless, and every pooled connection sets `search_path` to the Sentry schema only (never `public`).
- `SENTRY_PG_PREPARED_STATEMENTS` — Set to `false` with a Neon pooled (`-pooler`) string; the pooler runs in transaction mode and rejects startup options.
- `SENTRY_PG_SCHEMA` — PostgreSQL schema name for Sentry isolation (default: `sentry`; validated against `^[a-z_][a-z0-9_]{0,40}$` and cannot be `public`).
- `STORAGE` — Set to `postgres`.
- `SENTRY_MODE` — Set to `web` (disables local probes/log pulls and reads from ingested heartbeats).
- `SENTRY_SECRET` — HMAC signing secret for Sentry login session cookies (32+ random characters).

### Signed Office Collector Ingest
- `INGEST_SECRET` — Shared HMAC-SHA256 secret used by `scripts/collector.mjs` and `POST /api/ingest/heartbeat` (32+ random characters).
- `INGEST_STALE_SECONDS` — Seconds without a heartbeat before systems report `unknown` and raise a `collector-silent` critical alert (default: `90`).

### Backend Owner APIs (optional on Vercel if used for live trace/people/login lookups)
- `SAMVADIA_API_URL` — Base URL of the Samvadia API reachable by the server (tunnel/HTTPS if queried from Vercel, or office LAN URL on the collector PC).
- `SAMVADIA_OWNER_KEY` — Owner API bearer key for Samvadia.
- `SOCIA_API_URL` — Base URL of the Socia API.
- `SOCIA_OWNER_KEY` — Owner API bearer key for Socia.

### GitHub Changes Feed
- `GITHUB_TOKEN` — GitHub personal access token (read-only repo commits scope) for the Changes screen.
- `GITHUB_REPOS` — Comma-separated `owner/repo` list (supports optional `system:owner/repo`, `owner/repo=system`, and `@branch`).

### Monitored Site & Service URLs (used on the office collector / launcher)
- `ASSIGNMENT_DESK_URL` — Assignment Desk frontend URL.
- `REPORTER_PORTAL_URL` — Reporter Portal local frontend URL.
- `REPORTER_PORTAL_CLOUD_URL` — Reporter Portal cloud URL.
- `DIGITAL_DESK_URL` — Digital Desk frontend URL.
- `WEBSITE_PUSH_URL` — Website Push service health base URL.
- `XVIDEOS_URL` — X Videos service URL.
- `SOCIA_SITE_URL` — Socia static site HTTPS URL.
- `PRODUCT_SITE_URL` — Product static site HTTPS URL.
- `OLLAMA_URL` — Ollama API URL (optional).

---

## Steps to Deploy on Vercel

1. **Create the database on Neon (a database dedicated to Sentry; Reporter Portal's Supabase project is not used or touched).** In the Vercel project: Storage > Marketplace > Neon > add. This creates a Neon project and sets `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` on Vercel. Add `SENTRY_PG_PREPARED_STATEMENTS=false` too. Never commit connection strings.

2. **Apply the one-time schema migration** using the **unpooled** string (copy `DATABASE_URL_UNPOOLED` from Vercel or the Neon console) from a machine with network access:
   ```bash
   DATABASE_URL="<unpooled Neon string>" node --no-warnings scripts/migrate-postgres.mjs
   ```
   This creates the `sentry` schema, all Sentry tables, indexes and `sentry.schema_version`. Safe to repeat; the app also checks `schema_version` on cold start. The Supabase-role REVOKE block skips silently on Neon.

3. **Import existing local console accounts, thresholds, and audit trail** (optional):
   First preview with `--dry-run`:
   ```bash
   node --no-warnings scripts/import-local-to-postgres.mjs --dry-run
   ```
   Then import into the `sentry` schema (using the unpooled Neon string; preserves `scrypt$` password hashes without printing them):
   ```bash
   DATABASE_URL="postgresql://..." node --no-warnings scripts/import-local-to-postgres.mjs
   ```

4. **Configure Vercel**:
   - Connect the repository (`vercel.json` sets `framework: "nextjs"` and `maxDuration: 30` for API routes).
   - `DATABASE_URL` is already set by the Neon integration (pooled). Set `SENTRY_PG_PREPARED_STATEMENTS=false`. Sentry's `pg` pool never issues named prepared statements, sets `search_path` to `sentry` on connect and `SET LOCAL search_path` in transactions, and schema-qualifies table names in SQL.
   - Add the remaining environment variables listed above (`STORAGE=postgres`, `SENTRY_MODE=web`, optional `SENTRY_PG_SCHEMA=sentry`, `SENTRY_SECRET`, `INGEST_SECRET`, `INGEST_STALE_SECONDS`, `GITHUB_TOKEN`, `GITHUB_REPOS`, and any needed site/backend URLs).

5. **Deploy** the project in Vercel and verify `GET /login` loads and signing in with an imported account succeeds.

---

## Running the Collector on the Office PC

On the office PC (where local services, `digital/.env`, backups, and LAN/localhost URLs are reachable):

1. Set the collector environment variables (for example in a local `.env` or PowerShell session):
   - `SENTRY_INGEST_URL` — `https://<your-vercel-domain>/api/ingest/heartbeat`
   - `INGEST_SECRET` — Must match `INGEST_SECRET` on Vercel
   - `SENTRY_COLLECTOR_ID` — Optional identifier (defaults to hostname, e.g. `office-pc-1`)
   - `SENTRY_COLLECTOR_INTERVAL_MS` — Optional interval in ms (default `30000`)
   - Plus the local backend/site URLs and owner keys (`SAMVADIA_API_URL`, `SAMVADIA_OWNER_KEY`, `SOCIA_API_URL`, `SOCIA_OWNER_KEY`, `ASSIGNMENT_DESK_URL`, `REPORTER_PORTAL_URL`, `REPORTER_PORTAL_CLOUD_URL`, `DIGITAL_DESK_URL`, `WEBSITE_PUSH_URL`, `XVIDEOS_URL`, `SOCIA_SITE_URL`, `PRODUCT_SITE_URL`, `OLLAMA_URL`).
2. Test a single round first:
   ```powershell
   node --no-warnings scripts/collector.mjs --once
   ```
3. Run continuously (or register it in Windows Task Scheduler / NSSM to start on boot):
   ```powershell
   node --no-warnings scripts/collector.mjs
   ```
