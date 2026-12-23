// PostgreSQL StorageBackend implementation using `pg` with serverless-friendly pooling.
// Selected when env STORAGE=postgres. Runs idempotent schema migration on first use,
// uses parameterized queries and transactions, enforces retention caps, and never writes
// local files or starts background timers.
import { Pool, type PoolConfig, type QueryResult, type QueryResultRow } from "pg";
import type { Health, IncidentEvent, LogEntry, LogErrorGroup, LogLevel, Notification, SystemId } from "@/types/control";
import type { AlertRecord } from "../alerts";
import { cleanEvidence } from "../evidence";
import { badRequest, HttpError } from "../http";
import type { IncidentRecord } from "../incidents";
import type { LogFilter, LogStats } from "../logs";
import type { OpsSource, OpsSummary } from "../ops/types";
import type { Span } from "../probes/health";
import { stackHealth, type ProbeResult, type SystemHealth } from "../probes/probes";
import type { Action, ConsoleLogin } from "../store";
import { ist, ms, nowMs } from "../time";
import { isRecord } from "../validate";
import {
  extractSamvadiaPoint,
  HEALTH_SPAN_GAP_MS,
  HIDDEN_USER,
  INGEST_HEARTBEATS_KEEP,
  ingestLogSource,
  isStoredUser,
  levelsFor,
  MAX_AUDIT_ACTIONS,
  MAX_AUDIT_LOGINS,
  mergeSlowestMap,
  NOISE_MESSAGES,
  NOTIFICATIONS_KEEP,
  parseJsonSafe,
  sameOpsSummary,
  trimLoginLogRecords,
} from "./shared";
import type {
  AlertsStore,
  AuditLoadResult,
  AuditSnapshot,
  AuditStore,
  HealthStore,
  IncidentsStore,
  IngestOpsState,
  IngestSnapshot,
  IngestStore,
  IngestWriteResult,
  LoginIpsStore,
  LogInsertRow,
  LogSourceRecord,
  LogsStore,
  NotificationsStore,
  OpsStore,
  SessionsStore,
  StorageBackend,
  StoredNotificationRecord,
  StoredSessionRecord,
  StoredUserRecord,
  ThresholdsReadResult,
  ThresholdsStore,
  UsersStore,
} from "./types";

export const CURRENT_SCHEMA_VERSION = 3;
export const DEFAULT_PG_SCHEMA = "sentry";
export const PG_SCHEMA_REGEX = /^[a-z_][a-z0-9_]{0,40}$/;

export function resolvePgSchema(explicit?: string): string {
  const raw = explicit !== undefined ? explicit : process.env.SENTRY_PG_SCHEMA;
  if (raw === undefined || (explicit === undefined && raw === "")) {
    return DEFAULT_PG_SCHEMA;
  }
  const candidate = raw.trim();
  if (!PG_SCHEMA_REGEX.test(candidate)) {
    throw new HttpError(
      500,
      "invalid_pg_schema",
      "Invalid SENTRY_PG_SCHEMA: must match ^[a-z_][a-z0-9_]{0,40}$.",
    );
  }
  if (candidate === "public" || candidate === "information_schema" || candidate.startsWith("pg_")) {
    throw new HttpError(
      500,
      "invalid_pg_schema",
      `Invalid SENTRY_PG_SCHEMA "${candidate}": Sentry must use a dedicated non-public schema.`,
    );
  }
  return candidate;
}

export function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function buildPostgresSchema(schema = DEFAULT_PG_SCHEMA): string {
  const valid = resolvePgSchema(schema);
  const s = quotePgIdent(valid);
  return `
CREATE SCHEMA IF NOT EXISTS ${s};

CREATE TABLE IF NOT EXISTS ${s}.schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  description TEXT
);

CREATE TABLE IF NOT EXISTS ${s}.logs (
  seq      BIGSERIAL PRIMARY KEY,
  source   TEXT      NOT NULL,
  src_id   TEXT      NOT NULL,
  at_ms    BIGINT    NOT NULL,
  at       TIMESTAMPTZ NOT NULL,
  system   TEXT      NOT NULL,
  level    TEXT      NOT NULL,
  logger   TEXT,
  message  TEXT      NOT NULL,
  slug     TEXT,
  item_id  TEXT,
  fields   JSONB,
  UNIQUE (source, src_id)
);
CREATE INDEX IF NOT EXISTS logs_at ON ${s}.logs (at_ms DESC, seq DESC);
CREATE INDEX IF NOT EXISTS logs_system_at ON ${s}.logs (system, at_ms DESC);
CREATE INDEX IF NOT EXISTS logs_slug_at ON ${s}.logs (slug, at_ms) WHERE slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${s}.log_sources (
  source      TEXT PRIMARY KEY,
  cursor      TEXT NOT NULL DEFAULT '0',
  last_try_ms BIGINT,
  last_ok_ms  BIGINT,
  last_error  TEXT,
  dropped     INTEGER NOT NULL DEFAULT 0,
  heartbeats  JSONB,
  base        TEXT
);

CREATE TABLE IF NOT EXISTS ${s}.ops_snapshots (
  id       BIGSERIAL PRIMARY KEY,
  source   TEXT    NOT NULL,
  at_ms    BIGINT  NOT NULL,
  until_ms BIGINT,
  date     TEXT,
  ok       BOOLEAN NOT NULL,
  error    TEXT,
  body     JSONB
);
CREATE INDEX IF NOT EXISTS ops_snapshots_src_at ON ${s}.ops_snapshots (source, at_ms);

CREATE TABLE IF NOT EXISTS ${s}.ops_daily (
  source  TEXT   NOT NULL,
  date    TEXT   NOT NULL,
  at_ms   BIGINT NOT NULL,
  body    JSONB  NOT NULL,
  slowest JSONB,
  PRIMARY KEY (source, date)
);

CREATE TABLE IF NOT EXISTS ${s}.health_spans (
  id      BIGSERIAL PRIMARY KEY,
  target  TEXT   NOT NULL,
  health  TEXT   NOT NULL,
  reason  TEXT,
  from_ms BIGINT NOT NULL,
  to_ms   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS health_spans_target ON ${s}.health_spans (target, to_ms);
CREATE INDEX IF NOT EXISTS health_spans_to ON ${s}.health_spans (to_ms);

CREATE TABLE IF NOT EXISTS ${s}.alerts (
  id         TEXT    PRIMARY KEY,
  seq        INTEGER NOT NULL UNIQUE,
  dedupe_key TEXT    NOT NULL,
  state      TEXT    NOT NULL,
  hold       BOOLEAN NOT NULL DEFAULT FALSE,
  fired_ms   BIGINT  NOT NULL,
  data       JSONB   NOT NULL
);
CREATE INDEX IF NOT EXISTS alerts_key_state ON ${s}.alerts (dedupe_key, state);
CREATE INDEX IF NOT EXISTS alerts_fired ON ${s}.alerts (fired_ms DESC);
CREATE INDEX IF NOT EXISTS alerts_state ON ${s}.alerts (state, hold);

CREATE TABLE IF NOT EXISTS ${s}.incidents (
  id        TEXT    PRIMARY KEY,
  seq       INTEGER NOT NULL UNIQUE,
  status    TEXT    NOT NULL,
  opened_ms BIGINT  NOT NULL,
  data      JSONB   NOT NULL
);
CREATE INDEX IF NOT EXISTS incidents_status ON ${s}.incidents (status, opened_ms DESC);

CREATE TABLE IF NOT EXISTS ${s}.notifications (
  id    TEXT    PRIMARY KEY,
  seq   INTEGER NOT NULL UNIQUE,
  at_ms BIGINT  NOT NULL,
  data  JSONB   NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_at ON ${s}.notifications (at_ms DESC);

CREATE TABLE IF NOT EXISTS ${s}.login_ips (
  app      TEXT   NOT NULL,
  "user"   TEXT   NOT NULL,
  ip       TEXT   NOT NULL,
  first_ms BIGINT NOT NULL,
  PRIMARY KEY (app, "user", ip)
);

CREATE TABLE IF NOT EXISTS ${s}.sentry_users (
  username             TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  role                 TEXT NOT NULL,
  password_hash        TEXT NOT NULL,
  disabled             BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ,
  sessions_valid_after BIGINT,
  prefs                JSONB
);

CREATE TABLE IF NOT EXISTS ${s}.sentry_sessions (
  sid        TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES ${s}.sentry_users (username) ON DELETE CASCADE,
  iat        BIGINT NOT NULL,
  exp        BIGINT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ip         TEXT NOT NULL,
  user_agent TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sentry_sessions_user ON ${s}.sentry_sessions (username, exp);

CREATE TABLE IF NOT EXISTS ${s}.sentry_audit_actions (
  id       BIGSERIAL PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL,
  username TEXT NOT NULL,
  kind     TEXT NOT NULL,
  text     TEXT NOT NULL,
  evidence JSONB,
  real_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ${s}.sentry_audit_logins (
  id         TEXT PRIMARY KEY,
  seq        INTEGER NOT NULL DEFAULT 0,
  username   TEXT NOT NULL,
  name       TEXT,
  role       TEXT,
  at         TIMESTAMPTZ NOT NULL,
  ip         TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  result     TEXT NOT NULL,
  iat        BIGINT,
  ended_at   TIMESTAMPTZ,
  last_seen  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ${s}.sentry_thresholds (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS ${s}.ingest_heartbeats (
  id             BIGSERIAL PRIMARY KEY,
  collector_id   TEXT      NOT NULL,
  at_ms          BIGINT    NOT NULL,
  received_at_ms BIGINT    NOT NULL,
  probes         JSONB     NOT NULL,
  systems        JSONB     NOT NULL,
  logs           JSONB     NOT NULL,
  ops            JSONB
);
CREATE INDEX IF NOT EXISTS ingest_heartbeats_at ON ${s}.ingest_heartbeats (received_at_ms DESC, id DESC);
`;
}

