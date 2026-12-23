// Default StorageBackend implementation: Node's built-in SQLite (sentry.local.db) +
// atomic local JSON files (users.local.json, sessions.local.json, audit.local.json, thresholds.local.json).
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Health, IncidentEvent, LogEntry, LogErrorGroup, LogLevel, Notification, SystemId } from "@/types/control";
import type { AlertRecord } from "../alerts";
import { cleanEvidence } from "../evidence";
import { badRequest, HttpError } from "../http";
import type { IncidentRecord } from "../incidents";
import type { LogFilter, LogStats } from "../logs";
import type { OpsSource, OpsSummary } from "../ops/types";
import type { Span } from "../probes/health";
import { stackHealth, type ProbeResult, type SystemHealth } from "../probes/probes";
import { ms, nowMs } from "../time";
import { isRecord } from "../validate";
import {
  HEALTH_SPAN_GAP_MS,
  INGEST_HEARTBEATS_KEEP,
  isStoredSession,
  isStoredUser,
  levelsFor,
  mergeSlowestMap,
  NOISE_MESSAGES,
  NOTIFICATIONS_KEEP,
  parseJsonSafe,
  sameOpsSummary,
  ingestLogSource,
} from "./shared";
import type {
  AlertsStore,
  AuditLoadResult,
  AuditSnapshot,
  AuditStore,
  DatabaseConnection,
  DbStore,
  HealthStore,
  IncidentsStore,
  IngestOpsState,
  IngestSnapshot,
  IngestStore,
  IngestWriteResult,
  LoginIpsStore,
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

// ─── 1. SQLite database (sentry.local.db) ───────────────────────────────────

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 3000;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS logs (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  source   TEXT    NOT NULL,
  src_id   TEXT    NOT NULL,
  at_ms    INTEGER NOT NULL,
  at       TEXT    NOT NULL,
  system   TEXT    NOT NULL,
  level    TEXT    NOT NULL,
  logger   TEXT,
  message  TEXT    NOT NULL,
  slug     TEXT,
  item_id  TEXT,
  fields   TEXT,
  UNIQUE (source, src_id)
);
CREATE INDEX IF NOT EXISTS logs_at ON logs (at_ms DESC, seq DESC);
CREATE INDEX IF NOT EXISTS logs_system_at ON logs (system, at_ms DESC);
CREATE TABLE IF NOT EXISTS log_sources (
  source      TEXT PRIMARY KEY,
  cursor      TEXT NOT NULL DEFAULT '0',
  last_try_ms INTEGER,
  last_ok_ms  INTEGER,
  last_error  TEXT,
  dropped     INTEGER NOT NULL DEFAULT 0,
  heartbeats  TEXT,
  base        TEXT
);
CREATE TABLE IF NOT EXISTS ops_snapshots (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  source  TEXT    NOT NULL,
  at_ms   INTEGER NOT NULL,
  date    TEXT,
  ok      INTEGER NOT NULL,
  error   TEXT,
  body    TEXT
);
CREATE INDEX IF NOT EXISTS ops_snapshots_src_at ON ops_snapshots (source, at_ms);
CREATE TABLE IF NOT EXISTS ops_daily (
  source  TEXT    NOT NULL,
  date    TEXT    NOT NULL,
  at_ms   INTEGER NOT NULL,
  body    TEXT    NOT NULL,
  slowest TEXT,
  PRIMARY KEY (source, date)
);
CREATE TABLE IF NOT EXISTS health_spans (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  target  TEXT    NOT NULL,
  health  TEXT    NOT NULL,
  reason  TEXT,
  from_ms INTEGER NOT NULL,
  to_ms   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS health_spans_target ON health_spans (target, to_ms);
CREATE INDEX IF NOT EXISTS health_spans_to ON health_spans (to_ms);
CREATE TABLE IF NOT EXISTS alerts (
  id         TEXT    PRIMARY KEY,
  seq        INTEGER NOT NULL UNIQUE,
  dedupe_key TEXT    NOT NULL,
  state      TEXT    NOT NULL,
  fired_ms   INTEGER NOT NULL,
  data       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS alerts_key_state ON alerts (dedupe_key, state);
CREATE INDEX IF NOT EXISTS alerts_fired ON alerts (fired_ms DESC);
CREATE TABLE IF NOT EXISTS incidents (
  id         TEXT    PRIMARY KEY,
  seq        INTEGER NOT NULL UNIQUE,
  status     TEXT    NOT NULL,
  opened_ms  INTEGER NOT NULL,
  data       TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id      TEXT    PRIMARY KEY,
  seq     INTEGER NOT NULL UNIQUE,
  at_ms   INTEGER NOT NULL,
  data    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_at ON notifications (at_ms DESC);
CREATE TABLE IF NOT EXISTS login_ips (
  app      TEXT    NOT NULL,
  user     TEXT    NOT NULL,
  ip       TEXT    NOT NULL,
  first_ms INTEGER NOT NULL,
  PRIMARY KEY (app, user, ip)
);
CREATE TABLE IF NOT EXISTS ingest_heartbeats (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  collector_id   TEXT    NOT NULL,
  at_ms          INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  probes         TEXT    NOT NULL,
  systems        TEXT    NOT NULL,
  logs           TEXT    NOT NULL,
  ops            TEXT
);
CREATE INDEX IF NOT EXISTS ingest_heartbeats_at ON ingest_heartbeats (received_at_ms DESC, id DESC);
`;

function upgrade(conn: DatabaseConnection): void {
  const colsOf = (t: string) => (conn.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  if (!colsOf("log_sources").includes("base")) conn.exec("ALTER TABLE log_sources ADD COLUMN base TEXT");
  if (!colsOf("ops_snapshots").includes("until_ms")) {
    conn.exec("ALTER TABLE ops_snapshots ADD COLUMN until_ms INTEGER");
    conn.exec("UPDATE ops_snapshots SET until_ms = at_ms WHERE until_ms IS NULL");
  }
  if (!colsOf("alerts").includes("hold")) {
    conn.exec("ALTER TABLE alerts ADD COLUMN hold INTEGER NOT NULL DEFAULT 0");
    conn.exec("UPDATE alerts SET hold = 1 WHERE json_extract(data, '$.hold') = 1");
  }
  conn.exec(`
    CREATE INDEX IF NOT EXISTS alerts_state ON alerts (state, hold);
    CREATE INDEX IF NOT EXISTS incidents_status ON incidents (status, opened_ms DESC);
    CREATE INDEX IF NOT EXISTS logs_slug_at ON logs (slug, at_ms) WHERE slug IS NOT NULL;
  `);
}

const gDb = globalThis as typeof globalThis & { __sentryDb?: { file: string; db: DatabaseConnection } };

export const sqliteDbStore: DbStore = {
  filePath: () => path.join(process.cwd(), "sentry.local.db"),
  open(): DatabaseConnection {
    const file = sqliteDbStore.filePath();
    if (gDb.__sentryDb?.file === file) return gDb.__sentryDb.db;
    gDb.__sentryDb?.db.close();
    const sqlite = process.getBuiltinModule?.("node:sqlite") as { DatabaseSync: new (file: string) => DatabaseConnection } | undefined;
    if (!sqlite) throw new Error("node:sqlite is not available: run the console on Node 22.13 or newer.");
    const conn = new sqlite.DatabaseSync(file);
    conn.exec(SCHEMA);
    conn.exec("BEGIN IMMEDIATE");
    try {
      upgrade(conn);
      conn.exec("COMMIT");
    } catch (e) {
      conn.exec("ROLLBACK");
      throw e;
    }
    gDb.__sentryDb = { file, db: conn };
    return conn;
  },
  transaction<T>(fn: (d: DatabaseConnection) => T): T {
    const d = sqliteDbStore.open();
    d.exec("BEGIN IMMEDIATE");
    try {
      const out = fn(d);
      d.exec("COMMIT");
      return out;
    } catch (e) {
      d.exec("ROLLBACK");
      throw e;
    }
  },
  close(): void {
    gDb.__sentryDb?.db.close();
    gDb.__sentryDb = undefined;
  },
};

// ─── 2. Users (users.local.json) ────────────────────────────────────────────

async function readUsersFile(file: string): Promise<{ users: StoredUserRecord[]; problem: string | null }> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { users: [], problem: null };
    return { users: [], problem: `users.local.json could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})` };
  }
  let list: unknown;
  try {
    list = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return { users: [], problem: "users.local.json is not valid JSON" };
  }
  if (!Array.isArray(list)) return { users: [], problem: "users.local.json is not a JSON list" };
  const users = list.filter(isStoredUser);
  const bad = list.length - users.length;
  return { users, problem: bad ? `users.local.json has ${bad} ${bad === 1 ? "entry" : "entries"} that ${bad === 1 ? "is" : "are"} not a valid account` : null };
}

const gUsers = globalThis as typeof globalThis & { __sentryUsersWrite?: Promise<unknown> };

const jsonUsersStore: UsersStore = {
  filePath: () => path.join(process.cwd(), "users.local.json"),
  async loadUsers(): Promise<StoredUserRecord[] | null> {
    const { users, problem } = await readUsersFile(jsonUsersStore.filePath());
    if (problem) {
      console.error(`[auth] ${problem}`);
      if (!users.length) return null;
    }
    return users;
  },
  updateUsers<T>(change: (users: StoredUserRecord[]) => T | Promise<T>): Promise<T> {
    const run = (gUsers.__sentryUsersWrite ?? Promise.resolve()).then(async () => {
      const file = jsonUsersStore.filePath();
      const { users, problem } = await readUsersFile(file);
      if (problem) {
        console.error(`[auth] not saving users: ${problem}`);
        throw new HttpError(500, "users_file_unreadable", `Not saved: ${problem}. Fix the file (or restore it) and try again; nothing was changed.`);
      }
      const result = await change(users);
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify([...users].sort((a, b) => a.username.localeCompare(b.username)), null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, file);
      return result;
    });
    gUsers.__sentryUsersWrite = run.catch(() => undefined);
    return run;
  },
};

// ─── 3. Sessions (sessions.local.json) ──────────────────────────────────────

const nowSec = () => Math.floor(Date.now() / 1000);

async function readSessionsFile(file: string): Promise<{ ok: boolean; sessions: StoredSessionRecord[] }> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, sessions: [] };
    console.error("[auth] sessions.local.json could not be read");
    return { ok: false, sessions: [] };
  }
  try {
    const list = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
    if (Array.isArray(list) && list.every(isStoredSession)) return { ok: true, sessions: list };
  } catch {
    // reported below
  }
  console.error("[auth] sessions.local.json is not a valid session list; every session is refused until it is fixed or deleted");
  return { ok: false, sessions: [] };
}

const gSessions = globalThis as typeof globalThis & { __sentrySessionsWrite?: Promise<unknown> };

function updateSessionsFile<T>(change: (sessions: StoredSessionRecord[]) => T): Promise<T> {
  const run = (gSessions.__sentrySessionsWrite ?? Promise.resolve()).then(async () => {
    const file = jsonSessionsStore.filePath();
    const { ok, sessions } = await readSessionsFile(file);
    if (!ok) {
      throw new HttpError(500, "sessions_file_unreadable", "Sign-in records (sessions.local.json) could not be read. Delete that file to sign everyone out, then try again.");
    }
    const now = nowSec();
    const live = sessions.filter((s) => s.exp > now);
    const result = change(live);
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(live, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, file);
    return result;
  });
  gSessions.__sentrySessionsWrite = run.catch(() => undefined);
  return run;
}

const jsonSessionsStore: SessionsStore = {
  filePath: () => path.join(process.cwd(), "sessions.local.json"),
  async listSessions(username?: string): Promise<StoredSessionRecord[]> {
    const now = nowSec();
    return (await readSessionsFile(jsonSessionsStore.filePath())).sessions.filter((s) => s.exp > now && (!username || s.user === username));
  },
  addSession(s: StoredSessionRecord): Promise<void> {
    return updateSessionsFile((list) => {
      list.push(s);
    });
  },
  endSession(sid: string): Promise<void> {
    return updateSessionsFile((list) => {
      const i = list.findIndex((s) => s.sid === sid);
      if (i >= 0) list.splice(i, 1);
    });
  },
  endSessionsOf(username: string, keepSid?: string): Promise<number> {
    return updateSessionsFile((list) => {
      let ended = 0;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].user === username && list[i].sid !== keepSid) {
          list.splice(i, 1);
          ended++;
        }
      }
      return ended;
    });
  },
  touchSession(sid: string, iat: number): Promise<void> {
    return updateSessionsFile((list) => {
      const s = list.find((x) => x.sid === sid);
      if (s) s.iat = iat;
    });
  },
};

// ─── 4. Audit trail (audit.local.json) ──────────────────────────────────────

function loadAuditSyncInternal(): AuditLoadResult {
  let raw: string;
  try {
    raw = readFileSync(jsonAuditStore.filePath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[audit] audit.local.json could not be read (${(e as NodeJS.ErrnoException).code}); starting empty and not saving over it.`);
      return { snapshot: null, broken: true };
    }
    return { snapshot: null, broken: false };
  }
  try {
    const v = JSON.parse(raw) as Partial<AuditSnapshot>;
    if (!Array.isArray(v.actionLog) || !Array.isArray(v.loginLog)) throw new Error("not an audit file");
    return { snapshot: { version: 1, actionLog: v.actionLog, loginLog: v.loginLog }, broken: false };
  } catch {
    console.error("[audit] audit.local.json is not valid; starting empty and not saving over it. Move the file away to start a new one.");
    return { snapshot: null, broken: true };
  }
}

