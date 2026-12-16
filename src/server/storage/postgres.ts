// Postgres StorageBackend skeleton. Selected only when env STORAGE=postgres (not enabled by default).
// This module defines the target PostgreSQL schema and implements the StorageBackend contract with
// explicit not-implemented errors until a Postgres driver (e.g. pg) and DATABASE_URL are wired in.
import { HttpError } from "../http";
import type {
  AuditLoadResult,
  DatabaseConnection,
  StorageBackend,
  StoredSessionRecord,
  StoredUserRecord,
  ThresholdsReadResult,
} from "./types";

export const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS logs (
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
CREATE INDEX IF NOT EXISTS logs_at ON logs (at_ms DESC, seq DESC);
CREATE INDEX IF NOT EXISTS logs_system_at ON logs (system, at_ms DESC);

CREATE TABLE IF NOT EXISTS log_sources (
  source      TEXT PRIMARY KEY,
  cursor      TEXT NOT NULL DEFAULT '0',
  last_try_ms BIGINT,
  last_ok_ms  BIGINT,
  last_error  TEXT,
  dropped     INTEGER NOT NULL DEFAULT 0,
  heartbeats  JSONB,
  base        TEXT
);

CREATE TABLE IF NOT EXISTS ops_snapshots (
  id       BIGSERIAL PRIMARY KEY,
  source   TEXT    NOT NULL,
  at_ms    BIGINT  NOT NULL,
  until_ms BIGINT,
  date     TEXT,
  ok       BOOLEAN NOT NULL,
  error    TEXT,
  body     JSONB
);

CREATE TABLE IF NOT EXISTS ops_daily (
  source  TEXT   NOT NULL,
  date    TEXT   NOT NULL,
  at_ms   BIGINT NOT NULL,
  body    JSONB  NOT NULL,
  slowest JSONB,
  PRIMARY KEY (source, date)
);

CREATE TABLE IF NOT EXISTS health_spans (
  id      BIGSERIAL PRIMARY KEY,
  target  TEXT   NOT NULL,
  health  TEXT   NOT NULL,
  reason  TEXT,
  from_ms BIGINT NOT NULL,
  to_ms   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
  id         TEXT    PRIMARY KEY,
  seq        INTEGER NOT NULL UNIQUE,
  dedupe_key TEXT    NOT NULL,
  state      TEXT    NOT NULL,
  hold       BOOLEAN NOT NULL DEFAULT FALSE,
  fired_ms   BIGINT  NOT NULL,
  data       JSONB   NOT NULL
);

CREATE TABLE IF NOT EXISTS incidents (
  id        TEXT    PRIMARY KEY,
  seq       INTEGER NOT NULL UNIQUE,
  status    TEXT    NOT NULL,
  opened_ms BIGINT  NOT NULL,
  data      JSONB   NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id    TEXT    PRIMARY KEY,
  seq   INTEGER NOT NULL UNIQUE,
  at_ms BIGINT  NOT NULL,
  data  JSONB   NOT NULL
);

CREATE TABLE IF NOT EXISTS login_ips (
  app      TEXT   NOT NULL,
  "user"   TEXT   NOT NULL,
  ip       TEXT   NOT NULL,
  first_ms BIGINT NOT NULL,
  PRIMARY KEY (app, "user", ip)
);

CREATE TABLE IF NOT EXISTS sentry_users (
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

CREATE TABLE IF NOT EXISTS sentry_sessions (
  sid        TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES sentry_users (username) ON DELETE CASCADE,
  iat        BIGINT NOT NULL,
  exp        BIGINT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ip         TEXT NOT NULL,
  user_agent TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sentry_audit_actions (
  id       BIGSERIAL PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL,
  username TEXT NOT NULL,
  kind     TEXT NOT NULL,
  text     TEXT NOT NULL,
  evidence JSONB
);

CREATE TABLE IF NOT EXISTS sentry_audit_logins (
  id         TEXT PRIMARY KEY,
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

CREATE TABLE IF NOT EXISTS sentry_thresholds (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_heartbeats (
  id             BIGSERIAL PRIMARY KEY,
  collector_id   TEXT      NOT NULL,
  at_ms          BIGINT    NOT NULL,
  received_at_ms BIGINT    NOT NULL,
  probes         JSONB     NOT NULL,
  systems        JSONB     NOT NULL,
  logs           JSONB     NOT NULL,
  ops            JSONB
);
CREATE INDEX IF NOT EXISTS ingest_heartbeats_at ON ingest_heartbeats (received_at_ms DESC, id DESC);
`;

function notReady(op: string): never {
  const hasUrl = Boolean(process.env.DATABASE_URL?.trim() || process.env.SENTRY_POSTGRES_URL?.trim());
  const hint = hasUrl
    ? "DATABASE_URL is set, but the Postgres driver/queries are not implemented yet in this skeleton."
    : "Set DATABASE_URL and implement the Postgres driver adapter to enable STORAGE=postgres.";
  throw new HttpError(501, "postgres_storage_not_implemented", `Postgres storage skeleton (${op}): ${hint}`);
}

const pgConnection: DatabaseConnection = {
  exec() {
    return notReady("db.exec");
  },
  prepare() {
    return {
      run: () => notReady("db.prepare.run"),
      get: () => notReady("db.prepare.get"),
      all: () => notReady("db.prepare.all"),
    };
  },
  close() {
    // No persistent pool opened in skeleton
  },
};

export function createPostgresStorage(): StorageBackend {
  return {
    kind: "postgres",
    db: {
      filePath: () => "postgres://configured-via-DATABASE_URL",
      open: () => notReady("db.open"),
      transaction: () => notReady("db.transaction"),
      close: () => pgConnection.close(),
    },
    users: {
      filePath: () => "postgres:sentry_users",
      async loadUsers(): Promise<StoredUserRecord[] | null> {
        return notReady("users.loadUsers");
      },
      async updateUsers(): Promise<never> {
        return notReady("users.updateUsers");
      },
    },
    sessions: {
      filePath: () => "postgres:sentry_sessions",
      async listSessions(): Promise<StoredSessionRecord[]> {
        return notReady("sessions.listSessions");
      },
      async addSession(): Promise<void> {
        return notReady("sessions.addSession");
      },
      async endSession(): Promise<void> {
        return notReady("sessions.endSession");
      },
      async endSessionsOf(): Promise<number> {
        return notReady("sessions.endSessionsOf");
      },
      async touchSession(): Promise<void> {
        return notReady("sessions.touchSession");
      },
    },
    audit: {
      filePath: () => "postgres:sentry_audit",
      loadAudit(): AuditLoadResult {
        return notReady("audit.loadAudit");
      },
      async saveAudit(): Promise<void> {
        return notReady("audit.saveAudit");
      },
      saveAuditSync(): void {
        return notReady("audit.saveAuditSync");
      },
    },
    thresholds: {
      filePath: () => "postgres:sentry_thresholds",
      loadRaw(): ThresholdsReadResult {
        return notReady("thresholds.loadRaw");
      },
      async saveRaw(): Promise<void> {
        return notReady("thresholds.saveRaw");
      },
    },
    ingest: {
      saveHeartbeat() {
        return notReady("ingest.saveHeartbeat");
      },
      latestHeartbeat() {
        return notReady("ingest.latestHeartbeat");
      },
    },
  };
}
