// Default StorageBackend implementation: Node's built-in SQLite (sentry.local.db) +
// atomic local JSON files (users.local.json, sessions.local.json, audit.local.json, thresholds.local.json).
// Behavior is 100% unchanged from the original standalone modules.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Health, LogEntry, SystemId } from "@/types/control";
import type { RoleId } from "../auth";
import { HttpError } from "../http";
import { stackHealth, type ProbeResult, type SystemHealth } from "../probes/probes";
import { nowMs } from "../time";
import { isRecord } from "../validate";
import type {
  AuditLoadResult,
  AuditSnapshot,
  AuditStore,
  DatabaseConnection,
  DbStore,
  IngestOpsState,
  IngestSnapshot,
  IngestStore,
  IngestWriteResult,
  SessionsStore,
  StorageBackend,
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

const sqliteDbStore: DbStore = {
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

const ROLES: RoleId[] = ["owner", "admin", "operator", "viewer"];
const USERNAME_RE = /^[a-z0-9._-]{2,40}$/;

function isUser(u: unknown): u is StoredUserRecord {
  if (!u || typeof u !== "object") return false;
  const x = u as Record<string, unknown>;
  return (
    typeof x.username === "string" &&
    USERNAME_RE.test(x.username) &&
    typeof x.name === "string" &&
    !!x.name &&
    typeof x.role === "string" &&
    (ROLES as string[]).includes(x.role) &&
    typeof x.passwordHash === "string" &&
    x.passwordHash.startsWith("scrypt$")
  );
}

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
  const users = list.filter(isUser);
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

const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const nowSec = () => Math.floor(Date.now() / 1000);

function isStoredSession(s: unknown): s is StoredSessionRecord {
  if (!s || typeof s !== "object") return false;
  const x = s as Record<string, unknown>;
  return (
    typeof x.sid === "string" &&
    SID_RE.test(x.sid) &&
    typeof x.user === "string" &&
    typeof x.iat === "number" &&
    typeof x.exp === "number" &&
    typeof x.startedAt === "string" &&
    typeof x.ip === "string" &&
    typeof x.userAgent === "string"
  );
}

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

const jsonAuditStore: AuditStore = {
  filePath: () => path.join(process.cwd(), "audit.local.json"),
  loadAudit(): AuditLoadResult {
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
  },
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
  loadRaw(): ThresholdsReadResult {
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

// ─── 6. Ingest heartbeats (SQLite ingest_heartbeats + logs + health_spans) ─

const HEALTH_SPAN_GAP_MS = 120_000;

function recordHealthTx(d: DatabaseConnection, target: string, health: Health, reason: string, at: number, serverNow = nowMs()): void {
  const safeAt = Math.min(at, serverNow);
  // Ignore any future-dated spans so a bad timestamp can never lock real health samples out.
  const last = d
    .prepare("SELECT id, health, reason, to_ms FROM health_spans WHERE target = ? AND to_ms <= ? ORDER BY to_ms DESC, id DESC LIMIT 1")
    .get(target, serverNow) as { id: number; health: string; reason: string | null; to_ms: number } | undefined;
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

function ingestLogSource(collectorId: string): string {
  const clean = collectorId.trim().replace(/[^\w.-]/g, "_").slice(0, 64) || "office";
  return `ingest:${clean}`;
}

const sqliteIngestStore: IngestStore = {
  saveHeartbeat(snapshot: IngestSnapshot): IngestWriteResult {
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
      d.prepare("DELETE FROM ingest_heartbeats WHERE id NOT IN (SELECT id FROM ingest_heartbeats ORDER BY received_at_ms DESC, id DESC LIMIT 100)").run();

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
  latestHeartbeat(): IngestSnapshot | null {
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

export function createSqliteJsonStorage(): StorageBackend {
  return {
    kind: "sqlite",
    db: sqliteDbStore,
    users: jsonUsersStore,
    sessions: jsonSessionsStore,
    audit: jsonAuditStore,
    thresholds: jsonThresholdsStore,
    ingest: sqliteIngestStore,
  };
}