const jsonAuditStore: AuditStore = {
  filePath: () => path.join(process.cwd(), "audit.local.json"),
  async loadAudit(): Promise<AuditLoadResult> {
    return loadAuditSyncInternal();
  },
  loadAuditSync: loadAuditSyncInternal,
  async saveAudit(snapshot: AuditSnapshot): Promise<void> {
    const file = jsonAuditStore.filePath();
    await writeFile(`${file}.tmp`, JSON.stringify(snapshot), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  },
  saveAuditSync(snapshot: AuditSnapshot): void {
    const file = jsonAuditStore.filePath();
    writeFileSync(`${file}.tmp`, JSON.stringify(snapshot), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  },
};

// ─── 5. Thresholds (thresholds.local.json) ──────────────────────────────────

let thresholdWriting: Promise<void> = Promise.resolve();

const jsonThresholdsStore: ThresholdsStore = {
  filePath: () => path.join(process.cwd(), "thresholds.local.json"),
  async loadRaw(): Promise<ThresholdsReadResult> {
    const file = jsonThresholdsStore.filePath();
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return { raw: isRecord(parsed) ? parsed : null, readable: true, key: file };
    } catch (e) {
      const readable = (e as NodeJS.ErrnoException).code === "ENOENT";
      return { raw: null, readable, key: file };
    }
  },
  saveRaw(file: string, body: string): Promise<void> {
    const run = thresholdWriting.then(async () => {
      const tmp = `${file}.tmp`;
      await writeFile(tmp, body);
      await rename(tmp, file);
    });
    thresholdWriting = run.catch(() => undefined);
    return run;
  },
};

// ─── 6. Health spans ────────────────────────────────────────────────────────

interface HealthRow {
  id: number;
  target: string;
  health: string;
  reason: string | null;
  from_ms: number;
  to_ms: number;
}

const toSpan = (r: HealthRow): Span => ({
  id: r.id,
  target: r.target,
  health: r.health as Health,
  reason: r.reason,
  fromMs: r.from_ms,
  toMs: r.to_ms,
});

function recordHealthTx(
  d: DatabaseConnection,
  target: string,
  health: Health,
  reason: string,
  at: number,
  serverNow?: number,
): void {
  const safeAt = serverNow !== undefined ? Math.min(at, serverNow) : at;
  const ceiling = serverNow !== undefined ? serverNow : Math.max(at, nowMs());
  const last = d
    .prepare("SELECT id, health, reason, to_ms FROM health_spans WHERE target = ? AND to_ms <= ? ORDER BY to_ms DESC, id DESC LIMIT 1")
    .get(target, ceiling) as { id: number; health: string; reason: string | null; to_ms: number } | undefined;
  if (last && safeAt < last.to_ms) return;
  const touching = !!last && safeAt - last.to_ms <= HEALTH_SPAN_GAP_MS;
  if (last && touching && last.health === health) {
    d.prepare("UPDATE health_spans SET to_ms = ?, reason = ? WHERE id = ?").run(safeAt, health === "ok" ? last.reason : reason, last.id);
    return;
  }
  d.prepare("INSERT INTO health_spans (target, health, reason, from_ms, to_ms) VALUES (?, ?, ?, ?, ?)").run(
    target,
    health,
    reason,
    touching ? last!.to_ms : safeAt,
    safeAt,
  );
}

const sqliteHealthStore: HealthStore = {
  async recordHealth(target, health, reason, at, serverNow) {
    recordHealthTx(sqliteDbStore.open(), target, health, reason, at, serverNow);
  },
  async spansBetween(target, fromMs, toMs) {
    return (
      sqliteDbStore
        .open()
        .prepare("SELECT id, target, health, reason, from_ms, to_ms FROM health_spans WHERE target = ? AND to_ms >= ? AND from_ms <= ? ORDER BY from_ms, id")
        .all(target, fromMs, toMs) as unknown as HealthRow[]
    ).map(toSpan);
  },
  async healthAt(target, t) {
    const row = sqliteDbStore
      .open()
      .prepare("SELECT id, target, health, reason, from_ms, to_ms FROM health_spans WHERE target = ? AND from_ms <= ? ORDER BY from_ms DESC, id DESC LIMIT 1")
      .get(target, t) as HealthRow | undefined;
    if (!row || t - row.to_ms > HEALTH_SPAN_GAP_MS) return null;
    return { health: row.health as Health, reason: row.reason };
  },
  async firstSampleSince(fromMs) {
    const row = sqliteDbStore.open().prepare("SELECT min(from_ms) AS t FROM health_spans WHERE to_ms >= ?").get(fromMs) as { t: number | null };
    return row.t === null ? null : Math.max(row.t, fromMs);
  },
  async stackSpanBounds() {
    const rows = sqliteDbStore.open().prepare("SELECT from_ms, to_ms FROM health_spans WHERE target = 'stack'").all() as { from_ms: number; to_ms: number }[];
    return rows.map((r) => ({ fromMs: r.from_ms, toMs: r.to_ms }));
  },
  async pruneHealth(beforeMs) {
    sqliteDbStore.open().prepare("DELETE FROM health_spans WHERE to_ms < ?").run(beforeMs);
  },
};

// ─── 7. Ingest heartbeats ───────────────────────────────────────────────────

const sqliteIngestStore: IngestStore = {
  async saveHeartbeat(snapshot: IngestSnapshot): Promise<IngestWriteResult> {
    return sqliteDbStore.transaction((d) => {
      d.prepare(
        "INSERT INTO ingest_heartbeats (collector_id, at_ms, received_at_ms, probes, systems, logs, ops) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        snapshot.collectorId,
        snapshot.atMs,
        snapshot.receivedAtMs,
        JSON.stringify(snapshot.probes),
        JSON.stringify(snapshot.systems),
        JSON.stringify(snapshot.logs),
        snapshot.ops ? JSON.stringify(snapshot.ops) : null,
      );
      d.prepare(
        `DELETE FROM ingest_heartbeats WHERE id NOT IN (SELECT id FROM ingest_heartbeats ORDER BY received_at_ms DESC, id DESC LIMIT ${INGEST_HEARTBEATS_KEEP})`,
      ).run();

      const insertLog = d.prepare(
        "INSERT OR IGNORE INTO logs (source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        const res = insertLog.run(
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
        );
        logsInserted += Number(res.changes);
      }

      for (const [id, h] of Object.entries(snapshot.systems)) {
        recordHealthTx(d, id, h.health, h.reason, healthAtMs, serverNow);
      }
      const stack = stackHealth(snapshot.systems);
      recordHealthTx(d, "stack", stack.health, stack.reason, healthAtMs, serverNow);

      return { atMs: snapshot.atMs, receivedAtMs: snapshot.receivedAtMs, logsInserted };
    });
  },
  async latestHeartbeat(): Promise<IngestSnapshot | null> {
    const row = sqliteDbStore
      .open()
      .prepare("SELECT collector_id, at_ms, received_at_ms, probes, systems, logs, ops FROM ingest_heartbeats ORDER BY received_at_ms DESC, id DESC LIMIT 1")
      .get() as
      | {
          collector_id: string;
          at_ms: number;
          received_at_ms: number;
          probes: string;
          systems: string;
          logs: string;
          ops: string | null;
        }
      | undefined;
    if (!row) return null;
    try {
      const probes = JSON.parse(row.probes) as ProbeResult[];
      const systems = JSON.parse(row.systems) as Record<SystemId, SystemHealth>;
      const logs = JSON.parse(row.logs) as LogEntry[];
      const ops = row.ops ? (JSON.parse(row.ops) as Partial<Record<"samvadia" | "socia", IngestOpsState>>) : undefined;
      return {
        collectorId: row.collector_id,
        atMs: row.at_ms,
        receivedAtMs: row.received_at_ms,
        probes: Array.isArray(probes) ? probes : [],
        systems,
        logs: Array.isArray(logs) ? logs : [],
        ...(ops ? { ops } : {}),
      };
    } catch {
      return null;
    }
  },
};