export const POSTGRES_SCHEMA = buildPostgresSchema(DEFAULT_PG_SCHEMA);

export function buildPostgresRevokeSql(schema = DEFAULT_PG_SCHEMA): string {
  const valid = resolvePgSchema(schema);
  const literal = `'${valid.replace(/'/g, "''")}'`;
  return `
DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', ${literal}, r);
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', ${literal}, r);
      EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
        NULL;
      END;
    END IF;
  END LOOP;
  BEGIN
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', ${literal});
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', ${literal});
  EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
    NULL;
  END;
END
$$;
`.trim();
}

export const POSTGRES_REVOKE_SQL = buildPostgresRevokeSql(DEFAULT_PG_SCHEMA);

export interface PgClientLike {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
  release(): void;
}

export interface PgPoolLike {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export function resolveDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim() || process.env.SENTRY_POSTGRES_URL?.trim();
  if (!url) {
    throw new HttpError(500, "postgres_not_configured", "DATABASE_URL must be set when STORAGE=postgres.");
  }
  return url;
}

export function sslConfigForUrl(connectionString: string): false | { rejectUnauthorized: boolean } {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (isLocal || parsed.searchParams.get("sslmode") === "disable") return false;
    return { rejectUnauthorized: false };
  } catch {
    return { rejectUnauthorized: false };
  }
}

export function isTransactionPoolerUrl(connectionString: string): boolean {
  if (process.env.SENTRY_PG_PREPARED_STATEMENTS?.trim().toLowerCase() === "false") {
    return true;
  }
  try {
    const parsed = new URL(connectionString);
    if (parsed.port === "6543") return true;
    if (parsed.searchParams.get("pgbouncer")?.toLowerCase() === "true") return true;
    if (parsed.searchParams.get("prepare")?.toLowerCase() === "false") return true;
    return false;
  } catch {
    return false;
  }
}

export function buildPgPoolConfig(
  connectionString = resolveDatabaseUrl(),
  schema = resolvePgSchema(),
): PoolConfig & { preparedStatementsDisabled: boolean; schema: string } {
  const validSchema = resolvePgSchema(schema);
  const quotedSchema = quotePgIdent(validSchema);
  const transactionPooler = isTransactionPoolerUrl(connectionString);
  // node-postgres only creates server-side named prepared statements when QueryConfig.name is set.
  // Sentry never sets `name`, and for transaction poolers (port 6543 / ?pgbouncer=true) we also
  // avoid startup `options` and enforce schema isolation via onConnect + SET LOCAL + qualified SQL.
  return {
    connectionString,
    max: 3,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    ssl: sslConfigForUrl(connectionString),
    schema: validSchema,
    preparedStatementsDisabled: transactionPooler,
    onConnect: async (client) => {
      await client.query(`SET search_path TO ${quotedSchema}`);
    },
  };
}

export function createPostgresPool(connectionString = resolveDatabaseUrl(), schema = resolvePgSchema()): Pool {
  const cfg = buildPgPoolConfig(connectionString, schema);
  const poolConfig: PoolConfig = {
    connectionString: cfg.connectionString,
    max: cfg.max,
    idleTimeoutMillis: cfg.idleTimeoutMillis,
    connectionTimeoutMillis: cfg.connectionTimeoutMillis,
    allowExitOnIdle: cfg.allowExitOnIdle,
    ssl: cfg.ssl,
    onConnect: cfg.onConnect,
  };
  return new Pool(poolConfig);
}

function isMissingRelationOrSchemaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "42P01" || code === "3F000") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /schema not found|does not exist|relation .* not found/i.test(msg);
}

function isIgnorableRevokeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "42501" || code === "42704" || code === "0A000") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /unkonwn language|unknown language|pg_roles|insufficient_privilege|permission denied|does not exist/i.test(msg);
}

export async function applyPostgresSchema(
  pool: PgPoolLike,
  schema = resolvePgSchema(),
): Promise<{ version: number; migrated: boolean }> {
  const validSchema = resolvePgSchema(schema);
  const qSchema = quotePgIdent(validSchema);

  let current = 0;
  try {
    const verRes = await pool.query<{ v: number | string | null }>(`SELECT max(version) AS v FROM ${qSchema}.schema_version`);
    current = Number(verRes.rows[0]?.v ?? 0);
    if (current >= CURRENT_SCHEMA_VERSION) {
      return { version: current, migrated: false };
    }
  } catch (err) {
    if (!isMissingRelationOrSchemaError(err)) throw err;
    current = 0;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${qSchema}`);
    await client.query(`SET LOCAL search_path TO ${qSchema}`);
    if (current === 0) {
      await client.query(buildPostgresSchema(validSchema));
    }
    await client.query(`ALTER TABLE ${qSchema}.sentry_audit_actions ADD COLUMN IF NOT EXISTS real_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE ${qSchema}.sentry_audit_logins ADD COLUMN IF NOT EXISTS seq INTEGER NOT NULL DEFAULT 0`);
    await client.query(
      `INSERT INTO ${qSchema}.schema_version (version, description) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
      [1, "Initial Sentry PostgreSQL schema"],
    );
    await client.query(
      `INSERT INTO ${qSchema}.schema_version (version, description) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
      [2, "Add audit action real_at and audit login sequence columns"],
    );
    await client.query(
      `INSERT INTO ${qSchema}.schema_version (version, description) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
      [CURRENT_SCHEMA_VERSION, "Isolate Sentry tables in dedicated schema and revoke public/Supabase API roles"],
    );
    await client.query("COMMIT");

    try {
      await client.query(buildPostgresRevokeSql(validSchema));
    } catch (err) {
      if (!isIgnorableRevokeError(err)) throw err;
    }

    return { version: CURRENT_SCHEMA_VERSION, migrated: true };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

function toIstString(val: unknown): string {
  if (val instanceof Date) return ist(val.getTime());
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? val : ist(parsed);
  }
  return ist(Number(val));
}

function toUtcIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? val : new Date(parsed).toISOString();
  }
  return new Date(Number(val)).toISOString();
}

const nowSec = () => Math.floor(Date.now() / 1000);
const THRESHOLDS_KEY = "thresholds";

export interface PostgresStorageOptions {
  pool?: PgPoolLike;
  schema?: string;
}

export function createPostgresStorage(opts?: PostgresStorageOptions): StorageBackend {
  const schema = resolvePgSchema(opts?.schema);
  const qSchema = quotePgIdent(schema);
  let pool: PgPoolLike | null = opts?.pool ?? null;
  let poolUrl: string | null = null;
  let schemaPromise: Promise<void> | null = null;

  function getPool(): PgPoolLike {
    if (opts?.pool) return opts.pool;
    const url = resolveDatabaseUrl();
    if (!pool || poolUrl !== url) {
      if (pool) void pool.end().catch(() => undefined);
      pool = createPostgresPool(url, schema);
      poolUrl = url;
      schemaPromise = null;
    }
    return pool;
  }

  async function ensureReady(): Promise<PgPoolLike> {
    const p = getPool();
    if (!schemaPromise) {
      schemaPromise = applyPostgresSchema(p, schema)
        .then(() => undefined)
        .catch((err) => {
          schemaPromise = null;
          throw err;
        });
    }
    await schemaPromise;
    return p;
  }

  async function query<R extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    const p = await ensureReady();
    return p.query<R>(text, values);
  }

  async function withTx<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const p = await ensureReady();
    const client = await p.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL search_path TO ${qSchema}`);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // ─── 1. Users (sentry_users) ──────────────────────────────────────────────

  interface PgUserRow {
    username: string;
    name: string;
    role: string;
    password_hash: string;
    disabled: boolean;
    created_at: Date | string | null;
    updated_at: Date | string | null;
    sessions_valid_after: string | number | null;
    prefs: unknown;
  }

  function rowToUser(r: PgUserRow): StoredUserRecord {
    const prefs = parseJsonSafe<StoredUserRecord["prefs"]>(r.prefs);
    return {
      username: r.username,
      name: r.name,
      role: r.role as StoredUserRecord["role"],
      passwordHash: r.password_hash,
      ...(r.disabled ? { disabled: true } : {}),
      ...(r.created_at ? { createdAt: toIstString(r.created_at) } : {}),
      ...(r.updated_at ? { updatedAt: toIstString(r.updated_at) } : {}),
      ...(r.sessions_valid_after !== null && r.sessions_valid_after !== undefined
        ? { sessionsValidAfter: Number(r.sessions_valid_after) }
        : {}),
      ...(prefs ? { prefs } : {}),
    };
  }

  const usersStore: UsersStore = {
    filePath: () => `postgres:${schema}.sentry_users`,
    async loadUsers(): Promise<StoredUserRecord[] | null> {
      const res = await query<PgUserRow>(
        `SELECT username, name, role, password_hash, disabled, created_at, updated_at, sessions_valid_after, prefs FROM ${qSchema}.sentry_users ORDER BY username ASC`,
      );
      return res.rows.map(rowToUser).filter(isStoredUser);
    },
    async updateUsers<T>(change: (users: StoredUserRecord[]) => T | Promise<T>): Promise<T> {
      return withTx(async (client) => {
        const res = await client.query<PgUserRow>(
          `SELECT username, name, role, password_hash, disabled, created_at, updated_at, sessions_valid_after, prefs FROM ${qSchema}.sentry_users ORDER BY username ASC FOR UPDATE`,
        );
        const existing = res.rows.map(rowToUser);
        const beforeNames = new Set(existing.map((u) => u.username));
        const working = existing.map((u) => ({ ...u, ...(u.prefs ? { prefs: structuredClone(u.prefs) } : {}) }));
        const result = await change(working);
        const sorted = [...working].sort((a, b) => a.username.localeCompare(b.username));
        const afterNames = new Set(sorted.map((u) => u.username));

        for (const name of beforeNames) {
          if (!afterNames.has(name)) {
            await client.query(`DELETE FROM ${qSchema}.sentry_users WHERE username = $1`, [name]);
          }
        }
        for (const u of sorted) {
          await client.query(
            `INSERT INTO ${qSchema}.sentry_users (username, name, role, password_hash, disabled, created_at, updated_at, sessions_valid_after, prefs)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
             ON CONFLICT (username) DO UPDATE SET
               name = EXCLUDED.name,
               role = EXCLUDED.role,
               password_hash = EXCLUDED.password_hash,
               disabled = EXCLUDED.disabled,
               created_at = EXCLUDED.created_at,
               updated_at = EXCLUDED.updated_at,
               sessions_valid_after = EXCLUDED.sessions_valid_after,
               prefs = EXCLUDED.prefs`,
            [
              u.username,
              u.name,
              u.role,
              u.passwordHash,
              Boolean(u.disabled),
              u.createdAt ?? null,
              u.updatedAt ?? null,
              u.sessionsValidAfter ?? null,
              u.prefs ? JSON.stringify(u.prefs) : null,
            ],
          );
        }
        return result;
      });
    },
  };

  // ─── 2. Sessions (sentry_sessions) ────────────────────────────────────────

  interface PgSessionRow {
    sid: string;
    username: string;
    iat: string | number;
    exp: string | number;
    started_at: Date | string;
    ip: string;
    user_agent: string;
  }

  const sessionsStore: SessionsStore = {
    filePath: () => `postgres:${schema}.sentry_sessions`,
    async listSessions(username?: string): Promise<StoredSessionRecord[]> {
      const now = nowSec();
      const res = username
        ? await query<PgSessionRow>(
            `SELECT sid, username, iat, exp, started_at, ip, user_agent FROM ${qSchema}.sentry_sessions WHERE exp > $1 AND username = $2 ORDER BY started_at ASC`,
            [now, username],
          )
        : await query<PgSessionRow>(
            `SELECT sid, username, iat, exp, started_at, ip, user_agent FROM ${qSchema}.sentry_sessions WHERE exp > $1 ORDER BY started_at ASC`,
            [now],
          );
      return res.rows.map((r) => ({
        sid: r.sid,
        user: r.username,
        iat: Number(r.iat),
        exp: Number(r.exp),
        startedAt: toIstString(r.started_at),
        ip: r.ip,
        userAgent: r.user_agent,
      }));
    },
    async addSession(s: StoredSessionRecord): Promise<void> {
      await withTx(async (client) => {
        await client.query(`DELETE FROM ${qSchema}.sentry_sessions WHERE exp <= $1`, [nowSec()]);
        await client.query(
          `INSERT INTO ${qSchema}.sentry_sessions (sid, username, iat, exp, started_at, ip, user_agent)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (sid) DO UPDATE SET
             iat = EXCLUDED.iat,
             exp = EXCLUDED.exp,
             started_at = EXCLUDED.started_at,
             ip = EXCLUDED.ip,
             user_agent = EXCLUDED.user_agent`,
          [s.sid, s.user, s.iat, s.exp, s.startedAt, s.ip, s.userAgent],
        );
      });
    },
    async endSession(sid: string): Promise<void> {
      await query(`DELETE FROM ${qSchema}.sentry_sessions WHERE sid = $1`, [sid]);
    },
    async endSessionsOf(username: string, keepSid?: string): Promise<number> {
      return withTx(async (client) => {
        const now = nowSec();
        await client.query(`DELETE FROM ${qSchema}.sentry_sessions WHERE exp <= $1`, [now]);
        const res = keepSid
          ? await client.query(`DELETE FROM ${qSchema}.sentry_sessions WHERE username = $1 AND exp > $2 AND sid <> $3`, [username, now, keepSid])
          : await client.query(`DELETE FROM ${qSchema}.sentry_sessions WHERE username = $1 AND exp > $2`, [username, now]);
        return res.rowCount ?? 0;
      });
    },
    async touchSession(sid: string, iat: number): Promise<void> {
      await query(`UPDATE ${qSchema}.sentry_sessions SET iat = $1 WHERE sid = $2 AND exp > $3`, [iat, sid, nowSec()]);
    },
  };

  // ─── 3. Audit trail (sentry_audit_actions & sentry_audit_logins) ──────────

  interface PgActionRow {
    at: Date | string;
    username: string;
    kind: string;
    text: string;
    evidence: unknown;
    real_at: Date | string | null;
  }

  interface PgLoginRow {
    id: string;
    username: string;
    name: string | null;
    role: string | null;
    at: Date | string;
    ip: string;
    user_agent: string;
    result: string;
    iat: string | number | null;
    ended_at: Date | string | null;
    last_seen: Date | string | null;
  }

  const auditStore: AuditStore = {
    filePath: () => `postgres:${schema}.sentry_audit`,
    async loadAudit(): Promise<AuditLoadResult> {
      const [actionsRes, loginsRes] = await Promise.all([
        query<PgActionRow>(`SELECT at, username, kind, text, evidence, real_at FROM ${qSchema}.sentry_audit_actions ORDER BY id ASC`),
        query<PgLoginRow>(
          `SELECT id, username, name, role, at, ip, user_agent, result, iat, ended_at, last_seen FROM ${qSchema}.sentry_audit_logins ORDER BY seq ASC, at ASC, id ASC`,
        ),
      ]);
      if (!actionsRes.rows.length && !loginsRes.rows.length) {
        return { snapshot: null, broken: false };
      }
      const actionLog: Action[] = actionsRes.rows.map((r) => {
        const ev = parseJsonSafe<Action["evidence"]>(r.evidence);
        return {
          at: toIstString(r.at),
          user: r.username,
          kind: r.kind as Action["kind"],
          text: r.text,
          ...(ev ? { evidence: ev } : {}),
          ...(r.real_at ? { realAt: toUtcIso(r.real_at) } : {}),
        };
      });
      const loginLog: ConsoleLogin[] = loginsRes.rows.map((r) => ({
        id: r.id,
        user: r.username,
        name: r.name,
        role: r.role,
        at: toIstString(r.at),
        ip: r.ip,
        userAgent: r.user_agent,
        result: r.result as ConsoleLogin["result"],
        ...(r.iat !== null && r.iat !== undefined ? { iat: Number(r.iat) } : {}),
        ...(r.ended_at ? { endedAt: toIstString(r.ended_at) } : {}),
        ...(r.last_seen ? { lastSeen: toIstString(r.last_seen) } : {}),
      }));
      return { snapshot: { version: 1, actionLog, loginLog }, broken: false };
    },
    async saveAudit(snapshot: AuditSnapshot): Promise<void> {
      const actions = snapshot.actionLog.slice(-MAX_AUDIT_ACTIONS);
      const logins = trimLoginLogRecords(snapshot.loginLog, MAX_AUDIT_LOGINS).map((l) =>
        l.result === "success" ? l : { ...l, user: HIDDEN_USER },
      );

      await withTx(async (client) => {
        await client.query(`DELETE FROM ${qSchema}.sentry_audit_actions`);
        for (const a of actions) {
          await client.query(
            `INSERT INTO ${qSchema}.sentry_audit_actions (at, username, kind, text, evidence, real_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [a.at, a.user, a.kind, a.text, a.evidence ? JSON.stringify(a.evidence) : null, a.realAt ?? null],
          );
        }
        await client.query(`DELETE FROM ${qSchema}.sentry_audit_logins`);
        for (let i = 0; i < logins.length; i++) {
          const l = logins[i];
          await client.query(
            `INSERT INTO ${qSchema}.sentry_audit_logins (id, seq, username, name, role, at, ip, user_agent, result, iat, ended_at, last_seen)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              l.id,
              i + 1,
              l.user,
              l.name,
              l.role,
              l.at,
              l.ip,
              l.userAgent,
              l.result,
              l.iat ?? null,
              l.endedAt ?? null,
              l.lastSeen ?? null,
            ],
          );
        }
      });
    },
  };

  // ─── 4. Thresholds (sentry_thresholds) ────────────────────────────────────

  const thresholdsStore: ThresholdsStore = {
    filePath: () => `postgres:${schema}.sentry_thresholds`,
    async loadRaw(): Promise<ThresholdsReadResult> {
      const res = await query<{ value: unknown }>(`SELECT value FROM ${qSchema}.sentry_thresholds WHERE key = $1`, [THRESHOLDS_KEY]);
      if (!res.rows.length) return { raw: null, readable: true, key: `postgres:${schema}.sentry_thresholds` };
      const parsed = parseJsonSafe<unknown>(res.rows[0].value);
      return { raw: isRecord(parsed) ? parsed : null, readable: true, key: `postgres:${schema}.sentry_thresholds` };
    },
    async saveRaw(_key: string, body: string): Promise<void> {
      const parsed = JSON.parse(body) as unknown;
      await query(
        `INSERT INTO ${qSchema}.sentry_thresholds (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [THRESHOLDS_KEY, JSON.stringify(parsed)],
      );
    },
  };

  // ─── 5. Health spans (health_spans) ───────────────────────────────────────

  interface PgHealthRow {
    id: string | number;
    target: string;
    health: string;
    reason: string | null;
    from_ms: string | number;
    to_ms: string | number;
  }

  const toSpan = (r: PgHealthRow): Span => ({
    id: Number(r.id),
    target: r.target,
    health: r.health as Health,
    reason: r.reason,
    fromMs: Number(r.from_ms),
    toMs: Number(r.to_ms),
  });

  async function recordHealthTx(
    client: PgClientLike,
    target: string,
    health: Health,
    reason: string,
    at: number,
    serverNow?: number,
  ): Promise<void> {
    const safeAt = serverNow !== undefined ? Math.min(at, serverNow) : at;
    const ceiling = serverNow !== undefined ? serverNow : Math.max(at, nowMs());
    const lastRes = await client.query<{ id: string | number; health: string; reason: string | null; to_ms: string | number }>(
      `SELECT id, health, reason, to_ms FROM ${qSchema}.health_spans WHERE target = $1 AND to_ms <= $2 ORDER BY to_ms DESC, id DESC LIMIT 1`,
      [target, ceiling],
    );
    const last = lastRes.rows[0];
    const lastToMs = last ? Number(last.to_ms) : 0;
    if (last && safeAt < lastToMs) return;
    const touching = !!last && safeAt - lastToMs <= HEALTH_SPAN_GAP_MS;
    if (last && touching && last.health === health) {
      await client.query(`UPDATE ${qSchema}.health_spans SET to_ms = $1, reason = $2 WHERE id = $3`, [
        safeAt,
        health === "ok" ? last.reason : reason,
        Number(last.id),
      ]);
      return;
    }
    await client.query(
      `INSERT INTO ${qSchema}.health_spans (target, health, reason, from_ms, to_ms) VALUES ($1, $2, $3, $4, $5)`,
      [target, health, reason, touching ? lastToMs : safeAt, safeAt],
    );
  }

  const healthStore: HealthStore = {
    async recordHealth(target, health, reason, at, serverNow) {
      await withTx((client) => recordHealthTx(client, target, health, reason, at, serverNow));
    },
    async spansBetween(target, fromMs, toMs) {
      const res = await query<PgHealthRow>(
        `SELECT id, target, health, reason, from_ms, to_ms FROM ${qSchema}.health_spans WHERE target = $1 AND to_ms >= $2 AND from_ms <= $3 ORDER BY from_ms ASC, id ASC`,
        [target, fromMs, toMs],
      );
      return res.rows.map(toSpan);
    },
    async healthAt(target, t) {
      const res = await query<PgHealthRow>(
        `SELECT id, target, health, reason, from_ms, to_ms FROM ${qSchema}.health_spans WHERE target = $1 AND from_ms <= $2 ORDER BY from_ms DESC, id DESC LIMIT 1`,
        [target, t],
      );
      const row = res.rows[0];
      if (!row || t - Number(row.to_ms) > HEALTH_SPAN_GAP_MS) return null;
      return { health: row.health as Health, reason: row.reason };
    },
    async firstSampleSince(fromMs) {
      const res = await query<{ t: string | number | null }>(`SELECT min(from_ms) AS t FROM ${qSchema}.health_spans WHERE to_ms >= $1`, [fromMs]);
      const t = res.rows[0]?.t;
      return t === null || t === undefined ? null : Math.max(Number(t), fromMs);
    },
    async stackSpanBounds() {
      const res = await query<{ from_ms: string | number; to_ms: string | number }>(
        `SELECT from_ms, to_ms FROM ${qSchema}.health_spans WHERE target = 'stack'`,
      );
      return res.rows.map((r) => ({ fromMs: Number(r.from_ms), toMs: Number(r.to_ms) }));
    },
    async pruneHealth(beforeMs) {
      await query(`DELETE FROM ${qSchema}.health_spans WHERE to_ms < $1`, [beforeMs]);
    },
  };

  // ─── 6. Ingest heartbeats (ingest_heartbeats) ─────────────────────────────

  const ingestStore: IngestStore = {
    async saveHeartbeat(snapshot: IngestSnapshot): Promise<IngestWriteResult> {
      return withTx(async (client) => {
        await client.query(
          `INSERT INTO ${qSchema}.ingest_heartbeats (collector_id, at_ms, received_at_ms, probes, systems, logs, ops) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb)`,
          [
            snapshot.collectorId,
            snapshot.atMs,
            snapshot.receivedAtMs,
            JSON.stringify(snapshot.probes),
            JSON.stringify(snapshot.systems),
            JSON.stringify(snapshot.logs),
            snapshot.ops ? JSON.stringify(snapshot.ops) : null,
          ],
        );
        await client.query(
          `DELETE FROM ${qSchema}.ingest_heartbeats WHERE id NOT IN (SELECT id FROM ${qSchema}.ingest_heartbeats ORDER BY received_at_ms DESC, id DESC LIMIT $1)`,
          [INGEST_HEARTBEATS_KEEP],
        );

        const logSource = ingestLogSource(snapshot.collectorId);
        const serverNow = nowMs();
        const healthAtMs = Math.min(snapshot.receivedAtMs, serverNow);
        let logsInserted = 0;

        for (const entry of snapshot.logs) {
          const srcId = entry.id.trim().slice(0, 120);
          if (!srcId) continue;
          const parsedAt = Date.parse(entry.at);
          const atMs = Number.isNaN(parsedAt) ? healthAtMs : parsedAt;
          const atIso = Number.isNaN(parsedAt) ? new Date(healthAtMs).toISOString() : new Date(atMs).toISOString();
          const res = await client.query(
            `INSERT INTO ${qSchema}.logs (source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
             ON CONFLICT (source, src_id) DO NOTHING`,
            [
              logSource,
              srcId,
              atMs,
              atIso,
              entry.system,
              entry.level,
              entry.logger ?? null,
              entry.message,
              entry.slug ?? null,
              entry.itemId ?? null,
              entry.fields ? JSON.stringify(entry.fields) : null,
            ],
          );
          logsInserted += res.rowCount ?? 0;
        }

        for (const [id, h] of Object.entries(snapshot.systems)) {
          await recordHealthTx(client, id, h.health, h.reason, healthAtMs, serverNow);
        }
        const stack = stackHealth(snapshot.systems);
        await recordHealthTx(client, "stack", stack.health, stack.reason, healthAtMs, serverNow);

        return { atMs: snapshot.atMs, receivedAtMs: snapshot.receivedAtMs, logsInserted };
      });
    },
    async latestHeartbeat(): Promise<IngestSnapshot | null> {
      const res = await query<{
        collector_id: string;
        at_ms: string | number;
        received_at_ms: string | number;
        probes: unknown;
        systems: unknown;
        logs: unknown;
        ops: unknown;
      }>(`SELECT collector_id, at_ms, received_at_ms, probes, systems, logs, ops FROM ${qSchema}.ingest_heartbeats ORDER BY received_at_ms DESC, id DESC LIMIT 1`);
      const row = res.rows[0];
      if (!row) return null;
      const probes = parseJsonSafe<ProbeResult[]>(row.probes);
      const systems = parseJsonSafe<Record<SystemId, SystemHealth>>(row.systems);
      const logs = parseJsonSafe<LogEntry[]>(row.logs);
      const ops = parseJsonSafe<Partial<Record<"samvadia" | "socia", IngestOpsState>>>(row.ops);
      if (!systems) return null;
      return {
        collectorId: row.collector_id,
        atMs: Number(row.at_ms),
        receivedAtMs: Number(row.received_at_ms),
        probes: Array.isArray(probes) ? probes : [],
        systems,
        logs: Array.isArray(logs) ? logs : [],
        ...(ops ? { ops } : {}),
      };
    },
  };

  // ─── 7. Alerts (alerts) ───────────────────────────────────────────────────

  const alertsStore: AlertsStore = {
    async listAlertRecords(limit = 1000) {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.alerts ORDER BY fired_ms DESC, seq DESC LIMIT $1`, [limit]);
      return res.rows.map((r) => parseJsonSafe<AlertRecord>(r.data)).filter((a): a is AlertRecord => a !== null);
    },
    async activeAlertRecords() {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.alerts WHERE state <> 'resolved' ORDER BY fired_ms DESC`);
      return res.rows.map((r) => parseJsonSafe<AlertRecord>(r.data)).filter((a): a is AlertRecord => a !== null);
    },
    async heldAlertRecords() {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.alerts WHERE state = 'resolved' AND hold = TRUE`);
      return res.rows.map((r) => parseJsonSafe<AlertRecord>(r.data)).filter((a): a is AlertRecord => a !== null);
    },
    async alertsFiredUpTo(t, limit = 1000) {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.alerts WHERE fired_ms <= $1 ORDER BY fired_ms DESC LIMIT $2`, [t, limit]);
      return res.rows.map((r) => parseJsonSafe<AlertRecord>(r.data)).filter((a): a is AlertRecord => a !== null);
    },
    async getAlertRecord(id) {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.alerts WHERE id = $1`, [id.toUpperCase()]);
      return res.rows[0] ? parseJsonSafe<AlertRecord>(res.rows[0].data) : null;
    },
    async saveAlertRecord(a) {
      await query(`UPDATE ${qSchema}.alerts SET state = $1, hold = $2, data = $3::jsonb WHERE id = $4`, [
        a.state,
        Boolean(a.hold),
        JSON.stringify(a),
        a.id,
      ]);
    },
    async insertAlertRecord(a) {
      return withTx(async (client) => {
        const seqRes = await client.query<{ s: string | number | null }>(`SELECT max(seq) AS s FROM ${qSchema}.alerts`);
        const seq = Number(seqRes.rows[0]?.s ?? 0) + 1;
        const rec: AlertRecord = { ...a, id: `ALR-${String(seq).padStart(4, "0")}` } as AlertRecord;
        await client.query(
          `INSERT INTO ${qSchema}.alerts (id, seq, dedupe_key, state, fired_ms, hold, data) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [rec.id, seq, rec.dedupeKey, rec.state, ms(rec.firedAt), Boolean(rec.hold), JSON.stringify(rec)],
        );
        return rec;
      });
    },
    async pruneAlerts(beforeMs) {
      const res = await query(`DELETE FROM ${qSchema}.alerts WHERE state = 'resolved' AND hold = FALSE AND fired_ms < $1`, [beforeMs]);
      return res.rowCount ?? 0;
    },
  };

  // ─── 8. Incidents (incidents) ─────────────────────────────────────────────

  const incidentsStore: IncidentsStore = {
    async listIncidentRecords({ unresolved = false, limit = 500 } = {}) {
      const sql = `SELECT data FROM ${qSchema}.incidents ${unresolved ? "WHERE status <> 'resolved'" : ""} ORDER BY opened_ms DESC, seq DESC LIMIT $1`;
      const res = await query<{ data: unknown }>(sql, [limit]);
      return res.rows.map((r) => parseJsonSafe<IncidentRecord>(r.data)).filter((i): i is IncidentRecord => i !== null);
    },
    async getIncidentRecord(id) {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.incidents WHERE id = $1`, [id.toUpperCase()]);
      return res.rows[0] ? parseJsonSafe<IncidentRecord>(res.rows[0].data) : null;
    },
    async saveIncidentRecord(i) {
      await query(`UPDATE ${qSchema}.incidents SET status = $1, data = $2::jsonb WHERE id = $3`, [i.status, JSON.stringify(i), i.id]);
    },
    async insertIncidentRecord(i) {
      return withTx(async (client) => {
        const seqRes = await client.query<{ s: string | number | null }>(`SELECT max(seq) AS s FROM ${qSchema}.incidents`);
        const seq = Number(seqRes.rows[0]?.s ?? 0) + 1;
        const rec = { ...i, id: `INC-${String(seq).padStart(4, "0")}` } as IncidentRecord;
        await client.query(
          `INSERT INTO ${qSchema}.incidents (id, seq, status, opened_ms, data) VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [rec.id, seq, rec.status, ms(rec.openedAt), JSON.stringify(rec)],
        );
        return rec;
      });
    },
    async appendIncidentEvent(id: string, event: IncidentEvent) {
      await withTx(async (client) => {
        const res = await client.query<{ data: unknown }>(`SELECT data FROM ${qSchema}.incidents WHERE id = $1 FOR UPDATE`, [id]);
        const i = res.rows[0] ? parseJsonSafe<IncidentRecord>(res.rows[0].data) : null;
        if (!i) return;
        i.timeline.push(event);
        await client.query(`UPDATE ${qSchema}.incidents SET status = $1, data = $2::jsonb WHERE id = $3`, [i.status, JSON.stringify(i), i.id]);
      });
    },
    async pruneIncidents(beforeMs) {
      const res = await query(`DELETE FROM ${qSchema}.incidents WHERE status = 'resolved' AND opened_ms < $1`, [beforeMs]);
      return res.rowCount ?? 0;
    },
  };

  // ─── 9. Notifications (notifications) ─────────────────────────────────────

  const notificationsStore: NotificationsStore = {
    async addNotification(n: Omit<Notification, "id" | "read">) {
      return withTx(async (client) => {
        const seqRes = await client.query<{ s: string | number | null }>(`SELECT max(seq) AS s FROM ${qSchema}.notifications`);
        const seq = Number(seqRes.rows[0]?.s ?? 0) + 1;
        const id = `ntf-${String(seq).padStart(4, "0")}`;
        const row: StoredNotificationRecord = { ...n, id, evidence: cleanEvidence(n.evidence), readBy: [] };
        await client.query(`INSERT INTO ${qSchema}.notifications (id, seq, at_ms, data) VALUES ($1, $2, $3, $4::jsonb)`, [
          id,
          seq,
          Date.parse(n.at) || nowMs(),
          JSON.stringify(row),
        ]);
        if (seq % 100 === 0) {
          await client.query(`DELETE FROM ${qSchema}.notifications WHERE seq <= $1`, [seq - NOTIFICATIONS_KEEP]);
        }
        return id;
      });
    },
    async listNotifications(limit = 500) {
      const res = await query<{ data: unknown }>(`SELECT data FROM ${qSchema}.notifications ORDER BY at_ms DESC, seq DESC LIMIT $1`, [limit]);
      return res.rows.map((r) => parseJsonSafe<StoredNotificationRecord>(r.data)).filter((n): n is StoredNotificationRecord => n !== null);
    },
    async knownNotificationIds(ids) {
      if (!ids.length) return new Set();
      const placeholders = ids.map((_, idx) => `$${idx + 1}`).join(", ");
      const res = await query<{ id: string }>(`SELECT id FROM ${qSchema}.notifications WHERE id IN (${placeholders})`, ids);
      return new Set(res.rows.map((r) => r.id));
    },
    async markNotificationsRead({ all, ids, keepLimit }, user) {
      const idList = ids ?? [];
      const idSet = new Set(idList);
      await withTx(async (client) => {
        let rows: { id: string; data: unknown }[];
        if (all || !idSet.size) {
          const res = await client.query<{ id: string; data: unknown }>(
            `SELECT id, data FROM ${qSchema}.notifications ORDER BY at_ms DESC LIMIT $1`,
            [keepLimit],
          );
          rows = res.rows;
        } else {
          const uniqueIds = [...idSet];
          const placeholders = uniqueIds.map((_, idx) => `$${idx + 1}`).join(", ");
          const res = await client.query<{ id: string; data: unknown }>(
            `SELECT id, data FROM ${qSchema}.notifications WHERE id IN (${placeholders})`,
            uniqueIds,
          );
          rows = res.rows;
        }
        for (const r of rows) {
          if (!all && !idSet.has(r.id)) continue;
          const n = parseJsonSafe<StoredNotificationRecord>(r.data);
          if (!n || n.readBy.includes(user)) continue;
          n.readBy.push(user);
          await client.query(`UPDATE ${qSchema}.notifications SET data = $1::jsonb WHERE id = $2`, [JSON.stringify(n), r.id]);
        }
      });
    },
  };

  // ─── 10. Logs & Log Sources (logs, log_sources) ───────────────────────────

  interface PgLogRow {
    seq: string | number;
    source: string;
    src_id: string;
    at_ms: string | number;
    at: Date | string;
    system: string;
    level: string;
    logger: string | null;
    message: string;
    slug: string | null;
    item_id: string | null;
    fields: unknown;
  }

  const LOG_COLUMNS = "seq, source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields";

  function toLogEntry(r: PgLogRow): LogEntry {
    const fields = parseJsonSafe<LogEntry["fields"]>(r.fields) ?? undefined;
    return {
      id: `${r.source}-${r.src_id}`,
      at: toUtcIso(r.at),
      system: r.system as SystemId,
      level: r.level as LogLevel,
      logger: r.logger ?? undefined,
      message: r.message,
      slug: r.slug,
      itemId: r.item_id,
      fields,
    };
  }

  function pgWhere(f: LogFilter, startIndex = 1): { sql: string; params: unknown[]; nextIndex: number } {
    const parts: string[] = [];
    const params: unknown[] = [];
    let idx = startIndex;
    const pushPlaceholders = (count: number) => {
      const list: string[] = [];
      for (let i = 0; i < count; i++) list.push(`$${idx++}`);
      return list.join(", ");
    };
    if (f.system?.length) {
      parts.push(`system IN (${pushPlaceholders(f.system.length)})`);
      params.push(...f.system);
    }
    const levels = levelsFor(f.level);
    if (levels) {
      parts.push(`level IN (${pushPlaceholders(levels.length)})`);
      params.push(...levels);
    }
    if (f.slug) {
      parts.push(`slug = $${idx++}`);
      params.push(f.slug);
    }
    if (f.fromMs !== undefined) {
      parts.push(`at_ms >= $${idx++}`);
      params.push(f.fromMs);
    }
    if (f.toMs !== undefined) {
      parts.push(`at_ms <= $${idx++}`);
      params.push(f.toMs);
    }
    if (!f.noise) {
      parts.push(`message NOT IN (${pushPlaceholders(NOISE_MESSAGES.length)})`);
      params.push(...NOISE_MESSAGES);
    }
    if (f.q) {
      parts.push(
        `strpos(lower(message || ' ' || coalesce(logger, '') || ' ' || coalesce(slug, '') || ' ' || coalesce(item_id, '') || ' ' || source || '-' || src_id), $${idx++}) > 0`,
      );
      params.push(f.q.toLowerCase());
    }
    return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params, nextIndex: idx };
  }

  async function insertLogsWithClient(client: PgClientLike, source: string, rows: LogInsertRow[]): Promise<number> {
    let stored = 0;
    for (const r of rows) {
      const res = await client.query(
        `INSERT INTO ${qSchema}.logs (source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
         ON CONFLICT (source, src_id) DO NOTHING`,
        [source, r.src_id, r.at_ms, r.at, r.system, r.level, r.logger, r.message, r.slug, r.item_id, r.fields],
      );
      stored += res.rowCount ?? 0;
    }
    return stored;
  }

  const logsStore: LogsStore = {
    async queryLogs(q) {
      const limit = q.limit ?? 100;
      const w = pgWhere(q);
      const totalRes = await query<{ n: string | number }>(`SELECT count(*) AS n FROM ${qSchema}.logs ${w.sql}`, w.params);
      const total = Number(totalRes.rows[0]?.n ?? 0);

      let sql = w.sql;
      const params = [...w.params];
      let idx = w.nextIndex;
      if (q.cursor) {
        const [atMs, seq] = q.cursor.split("_").map(Number);
        if (seq === undefined || Number.isNaN(atMs) || Number.isNaN(seq)) {
          throw badRequest("cursor is not valid. Use the nextCursor from the last page.");
        }
        sql += `${sql ? " AND" : "WHERE"} (at_ms < $${idx} OR (at_ms = $${idx + 1} AND seq < $${idx + 2}))`;
        params.push(atMs, atMs, seq);
        idx += 3;
      }
      const rowsRes = await query<PgLogRow>(
        `SELECT ${LOG_COLUMNS} FROM ${qSchema}.logs ${sql} ORDER BY at_ms DESC, seq DESC LIMIT $${idx}`,
        [...params, limit + 1],
      );
      const page = rowsRes.rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        entries: page.map(toLogEntry),
        nextCursor: rowsRes.rows.length > limit && last ? `${Number(last.at_ms)}_${Number(last.seq)}` : null,
        total,
      };
    },
    async noiseStats(f, now) {
      const w = pgWhere({ ...f, noise: true });
      let idx = w.nextIndex;
      const noisePlaceholders = NOISE_MESSAGES.map(() => `$${idx++}`).join(", ");
      const sql = `${w.sql}${w.sql ? " AND" : "WHERE"} message IN (${noisePlaceholders})`;
      const res = await query<{ n: string | number; first: string | number | null }>(
        `SELECT count(*) AS n, min(at_ms) AS first FROM ${qSchema}.logs ${sql}`,
        [...w.params, ...NOISE_MESSAGES],
      );
      const row = res.rows[0];
      const hidden = Number(row?.n ?? 0);
      const to = Math.min(f.toMs ?? now, now);
      const from = f.fromMs ?? (row?.first !== null && row?.first !== undefined ? Number(row.first) : to);
      const minutes = Math.max(1, (to - from) / 60_000);
      return { hidden, perMinute: hidden ? Math.round((hidden / minutes) * 10) / 10 : 0 };
    },
    async errorGroups(f, limit = 10): Promise<LogErrorGroup[]> {
      const levels = levelsFor(f.level);
      if (levels && !levels.includes("error")) return [];
      const w = pgWhere({ ...f, level: undefined });
      const sql = `${w.sql}${w.sql ? " AND" : "WHERE"} level = 'error'`;
      const res = await query<{ system: string; message: string; n: string | number; first_ms: string | number; last_ms: string | number }>(
        `SELECT system, message, count(*) AS n, min(at_ms) AS first_ms, max(at_ms) AS last_ms
         FROM ${qSchema}.logs ${sql}
         GROUP BY system, message
         ORDER BY n DESC, last_ms DESC
         LIMIT $${w.nextIndex}`,
        [...w.params, limit],
      );
      const out: LogErrorGroup[] = [];
      for (const r of res.rows) {
        const idx1 = w.nextIndex;
        const firstRes = await query<{ source: string; src_id: string }>(
          `SELECT source, src_id FROM ${qSchema}.logs ${sql} AND system = $${idx1} AND message = $${idx1 + 1} ORDER BY at_ms ASC, seq ASC LIMIT 1`,
          [...w.params, r.system, r.message],
        );
        const f1 = firstRes.rows[0];
        out.push({
          message: r.message,
          system: r.system as SystemId,
          count: Number(r.n),
          firstSeen: new Date(Number(r.first_ms)).toISOString(),
          lastSeen: new Date(Number(r.last_ms)).toISOString(),
          firstId: `${f1.source}-${f1.src_id}`,
        });
      }
      return out;
    },
    async errorCounts(fromMs, toMs) {
      const res = await query<{ system: string; n: string | number }>(
        `SELECT system, count(*) AS n FROM ${qSchema}.logs WHERE level = 'error' AND at_ms >= $1 AND at_ms < $2 GROUP BY system`,
        [fromMs, toMs],
      );
      return res.rows.map((r) => ({ system: r.system, n: Number(r.n) }));
    },
    async repeatedErrors(fromMs, toMs, min, limit) {
      const res = await query<{
        system: string;
        logger: string;
        message: string;
        tmpl: string | null;
        n: string | number;
        last_ms: string | number;
      }>(
        `SELECT system, coalesce(logger, '') AS logger, message, fields->>'tmpl' AS tmpl,
                count(*) AS n, max(at_ms) AS last_ms
         FROM ${qSchema}.logs
         WHERE level = 'error' AND at_ms >= $1 AND at_ms < $2
         GROUP BY system, coalesce(logger, ''), message, fields->>'tmpl'`,
        [fromMs, toMs],
      );

      interface Agg {
        system: string;
        key: string;
        label: string;
        tmpl: string | null;
        logger: string;
        n: number;
        lastMs: number;
      }
      const groups = new Map<string, Agg>();
      for (const r of res.rows) {
        const tmpl = typeof r.tmpl === "string" ? r.tmpl : null;
        const key = tmpl !== null ? `tmpl:${r.logger}|${tmpl}` : `msg:${r.message}`;
        const label = tmpl !== null ? tmpl : r.message;
        const mapKey = `${r.system}\0${key}`;
        const existing = groups.get(mapKey);
        const count = Number(r.n);
        const lastMs = Number(r.last_ms);
        if (!existing) {
          groups.set(mapKey, { system: r.system, key, label, tmpl, logger: r.logger, n: count, lastMs });
        } else {
          existing.n += count;
          if (lastMs > existing.lastMs) existing.lastMs = lastMs;
          if (label < existing.label) existing.label = label;
        }
      }

      const qualifying = [...groups.values()]
        .filter((g) => g.n >= min)
        .sort((a, b) => b.n - a.n);
      const capped = limit ? qualifying.slice(0, limit) : qualifying;

      const out: { system: string; key: string; message: string; n: number; firstId: string; lastAt: string }[] = [];
      for (const g of capped) {
        const firstRes =
          g.tmpl !== null
            ? await query<{ source: string; src_id: string }>(
                `SELECT source, src_id FROM ${qSchema}.logs
                 WHERE level = 'error' AND at_ms >= $1 AND at_ms < $2 AND system = $3 AND coalesce(logger, '') = $4 AND fields->>'tmpl' = $5
                 ORDER BY at_ms ASC, seq ASC LIMIT 1`,
                [fromMs, toMs, g.system, g.logger, g.tmpl],
              )
            : await query<{ source: string; src_id: string }>(
                `SELECT source, src_id FROM ${qSchema}.logs
                 WHERE level = 'error' AND at_ms >= $1 AND at_ms < $2 AND system = $3 AND message = $4 AND fields->>'tmpl' IS NULL
                 ORDER BY at_ms ASC, seq ASC LIMIT 1`,
                [fromMs, toMs, g.system, g.label],
              );
        const f1 = firstRes.rows[0];
        if (!f1) continue;
        out.push({
          system: g.system,
          key: g.key,
          message: g.label,
          n: g.n,
          firstId: `${f1.source}-${f1.src_id}`,
          lastAt: new Date(g.lastMs).toISOString(),
        });
      }
      return out;
    },
    async errorsPerBucket(fromMs, toMs, bucketMs) {
      const n = Math.max(0, Math.ceil((toMs - fromMs) / bucketMs));
      const out = Array<number>(n).fill(0);
      if (n === 0) return out;
      const res = await query<{ at_ms: string | number }>(
        `SELECT at_ms FROM ${qSchema}.logs WHERE level = 'error' AND at_ms >= $1 AND at_ms < $2`,
        [fromMs, toMs],
      );
      for (const r of res.rows) {
        const b = Math.floor((Number(r.at_ms) - fromMs) / bucketMs);
        if (b >= 0 && b < n) out[b]++;
      }
      return out;
    },
    async logsForSlug(slug, limit = 200) {
      const res = await query<PgLogRow>(
        `SELECT ${LOG_COLUMNS} FROM ${qSchema}.logs WHERE slug = $1 ORDER BY at_ms ASC, seq ASC LIMIT $2`,
        [slug, limit],
      );
      return res.rows.map(toLogEntry);
    },
    async logStats(f): Promise<LogStats> {
      const byLevel: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0 };
      const w = pgWhere(f);
      const [levelRes, totalRes, sysRes] = await Promise.all([
        query<{ level: string; n: string | number }>(`SELECT level, count(*) AS n FROM ${qSchema}.logs ${w.sql} GROUP BY level`, w.params),
        query<{ n: string | number }>(`SELECT count(*) AS n FROM ${qSchema}.logs ${w.sql}`, w.params),
        query<{ system: string; n: string | number }>(
          `SELECT system, count(*) AS n FROM ${qSchema}.logs ${w.sql} GROUP BY system ORDER BY n DESC, system ASC`,
          w.params,
        ),
      ]);
      for (const r of levelRes.rows) {
        if (r.level in byLevel) byLevel[r.level as LogLevel] = Number(r.n);
      }
      const total = Number(totalRes.rows[0]?.n ?? 0);
      const bySystem = sysRes.rows.map((r): [SystemId, number] => [r.system as SystemId, Number(r.n)]);

      const errSql = `${w.sql}${w.sql ? " AND" : "WHERE"} level = 'error'`;
      const topRes = await query<{ message: string; n: string | number }>(
        `SELECT message, count(*) AS n FROM ${qSchema}.logs ${errSql} GROUP BY message ORDER BY n DESC, min(at_ms) ASC, min(seq) ASC LIMIT 1`,
        w.params,
      );
      let topError: LogStats["topError"] = null;
      const top = topRes.rows[0];
      if (top) {
        const firstRes = await query<{ source: string; src_id: string }>(
          `SELECT source, src_id FROM ${qSchema}.logs ${errSql} AND message = $${w.nextIndex} ORDER BY at_ms ASC, seq ASC LIMIT 1`,
          [...w.params, top.message],
        );
        const f1 = firstRes.rows[0];
        if (f1) {
          topError = { message: top.message, count: Number(top.n), firstId: `${f1.source}-${f1.src_id}` };
        }
      }
      return { total, byLevel, bySystem, topError };
    },
    async recentLogs(system, limit = 50) {
      const res = await query<PgLogRow>(
        `SELECT ${LOG_COLUMNS} FROM ${qSchema}.logs WHERE system = $1 AND message NOT IN ($2, $3) ORDER BY at_ms DESC, seq DESC LIMIT $4`,
        [system, NOISE_MESSAGES[0], NOISE_MESSAGES[1], limit],
      );
      return res.rows.map(toLogEntry);
    },
    async lastErrorOf(system, beforeMs) {
      const res = await query<{ at: Date | string; message: string }>(
        `SELECT at, message FROM ${qSchema}.logs WHERE system = $1 AND level = 'error' AND at_ms <= $2 ORDER BY at_ms DESC, seq DESC LIMIT 1`,
        [system, beforeMs],
      );
      const row = res.rows[0];
      return row ? { at: toUtcIso(row.at), message: row.message } : null;
    },
    async getLog(id) {
      const m = /^(samvadia|socia|server)-(\d{1,19})$/.exec(id);
      if (m) {
        const res = await query<PgLogRow>(`SELECT ${LOG_COLUMNS} FROM ${qSchema}.logs WHERE source = $1 AND src_id = $2`, [m[1], m[2]]);
        return res.rows[0] ? toLogEntry(res.rows[0]) : null;
      }
      if (id.startsWith("ingest:")) {
        const res = await query<PgLogRow>(
          `SELECT ${LOG_COLUMNS} FROM ${qSchema}.logs WHERE source LIKE 'ingest:%' AND (source || '-' || src_id) = $1`,
          [id],
        );
        return res.rows[0] ? toLogEntry(res.rows[0]) : null;
      }
      return null;
    },
    async insertLogs(source, rows) {
      return withTx((client) => insertLogsWithClient(client, source, rows));
    },
    async pruneLogs(beforeMs) {
      const res = await query(`DELETE FROM ${qSchema}.logs WHERE at_ms < $1`, [beforeMs]);
      return res.rowCount ?? 0;
    },
    async pruneNoise(beforeMs) {
      const res = await query(`DELETE FROM ${qSchema}.logs WHERE at_ms < $1 AND level IN ('info', 'debug') AND message = ANY($2::text[])`, [beforeMs, NOISE_MESSAGES]);
      return res.rowCount ?? 0;
    },
    async ensureLogSource(source): Promise<LogSourceRecord> {
      await query(`INSERT INTO ${qSchema}.log_sources (source) VALUES ($1) ON CONFLICT (source) DO NOTHING`, [source]);
      const res = await query<{
        cursor: string;
        base: string | null;
        last_ok_ms: string | number | null;
        last_error: string | null;
        dropped: number;
        heartbeats: unknown;
      }>(`SELECT cursor, last_ok_ms, last_error, dropped, heartbeats, base FROM ${qSchema}.log_sources WHERE source = $1`, [source]);
      const r = res.rows[0];
      return {
        cursor: r.cursor,
        base: r.base,
        last_ok_ms: r.last_ok_ms !== null && r.last_ok_ms !== undefined ? Number(r.last_ok_ms) : null,
        last_error: r.last_error,
        dropped: Number(r.dropped),
        heartbeats: r.heartbeats === null || r.heartbeats === undefined ? null : typeof r.heartbeats === "string" ? r.heartbeats : JSON.stringify(r.heartbeats),
      };
    },
    async updateLogSourceError(source, error) {
      await query(`UPDATE ${qSchema}.log_sources SET last_error = $1 WHERE source = $2`, [error, source]);
    },
    async updateLogSourceBase(source, base) {
      await query(`UPDATE ${qSchema}.log_sources SET base = $1 WHERE source = $2`, [base, source]);
    },
    async updateLogSourceTry(source, triedMs) {
      await query(`UPDATE ${qSchema}.log_sources SET last_try_ms = $1 WHERE source = $2`, [triedMs, source]);
    },
    async commitLogBatch(source, rows, update) {
      return withTx(async (client) => {
        const stored = await insertLogsWithClient(client, source, rows);
        await client.query(
          `UPDATE ${qSchema}.log_sources SET cursor = $1, last_ok_ms = $2, last_error = NULL, dropped = $3, heartbeats = $4::jsonb WHERE source = $5`,
          [update.cursor, update.okMs, update.dropped, update.heartbeats, source],
        );
        return stored;
      });
    },
    async restartLogSource(source, base) {
      await withTx(async (client) => {
        await client.query(`DELETE FROM ${qSchema}.logs WHERE source = $1`, [source]);
        await client.query(`UPDATE ${qSchema}.log_sources SET cursor = '0', dropped = 0, heartbeats = NULL, base = $1 WHERE source = $2`, [base, source]);
      });
    },
    async lastLogOkMs(source) {
      const res = await query<{ last_ok_ms: string | number | null }>(`SELECT last_ok_ms FROM ${qSchema}.log_sources WHERE source = $1`, [source]);
      const v = res.rows[0]?.last_ok_ms;
      return v === null || v === undefined ? null : Number(v);
    },
  };

  // ─── 11. Ops snapshots & daily summaries (ops_snapshots, ops_daily) ────────

  interface PgSnapRow {
    id?: string | number;
    at_ms: string | number;
    until_ms?: string | number | null;
    ok: boolean;
    error: string | null;
    body: unknown;
    date?: string | null;
  }

  async function storeDailyTx(
    client: PgClientLike,
    source: OpsSource,
    summary: OpsSummary,
    at: number,
    mergeStuck = true,
  ): Promise<void> {
    if (!summary.date) return;
    const rowRes = await client.query<{ slowest: unknown }>(`SELECT slowest FROM ${qSchema}.ops_daily WHERE source = $1 AND date = $2`, [
      source,
      summary.date,
    ]);
    const prevSlowest = rowRes.rows[0] ? parseJsonSafe<Record<string, { minutes: number; stage: string }>>(rowRes.rows[0].slowest) : null;
    const slowestJson = mergeStuck
      ? JSON.stringify(mergeSlowestMap(prevSlowest, summary.stuck))
      : prevSlowest
        ? JSON.stringify(prevSlowest)
        : null;
    await client.query(
      `INSERT INTO ${qSchema}.ops_daily (source, date, at_ms, body, slowest)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
       ON CONFLICT (source, date) DO UPDATE SET
         at_ms = EXCLUDED.at_ms,
         body = EXCLUDED.body,
         slowest = EXCLUDED.slowest`,
      [source, summary.date, at, JSON.stringify(summary), slowestJson],
    );
  }

  async function recordSnapshotTx(
    client: PgClientLike,
    source: OpsSource,
    now: number,
    summary: OpsSummary | null,
    error: string | null,
  ): Promise<void> {
    const lastRes = await client.query<{ id: string | number; ok: boolean; error: string | null; body: unknown }>(
      `SELECT id, ok, error, body FROM ${qSchema}.ops_snapshots WHERE source = $1 ORDER BY at_ms DESC, id DESC LIMIT 1`,
      [source],
    );
    const last = lastRes.rows[0];
    const unchanged =
      last &&
      (summary
        ? last.ok === true && sameOpsSummary(parseJsonSafe<OpsSummary>(last.body)) === sameOpsSummary(summary)
        : last.ok === false && last.error === error);
    if (unchanged) {
      await client.query(`UPDATE ${qSchema}.ops_snapshots SET until_ms = $1 WHERE id = $2`, [now, Number(last.id)]);
      return;
    }
    await client.query(
      `INSERT INTO ${qSchema}.ops_snapshots (source, at_ms, until_ms, date, ok, error, body) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [source, now, now, summary?.date || null, Boolean(summary), error, summary ? JSON.stringify(summary) : null],
    );
  }

  const opsStore: OpsStore = {
    async loadOpsState(source) {
      const [lastRes, goodRes] = await Promise.all([
        query<PgSnapRow>(`SELECT at_ms, ok, error, body, date FROM ${qSchema}.ops_snapshots WHERE source = $1 ORDER BY at_ms DESC LIMIT 1`, [source]),
        query<PgSnapRow>(`SELECT at_ms, ok, error, body, date FROM ${qSchema}.ops_snapshots WHERE source = $1 AND ok = TRUE ORDER BY at_ms DESC LIMIT 1`, [source]),
      ]);
      const last = lastRes.rows[0];
      const good = goodRes.rows[0];
      return {
        triedAt: last ? Number(last.at_ms) : null,
        okAt: good ? Number(good.at_ms) : null,
        error: last && !last.ok ? last.error : null,
        summary: good ? parseJsonSafe<OpsSummary>(good.body) : null,
      };
    },
    async recordPullSuccess(source, now, summary) {
      await withTx(async (client) => {
        await recordSnapshotTx(client, source, now, summary, null);
        await storeDailyTx(client, source, summary, now, true);
      });
    },
    async recordPullFailure(source, now, error) {
      await withTx((client) => recordSnapshotTx(client, source, now, null, error));
    },
    async storeDailySummary(source, summary, at, mergeStuck = true) {
      await withTx((client) => storeDailyTx(client, source, summary, at, mergeStuck));
    },
    async pruneOps(snapshotCutoffMs, dailyCutoffMs) {
      await Promise.all([
        query(`DELETE FROM ${qSchema}.ops_snapshots WHERE coalesce(until_ms, at_ms) < $1`, [snapshotCutoffMs]),
        query(`DELETE FROM ${qSchema}.ops_daily WHERE at_ms < $1`, [dailyCutoffMs]),
      ]);
    },
    async snapshotAt(source, t) {
      const res = await query<PgSnapRow>(
        `SELECT at_ms, until_ms, ok, error, body, date FROM ${qSchema}.ops_snapshots WHERE source = $1 AND at_ms <= $2 ORDER BY at_ms DESC, id DESC LIMIT 1`,
        [source, t],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        atMs: Number(row.at_ms),
        untilMs: row.until_ms !== null && row.until_ms !== undefined ? Number(row.until_ms) : null,
        ok: Boolean(row.ok),
        error: row.ok ? null : row.error,
        body: parseJsonSafe<OpsSummary>(row.body),
      };
    },
    async snapshotsBetween(source, fromMs, toMs) {
      const res = await query<PgSnapRow>(
        `SELECT at_ms, ok, error, body, date FROM ${qSchema}.ops_snapshots WHERE source = $1 AND ok = TRUE AND coalesce(until_ms, at_ms) >= $2 AND at_ms <= $3 ORDER BY at_ms ASC`,
        [source, fromMs, toMs],
      );
      return res.rows
        .map((r) => ({ atMs: Number(r.at_ms), summary: parseJsonSafe<OpsSummary>(r.body) }))
        .filter((r): r is { atMs: number; summary: OpsSummary } => r.summary !== null);
    },
    async firstSnapshotSince(fromMs) {
      const res = await query<{ t: string | number | null }>(
        `SELECT min(GREATEST(at_ms, $1)) AS t FROM ${qSchema}.ops_snapshots WHERE coalesce(until_ms, at_ms) >= $2`,
        [fromMs, fromMs],
      );
      const t = res.rows[0]?.t;
      return t === null || t === undefined ? null : Number(t);
    },
    async dailySummary(source, date) {
      const res = await query<{ body: unknown }>(`SELECT body FROM ${qSchema}.ops_daily WHERE source = $1 AND date = $2`, [source, date]);
      return res.rows[0] ? parseJsonSafe<OpsSummary>(res.rows[0].body) : null;
    },
    async dailyAt(source, date) {
      const res = await query<{ at_ms: string | number }>(`SELECT at_ms FROM ${qSchema}.ops_daily WHERE source = $1 AND date = $2`, [source, date]);
      return res.rows[0] ? Number(res.rows[0].at_ms) : null;
    },
    async dailySlowest(source, date) {
      const res = await query<{ slowest: unknown }>(`SELECT slowest FROM ${qSchema}.ops_daily WHERE source = $1 AND date = $2`, [source, date]);
      return res.rows[0] ? parseJsonSafe<Record<string, { minutes: number; stage: string }>>(res.rows[0].slowest) : null;
    },
    async opsDates() {
      const res = await query<{ date: string }>(`SELECT DISTINCT date FROM ${qSchema}.ops_daily ORDER BY date DESC`);
      return res.rows.map((r) => r.date);
    },
    async samvadiaPoints(fromMs, toMs) {
      const res = await query<{ at_ms: string | number; until_ms: string | number; body: unknown }>(
        `SELECT at_ms, coalesce(until_ms, at_ms) AS until_ms, body FROM ${qSchema}.ops_snapshots WHERE source = 'samvadia' AND ok = TRUE AND coalesce(until_ms, at_ms) >= $1 AND at_ms <= $2 ORDER BY at_ms ASC`,
        [fromMs, toMs],
      );
      return res.rows.map((r) => {
        const body = parseJsonSafe<OpsSummary>(r.body);
        const pt = extractSamvadiaPoint(body);
        return {
          atMs: Number(r.at_ms),
          untilMs: Number(r.until_ms),
          storiesIn: pt.storiesIn,
          octopusOkAt: pt.octopusOkAt,
        };
      });
    },
  };

  // ─── 12. Login IPs (login_ips) ────────────────────────────────────────────

  const loginIpsStore: LoginIpsStore = {
    async checkNewIpsAndRecord(events) {
      return withTx(async (client) => {
        const isNew: boolean[] = [];
        for (const e of events) {
          if (!e.success || !e.user || !e.ip) {
            isNew.push(false);
            continue;
          }
          const anyBefore = await client.query(
            `SELECT 1 FROM ${qSchema}.login_ips WHERE app = $1 AND "user" = $2 AND first_ms < $3 LIMIT 1`,
            [e.app, e.user, e.atMs],
          );
          if (!anyBefore.rows.length) {
            isNew.push(false);
            continue;
          }
          const known = await client.query(
            `SELECT 1 FROM ${qSchema}.login_ips WHERE app = $1 AND "user" = $2 AND ip = $3 AND first_ms < $4`,
            [e.app, e.user, e.ip, e.atMs],
          );
          isNew.push(known.rows.length === 0);
        }

        for (const e of events) {
          if (!e.success || !e.user || !e.ip) continue;
          await client.query(
            `INSERT INTO ${qSchema}.login_ips (app, "user", ip, first_ms)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (app, "user", ip) DO UPDATE SET
               first_ms = CASE WHEN login_ips.first_ms < EXCLUDED.first_ms THEN login_ips.first_ms ELSE EXCLUDED.first_ms END`,
            [e.app, e.user, e.ip, e.atMs],
          );
        }
        return isNew;
      });
    },
  };

  return {
    kind: "postgres",
    async init() {
      await ensureReady();
    },
    async close() {
      if (pool && !opts?.pool) {
        const p = pool;
        pool = null;
        poolUrl = null;
        schemaPromise = null;
        await p.end();
      }
    },
    users: usersStore,
    sessions: sessionsStore,
    audit: auditStore,
    thresholds: thresholdsStore,
    ingest: ingestStore,
    alerts: alertsStore,
    incidents: incidentsStore,
    notifications: notificationsStore,
    health: healthStore,
    logs: logsStore,
    ops: opsStore,
    loginIps: loginIpsStore,
  };
}