// ─── 8. Alerts ──────────────────────────────────────────────────────────────

function queryAlertRows(sql: string, ...params: unknown[]): AlertRecord[] {
  return (sqliteDbStore.open().prepare(sql).all(...params) as { data: string }[])
    .map((r) => parseJsonSafe<AlertRecord>(r.data))
    .filter((a): a is AlertRecord => a !== null);
}

const sqliteAlertsStore: AlertsStore = {
  async listAlertRecords(limit = 1000) {
    return queryAlertRows("SELECT data FROM alerts ORDER BY fired_ms DESC, seq DESC LIMIT ?", limit);
  },
  async activeAlertRecords() {
    return queryAlertRows("SELECT data FROM alerts WHERE state != 'resolved' ORDER BY fired_ms DESC");
  },
  async heldAlertRecords() {
    return queryAlertRows("SELECT data FROM alerts WHERE state = 'resolved' AND hold = 1");
  },
  async alertsFiredUpTo(t, limit = 1000) {
    return queryAlertRows("SELECT data FROM alerts WHERE fired_ms <= ? ORDER BY fired_ms DESC LIMIT ?", t, limit);
  },
  async getAlertRecord(id) {
    const row = sqliteDbStore.open().prepare("SELECT data FROM alerts WHERE id = ?").get(id.toUpperCase()) as { data: string } | undefined;
    return row ? parseJsonSafe<AlertRecord>(row.data) : null;
  },
  async saveAlertRecord(a) {
    sqliteDbStore.open().prepare("UPDATE alerts SET state = ?, hold = ?, data = ? WHERE id = ?").run(a.state, a.hold ? 1 : 0, JSON.stringify(a), a.id);
  },
  async insertAlertRecord(a) {
    return sqliteDbStore.transaction((d) => {
      const seq = ((d.prepare("SELECT max(seq) AS s FROM alerts").get() as { s: number | null }).s ?? 0) + 1;
      const rec: AlertRecord = { ...a, id: `ALR-${String(seq).padStart(4, "0")}` } as AlertRecord;
      d.prepare("INSERT INTO alerts (id, seq, dedupe_key, state, fired_ms, hold, data) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        rec.id,
        seq,
        rec.dedupeKey,
        rec.state,
        ms(rec.firedAt),
        rec.hold ? 1 : 0,
        JSON.stringify(rec),
      );
      return rec;
    });
  },
  async pruneAlerts(beforeMs) {
    return Number(sqliteDbStore.open().prepare("DELETE FROM alerts WHERE state = 'resolved' AND hold = 0 AND fired_ms < ?").run(beforeMs).changes);
  },
};

// ─── 9. Incidents ───────────────────────────────────────────────────────────

const sqliteIncidentsStore: IncidentsStore = {
  async listIncidentRecords({ unresolved = false, limit = 500 } = {}) {
    const sql = `SELECT data FROM incidents ${unresolved ? "WHERE status != 'resolved'" : ""} ORDER BY opened_ms DESC, seq DESC LIMIT ?`;
    return (sqliteDbStore.open().prepare(sql).all(limit) as { data: string }[])
      .map((r) => parseJsonSafe<IncidentRecord>(r.data))
      .filter((i): i is IncidentRecord => i !== null);
  },
  async getIncidentRecord(id) {
    const row = sqliteDbStore.open().prepare("SELECT data FROM incidents WHERE id = ?").get(id.toUpperCase()) as { data: string } | undefined;
    return row ? parseJsonSafe<IncidentRecord>(row.data) : null;
  },
  async saveIncidentRecord(i) {
    sqliteDbStore.open().prepare("UPDATE incidents SET status = ?, data = ? WHERE id = ?").run(i.status, JSON.stringify(i), i.id);
  },
  async insertIncidentRecord(i) {
    return sqliteDbStore.transaction((d) => {
      const seq = ((d.prepare("SELECT max(seq) AS s FROM incidents").get() as { s: number | null }).s ?? 0) + 1;
      const rec = { ...i, id: `INC-${String(seq).padStart(4, "0")}` } as IncidentRecord;
      d.prepare("INSERT INTO incidents (id, seq, status, opened_ms, data) VALUES (?, ?, ?, ?, ?)").run(
        rec.id,
        seq,
        rec.status,
        ms(rec.openedAt),
        JSON.stringify(rec),
      );
      return rec;
    });
  },
  async appendIncidentEvent(id: string, event: IncidentEvent) {
    const row = sqliteDbStore.open().prepare("SELECT data FROM incidents WHERE id = ?").get(id) as { data: string } | undefined;
    const i = row ? parseJsonSafe<IncidentRecord>(row.data) : null;
    if (!i) return;
    i.timeline.push(event);
    sqliteDbStore.open().prepare("UPDATE incidents SET status = ?, data = ? WHERE id = ?").run(i.status, JSON.stringify(i), i.id);
  },
  async pruneIncidents(beforeMs) {
    return Number(sqliteDbStore.open().prepare("DELETE FROM incidents WHERE status = 'resolved' AND opened_ms < ?").run(beforeMs).changes);
  },
};

// ─── 10. Notifications ──────────────────────────────────────────────────────

const sqliteNotificationsStore: NotificationsStore = {
  async addNotification(n: Omit<Notification, "id" | "read">) {
    return sqliteDbStore.transaction((d) => {
      const seq = ((d.prepare("SELECT max(seq) AS s FROM notifications").get() as { s: number | null }).s ?? 0) + 1;
      const id = `ntf-${String(seq).padStart(4, "0")}`;
      const row: StoredNotificationRecord = { ...n, id, evidence: cleanEvidence(n.evidence), readBy: [] };
      d.prepare("INSERT INTO notifications (id, seq, at_ms, data) VALUES (?, ?, ?, ?)").run(id, seq, Date.parse(n.at) || nowMs(), JSON.stringify(row));
      if (seq % 100 === 0) d.prepare("DELETE FROM notifications WHERE seq <= ?").run(seq - NOTIFICATIONS_KEEP);
      return id;
    });
  },
  async listNotifications(limit = 500) {
    const rows = sqliteDbStore.open().prepare("SELECT data FROM notifications ORDER BY at_ms DESC, seq DESC LIMIT ?").all(limit) as { data: string }[];
    return rows.map((r) => parseJsonSafe<StoredNotificationRecord>(r.data)).filter((n): n is StoredNotificationRecord => n !== null);
  },
  async knownNotificationIds(ids) {
    if (!ids.length) return new Set();
    const rows = sqliteDbStore
      .open()
      .prepare(`SELECT id FROM notifications WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .all(...ids) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  },
  async markNotificationsRead({ all, ids, keepLimit }, user) {
    const idSet = new Set(ids ?? []);
    sqliteDbStore.transaction((d) => {
      const rows = (
        all || !idSet.size
          ? d.prepare("SELECT id, data FROM notifications ORDER BY at_ms DESC LIMIT ?").all(keepLimit)
          : d.prepare(`SELECT id, data FROM notifications WHERE id IN (${[...idSet].map(() => "?").join(", ")})`).all(...idSet)
      ) as { id: string; data: string }[];
      const update = d.prepare("UPDATE notifications SET data = ? WHERE id = ?");
      for (const r of rows) {
        if (!all && !idSet.has(r.id)) continue;
        const n = parseJsonSafe<StoredNotificationRecord>(r.data);
        if (!n || n.readBy.includes(user)) continue;
        n.readBy.push(user);
        update.run(JSON.stringify(n), r.id);
      }
    });
  },
};

// ─── 11. Logs & Log Sources ─────────────────────────────────────────────────

interface SqliteLogRow {
  seq: number;
  source: string;
  src_id: string;
  at_ms: number;
  at: string;
  system: string;
  level: string;
  logger: string | null;
  message: string;
  slug: string | null;
  item_id: string | null;
  fields: string | null;
}

const LOG_COLUMNS = "seq, source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields";

function toLogEntry(r: SqliteLogRow): LogEntry {
  const fields = parseJsonSafe<LogEntry["fields"]>(r.fields) ?? undefined;
  return {
    id: `${r.source}-${r.src_id}`,
    at: r.at,
    system: r.system as SystemId,
    level: r.level as LogLevel,
    logger: r.logger ?? undefined,
    message: r.message,
    slug: r.slug,
    itemId: r.item_id,
    fields,
  };
}

function logWhere(f: LogFilter): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (f.system?.length) {
    parts.push(`system IN (${f.system.map(() => "?").join(", ")})`);
    params.push(...f.system);
  }
  const levels = levelsFor(f.level);
  if (levels) {
    parts.push(`level IN (${levels.map(() => "?").join(", ")})`);
    params.push(...levels);
  }
  if (f.slug) {
    parts.push("slug = ?");
    params.push(f.slug);
  }
  if (f.fromMs !== undefined) {
    parts.push("at_ms >= ?");
    params.push(f.fromMs);
  }
  if (f.toMs !== undefined) {
    parts.push("at_ms <= ?");
    params.push(f.toMs);
  }
  if (!f.noise) {
    parts.push(`message NOT IN (${NOISE_MESSAGES.map(() => "?").join(", ")})`);
    params.push(...NOISE_MESSAGES);
  }
  if (f.q) {
    parts.push("instr(lower(message || ' ' || coalesce(logger, '') || ' ' || coalesce(slug, '') || ' ' || coalesce(item_id, '') || ' ' || source || '-' || src_id), ?) > 0");
    params.push(f.q.toLowerCase());
  }
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
}

const sqliteLogsStore: LogsStore = {
  async queryLogs(query) {
    const limit = query.limit ?? 100;
    const w = logWhere(query);
    const d = sqliteDbStore.open();
    const total = (d.prepare(`SELECT count(*) AS n FROM logs ${w.sql}`).get(...w.params) as { n: number }).n;
    let sql = w.sql;
    const params = [...w.params];
    if (query.cursor) {
      const [atMs, seq] = query.cursor.split("_").map(Number);
      if (seq === undefined) throw badRequest("cursor is not valid. Use the nextCursor from the last page.");
      sql += `${sql ? " AND" : "WHERE"} (at_ms < ? OR (at_ms = ? AND seq < ?))`;
      params.push(atMs, atMs, seq);
    }
    const rows = d.prepare(`SELECT ${LOG_COLUMNS} FROM logs ${sql} ORDER BY at_ms DESC, seq DESC LIMIT ?`).all(...params, limit + 1) as SqliteLogRow[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      entries: page.map(toLogEntry),
      nextCursor: rows.length > limit && last ? `${last.at_ms}_${last.seq}` : null,
      total,
    };
  },
  async noiseStats(f, now) {
    const w = logWhere({ ...f, noise: true });
    const sql = `${w.sql}${w.sql ? " AND" : "WHERE"} message IN (${NOISE_MESSAGES.map(() => "?").join(", ")})`;
    const row = sqliteDbStore.open().prepare(`SELECT count(*) AS n, min(at_ms) AS first FROM logs ${sql}`).get(...w.params, ...NOISE_MESSAGES) as { n: number; first: number | null };
    const hidden = Number(row.n);
    const to = Math.min(f.toMs ?? now, now);
    const from = f.fromMs ?? row.first ?? to;
    const minutes = Math.max(1, (to - from) / 60_000);
    return { hidden, perMinute: hidden ? Math.round((hidden / minutes) * 10) / 10 : 0 };
  },
  async errorGroups(f, limit = 10): Promise<LogErrorGroup[]> {
    const levels = levelsFor(f.level);
    if (levels && !levels.includes("error")) return [];
    const w = logWhere({ ...f, level: undefined });
    const sql = `${w.sql}${w.sql ? " AND" : "WHERE"} level = 'error'`;
    const d = sqliteDbStore.open();
    const rows = d
      .prepare(`SELECT system, message, count(*) AS n, min(at_ms) AS first_ms, max(at_ms) AS last_ms FROM logs ${sql} GROUP BY system, message ORDER BY n DESC, last_ms DESC LIMIT ?`)
      .all(...w.params, limit) as { system: string; message: string; n: number; first_ms: number; last_ms: number }[];
    const first = d.prepare(`SELECT source, src_id FROM logs ${sql} AND system = ? AND message = ? ORDER BY at_ms ASC, seq ASC LIMIT 1`);
    return rows.map((r) => {
      const f1 = first.get(...w.params, r.system, r.message) as { source: string; src_id: string };
      return {
        message: r.message,
        system: r.system as SystemId,
        count: Number(r.n),
        firstSeen: new Date(r.first_ms).toISOString(),
        lastSeen: new Date(r.last_ms).toISOString(),
        firstId: `${f1.source}-${f1.src_id}`,
      };
    });
  },
  async errorCounts(fromMs, toMs) {
    return (
      sqliteDbStore
        .open()
        .prepare("SELECT system, count(*) AS n FROM logs WHERE level = 'error' AND at_ms >= ? AND at_ms < ? GROUP BY system")
        .all(fromMs, toMs) as { system: string; n: number }[]
    ).map((r) => ({ system: r.system, n: Number(r.n) }));
  },
  async repeatedErrors(fromMs, toMs, min, limit) {
    const rows = sqliteDbStore
      .open()
      .prepare(
        `WITH e AS (
           SELECT system, message, at_ms, seq, source, src_id,
                  CASE WHEN json_valid(fields) AND json_type(fields, '$.tmpl') = 'text'
                       THEN 'tmpl:' || coalesce(logger, '') || '|' || json_extract(fields, '$.tmpl')
                       ELSE 'msg:' || message END AS gkey,
                  CASE WHEN json_valid(fields) AND json_type(fields, '$.tmpl') = 'text' THEN json_extract(fields, '$.tmpl') ELSE message END AS label
             FROM logs WHERE level = 'error' AND at_ms >= ? AND at_ms < ?)
         SELECT system, gkey, min(label) AS label, count(*) AS n, max(at_ms) AS last_ms,
                (SELECT source || '-' || src_id FROM e AS f WHERE f.system = e.system AND f.gkey = e.gkey ORDER BY at_ms, seq LIMIT 1) AS first_id
           FROM e GROUP BY system, gkey HAVING count(*) >= ? ORDER BY n DESC${limit ? " LIMIT ?" : ""}`,
      )
      .all(fromMs, toMs, min, ...(limit ? [limit] : [])) as { system: string; gkey: string; label: string; n: number; last_ms: number; first_id: string }[];
    return rows.map((r) => ({ system: r.system, key: r.gkey, message: r.label, n: Number(r.n), firstId: r.first_id, lastAt: new Date(r.last_ms).toISOString() }));
  },
  async errorsPerBucket(fromMs, toMs, bucketMs) {
    const n = Math.max(0, Math.ceil((toMs - fromMs) / bucketMs));
    const out = Array<number>(n).fill(0);
    const rows = sqliteDbStore
      .open()
      .prepare("SELECT (at_ms - ?) / ? AS b, count(*) AS n FROM logs WHERE level = 'error' AND at_ms >= ? AND at_ms < ? GROUP BY b")
      .all(fromMs, bucketMs, fromMs, toMs) as { b: number; n: number }[];
    for (const r of rows) {
      const b = Math.floor(Number(r.b));
      if (b >= 0 && b < n) out[b] += Number(r.n);
    }
    return out;
  },
  async logsForSlug(slug, limit = 200) {
    const rows = sqliteDbStore.open().prepare(`SELECT ${LOG_COLUMNS} FROM logs WHERE slug = ? ORDER BY at_ms ASC, seq ASC LIMIT ?`).all(slug, limit) as unknown as SqliteLogRow[];
    return rows.map(toLogEntry);
  },
  async logStats(f): Promise<LogStats> {
    const byLevel: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0 };
    const w = logWhere(f);
    const d = sqliteDbStore.open();
    for (const r of d.prepare(`SELECT level, count(*) AS n FROM logs ${w.sql} GROUP BY level`).all(...w.params) as { level: string; n: number }[]) {
      if (r.level in byLevel) byLevel[r.level as LogLevel] = Number(r.n);
    }
    const total = (d.prepare(`SELECT count(*) AS n FROM logs ${w.sql}`).get(...w.params) as { n: number }).n;
    const bySystem = (d.prepare(`SELECT system, count(*) AS n FROM logs ${w.sql} GROUP BY system ORDER BY n DESC, system`).all(...w.params) as { system: string; n: number }[]).map(
      (r): [SystemId, number] => [r.system as SystemId, Number(r.n)],
    );
    const errSql = `${w.sql}${w.sql ? " AND" : "WHERE"} level = 'error'`;
    const top = d
      .prepare(`SELECT message, count(*) AS n FROM logs ${errSql} GROUP BY message ORDER BY n DESC, min(at_ms) ASC, min(seq) ASC LIMIT 1`)
      .get(...w.params) as { message: string; n: number } | undefined;
    let topError: LogStats["topError"] = null;
    if (top) {
      const first = d
        .prepare(`SELECT source, src_id FROM logs ${errSql} AND message = ? ORDER BY at_ms ASC, seq ASC LIMIT 1`)
        .get(...w.params, top.message) as { source: string; src_id: string };
      topError = { message: top.message, count: Number(top.n), firstId: `${first.source}-${first.src_id}` };
    }
    return { total: Number(total), byLevel, bySystem, topError };
  },
  async recentLogs(system, limit = 50) {
    const noise = NOISE_MESSAGES.map(() => "?").join(", ");
    const rows = sqliteDbStore
      .open()
      .prepare(`SELECT ${LOG_COLUMNS} FROM logs WHERE system = ? AND message NOT IN (${noise}) ORDER BY at_ms DESC, seq DESC LIMIT ?`)
      .all(system, ...NOISE_MESSAGES, limit) as unknown as SqliteLogRow[];
    return rows.map(toLogEntry);
  },
  async lastErrorOf(system, beforeMs) {
    const row = sqliteDbStore
      .open()
      .prepare("SELECT at, message FROM logs WHERE system = ? AND level = 'error' AND at_ms <= ? ORDER BY at_ms DESC, seq DESC LIMIT 1")
      .get(system, beforeMs) as { at: string; message: string } | undefined;
    return row ? { at: row.at, message: row.message } : null;
  },
  async getLog(id) {
    let row: SqliteLogRow | undefined;
    const m = /^(samvadia|socia|server)-(\d{1,19})$/.exec(id);
    if (m) {
      row = sqliteDbStore.open().prepare(`SELECT ${LOG_COLUMNS} FROM logs WHERE source = ? AND src_id = ?`).get(m[1], m[2]) as SqliteLogRow | undefined;
    } else if (id.startsWith("ingest:")) {
      row = sqliteDbStore.open().prepare(`SELECT ${LOG_COLUMNS} FROM logs WHERE source LIKE 'ingest:%' AND (source || '-' || src_id) = ?`).get(id) as SqliteLogRow | undefined;
    }
    return row ? toLogEntry(row) : null;
  },
  async insertLogs(source, rows) {
    return sqliteDbStore.transaction((d) => {
      const insert = d.prepare(
        "INSERT OR IGNORE INTO logs (source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let stored = 0;
      for (const r of rows) {
        stored += Number(insert.run(source, r.src_id, r.at_ms, r.at, r.system, r.level, r.logger, r.message, r.slug, r.item_id, r.fields).changes);
      }
      return stored;
    });
  },
  async pruneLogs(beforeMs) {
    return Number(sqliteDbStore.open().prepare("DELETE FROM logs WHERE at_ms < ?").run(beforeMs).changes);
  },
  async pruneNoise(beforeMs) {
    const sql = `DELETE FROM logs WHERE at_ms < ? AND level IN ('info', 'debug') AND message IN (${NOISE_MESSAGES.map(() => "?").join(", ")})`;
    return Number(sqliteDbStore.open().prepare(sql).run(beforeMs, ...NOISE_MESSAGES).changes);
  },
  async ensureLogSource(source) {
    const d = sqliteDbStore.open();
    d.prepare("INSERT OR IGNORE INTO log_sources (source) VALUES (?)").run(source);
    return d.prepare("SELECT cursor, last_ok_ms, last_error, dropped, heartbeats, base FROM log_sources WHERE source = ?").get(source) as LogSourceRecord;
  },
  async updateLogSourceError(source, error) {
    sqliteDbStore.open().prepare("UPDATE log_sources SET last_error = ? WHERE source = ?").run(error, source);
  },
  async updateLogSourceBase(source, base) {
    sqliteDbStore.open().prepare("UPDATE log_sources SET base = ? WHERE source = ?").run(base, source);
  },
  async updateLogSourceTry(source, triedMs) {
    sqliteDbStore.open().prepare("UPDATE log_sources SET last_try_ms = ? WHERE source = ?").run(triedMs, source);
  },
  async commitLogBatch(source, rows, update) {
    return sqliteDbStore.transaction((d) => {
      const insert = d.prepare(
        "INSERT OR IGNORE INTO logs (source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let stored = 0;
      for (const r of rows) {
        stored += Number(insert.run(source, r.src_id, r.at_ms, r.at, r.system, r.level, r.logger, r.message, r.slug, r.item_id, r.fields).changes);
      }
      d.prepare("UPDATE log_sources SET cursor = ?, last_ok_ms = ?, last_error = NULL, dropped = ?, heartbeats = ? WHERE source = ?").run(
        update.cursor,
        update.okMs,
        update.dropped,
        update.heartbeats,
        source,
      );
      return stored;
    });
  },
  async restartLogSource(source, base) {
    sqliteDbStore.transaction((d) => {
      d.prepare("DELETE FROM logs WHERE source = ?").run(source);
      d.prepare("UPDATE log_sources SET cursor = '0', dropped = 0, heartbeats = NULL, base = ? WHERE source = ?").run(base, source);
    });
  },
  async lastLogOkMs(source) {
    const row = sqliteDbStore.open().prepare("SELECT last_ok_ms FROM log_sources WHERE source = ?").get(source) as { last_ok_ms: number | null } | undefined;
    return row?.last_ok_ms ?? null;
  },
};

// ─── 12. Ops snapshots & daily summaries ────────────────────────────────────

interface SqliteSnapRow {
  at_ms: number;
  until_ms?: number | null;
  ok: number;
  error: string | null;
  body: string | null;
  date: string | null;
}

function storeDailyTx(d: DatabaseConnection, source: OpsSource, summary: OpsSummary, at: number, mergeStuck = true): void {
  if (!summary.date) return;
  const row = d.prepare("SELECT slowest FROM ops_daily WHERE source = ? AND date = ?").get(source, summary.date) as { slowest: string | null } | undefined;
  const prevSlowest = parseJsonSafe<Record<string, { minutes: number; stage: string }>>(row?.slowest ?? null);
  const slowestJson = mergeStuck ? JSON.stringify(mergeSlowestMap(prevSlowest, summary.stuck)) : (row?.slowest ?? null);
  d.prepare(
    "INSERT INTO ops_daily (source, date, at_ms, body, slowest) VALUES (?, ?, ?, ?, ?) ON CONFLICT (source, date) DO UPDATE SET at_ms = excluded.at_ms, body = excluded.body, slowest = excluded.slowest",
  ).run(source, summary.date, at, JSON.stringify(summary), slowestJson);
}

function recordSnapshotTx(d: DatabaseConnection, source: OpsSource, now: number, summary: OpsSummary | null, error: string | null): void {
  const last = d.prepare("SELECT id, ok, error, body FROM ops_snapshots WHERE source = ? ORDER BY at_ms DESC, id DESC LIMIT 1").get(source) as
    | { id: number; ok: number; error: string | null; body: string | null }
    | undefined;
  const unchanged = last && (summary ? last.ok === 1 && sameOpsSummary(parseJsonSafe<OpsSummary>(last.body)) === sameOpsSummary(summary) : last.ok === 0 && last.error === error);
  if (unchanged) {
    d.prepare("UPDATE ops_snapshots SET until_ms = ? WHERE id = ?").run(now, last!.id);
    return;
  }
  d.prepare("INSERT INTO ops_snapshots (source, at_ms, until_ms, date, ok, error, body) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    source,
    now,
    now,
    summary?.date || null,
    summary ? 1 : 0,
    error,
    summary ? JSON.stringify(summary) : null,
  );
}

const sqliteOpsStore: OpsStore = {
  async loadOpsState(source) {
    const d = sqliteDbStore.open();
    const last = d.prepare("SELECT at_ms, ok, error, body, date FROM ops_snapshots WHERE source = ? ORDER BY at_ms DESC LIMIT 1").get(source) as SqliteSnapRow | undefined;
    const good = d.prepare("SELECT at_ms, ok, error, body, date FROM ops_snapshots WHERE source = ? AND ok = 1 ORDER BY at_ms DESC LIMIT 1").get(source) as SqliteSnapRow | undefined;
    return {
      triedAt: last?.at_ms ?? null,
      okAt: good?.at_ms ?? null,
      error: last && !last.ok ? last.error : null,
      summary: parseJsonSafe<OpsSummary>(good?.body ?? null),
    };
  },
  async recordPullSuccess(source, now, summary) {
    sqliteDbStore.transaction((d) => {
      recordSnapshotTx(d, source, now, summary, null);
      storeDailyTx(d, source, summary, now, true);
    });
  },
  async recordPullFailure(source, now, error) {
    recordSnapshotTx(sqliteDbStore.open(), source, now, null, error);
  },
  async storeDailySummary(source, summary, at, mergeStuck = true) {
    storeDailyTx(sqliteDbStore.open(), source, summary, at, mergeStuck);
  },
  async pruneOps(snapshotCutoffMs, dailyCutoffMs) {
    const d = sqliteDbStore.open();
    d.prepare("DELETE FROM ops_snapshots WHERE coalesce(until_ms, at_ms) < ?").run(snapshotCutoffMs);
    d.prepare("DELETE FROM ops_daily WHERE at_ms < ?").run(dailyCutoffMs);
  },
  async snapshotAt(source, t) {
    const row = sqliteDbStore
      .open()
      .prepare("SELECT at_ms, until_ms, ok, error, body, date FROM ops_snapshots WHERE source = ? AND at_ms <= ? ORDER BY at_ms DESC, id DESC LIMIT 1")
      .get(source, t) as SqliteSnapRow | undefined;
    if (!row) return null;
    return { atMs: row.at_ms, untilMs: row.until_ms ?? null, ok: Boolean(row.ok), error: row.ok ? null : row.error, body: parseJsonSafe<OpsSummary>(row.body) };
  },
  async snapshotsBetween(source, fromMs, toMs) {
    const rows = sqliteDbStore
      .open()
      .prepare("SELECT at_ms, ok, error, body, date FROM ops_snapshots WHERE source = ? AND ok = 1 AND coalesce(until_ms, at_ms) >= ? AND at_ms <= ? ORDER BY at_ms")
      .all(source, fromMs, toMs) as unknown as SqliteSnapRow[];
    return rows
      .map((r) => ({ atMs: r.at_ms, summary: parseJsonSafe<OpsSummary>(r.body) }))
      .filter((r): r is { atMs: number; summary: OpsSummary } => r.summary !== null);
  },
  async firstSnapshotSince(fromMs) {
    const row = sqliteDbStore
      .open()
      .prepare("SELECT min(max(at_ms, ?)) AS t FROM ops_snapshots WHERE coalesce(until_ms, at_ms) >= ?")
      .get(fromMs, fromMs) as { t: number | null };
    return row.t ?? null;
  },
  async dailySummary(source, date) {
    const row = sqliteDbStore.open().prepare("SELECT body FROM ops_daily WHERE source = ? AND date = ?").get(source, date) as { body: string } | undefined;
    return parseJsonSafe<OpsSummary>(row?.body ?? null);
  },
  async dailyAt(source, date) {
    const row = sqliteDbStore.open().prepare("SELECT at_ms FROM ops_daily WHERE source = ? AND date = ?").get(source, date) as { at_ms: number } | undefined;
    return row?.at_ms ?? null;
  },
  async dailySlowest(source, date) {
    const row = sqliteDbStore.open().prepare("SELECT slowest FROM ops_daily WHERE source = ? AND date = ?").get(source, date) as { slowest: string | null } | undefined;
    return parseJsonSafe<Record<string, { minutes: number; stage: string }>>(row?.slowest ?? null);
  },
  async opsDates() {
    return (sqliteDbStore.open().prepare("SELECT DISTINCT date FROM ops_daily ORDER BY date DESC").all() as { date: string }[]).map((r) => r.date);
  },
  async samvadiaPoints(fromMs, toMs) {
    const rows = sqliteDbStore
      .open()
      .prepare(
        `SELECT at_ms, coalesce(until_ms, at_ms) AS until_ms,
                json_extract(body, '$.flow.storiesIn') AS n,
                (SELECT json_extract(value, '$.lastOkAt') FROM json_each(body, '$.checks') WHERE json_extract(value, '$.id') = 'octopus') AS oct
           FROM ops_snapshots WHERE source = 'samvadia' AND ok = 1 AND coalesce(until_ms, at_ms) >= ? AND at_ms <= ? ORDER BY at_ms`,
      )
      .all(fromMs, toMs) as { at_ms: number; until_ms: number; n: number | null; oct: string | null }[];
    return rows.map((r) => ({ atMs: r.at_ms, untilMs: r.until_ms, storiesIn: typeof r.n === "number" ? r.n : null, octopusOkAt: r.oct }));
  },
};

// ─── 13. Login IPs ──────────────────────────────────────────────────────────

const sqliteLoginIpsStore: LoginIpsStore = {
  async checkNewIpsAndRecord(events) {
    const d = sqliteDbStore.open();
    const known = d.prepare("SELECT 1 FROM login_ips WHERE app = ? AND user = ? AND ip = ? AND first_ms < ?");
    const anyBefore = d.prepare("SELECT 1 FROM login_ips WHERE app = ? AND user = ? AND first_ms < ? LIMIT 1");
    const isNew = events.map((e) => Boolean(e.success && e.user && e.ip && anyBefore.get(e.app, e.user, e.atMs) && !known.get(e.app, e.user, e.ip, e.atMs)));
    sqliteDbStore.transaction((tx) => {
      const insert = tx.prepare("INSERT INTO login_ips (app, user, ip, first_ms) VALUES (?, ?, ?, ?) ON CONFLICT (app, user, ip) DO UPDATE SET first_ms = min(first_ms, excluded.first_ms)");
      for (const e of events) {
        if (e.success && e.user && e.ip) insert.run(e.app, e.user, e.ip, e.atMs);
      }
    });
    return isNew;
  },
};

export function createSqliteJsonStorage(): StorageBackend {
  return {
    kind: "sqlite",
    async init() {
      sqliteDbStore.open();
    },
    async close() {
      sqliteDbStore.close();
    },
    sqlite: sqliteDbStore,
    users: jsonUsersStore,
    sessions: jsonSessionsStore,
    audit: jsonAuditStore,
    thresholds: jsonThresholdsStore,
    ingest: sqliteIngestStore,
    alerts: sqliteAlertsStore,
    incidents: sqliteIncidentsStore,
    notifications: sqliteNotificationsStore,
    health: sqliteHealthStore,
    logs: sqliteLogsStore,
    ops: sqliteOpsStore,
    loginIps: sqliteLoginIpsStore,
  };
}
