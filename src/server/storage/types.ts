// Unified storage interface in front of Sentry's SQLite database + atomic local JSON files
// (sqliteJson.ts, default) and PostgreSQL (postgres.ts, selected via env STORAGE=postgres).
import type {
  Health,
  IncidentEvent,
  LogEntry,
  LogErrorGroup,
  LogLevel,
  Notification,
  Preferences,
  SystemId,
} from "@/types/control";
import type { AlertRecord } from "../alerts";
import type { RoleId } from "../auth";
import type { IncidentRecord } from "../incidents";
import type { LogFilter, LogStats } from "../logs";
import type { OpsSource, OpsSummary } from "../ops/types";
import type { Span } from "../probes/health";
import type { ProbeResult, SystemHealth } from "../probes/probes";
import type { Action, ConsoleLogin } from "../store";

export interface DatabaseStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface DatabaseConnection {
  exec(sql: string): void;
  prepare(sql: string): DatabaseStatement;
  close(): void;
}

export interface StoredUserRecord {
  username: string;
  name: string;
  role: RoleId;
  passwordHash: string;
  disabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
  sessionsValidAfter?: number;
  prefs?: Preferences;
}

export interface StoredSessionRecord {
  sid: string;
  user: string;
  iat: number;
  exp: number;
  startedAt: string;
  ip: string;
  userAgent: string;
}

export interface AuditSnapshot {
  version: 1;
  actionLog: Action[];
  loginLog: ConsoleLogin[];
}

export interface AuditLoadResult {
  snapshot: AuditSnapshot | null;
  broken: boolean;
}

export interface ThresholdsReadResult {
  raw: Record<string, unknown> | null;
  readable: boolean;
  key: string;
}

export interface DbStore {
  filePath(): string;
  open(): DatabaseConnection;
  transaction<T>(fn: (d: DatabaseConnection) => T): T;
  close(): void;
}

export interface UsersStore {
  filePath(): string;
  loadUsers(): Promise<StoredUserRecord[] | null>;
  updateUsers<T>(change: (users: StoredUserRecord[]) => T | Promise<T>): Promise<T>;
}

export interface SessionsStore {
  filePath(): string;
  listSessions(username?: string): Promise<StoredSessionRecord[]>;
  addSession(s: StoredSessionRecord): Promise<void>;
  endSession(sid: string): Promise<void>;
  endSessionsOf(username: string, keepSid?: string): Promise<number>;
  touchSession(sid: string, iat: number): Promise<void>;
}

export interface AuditStore {
  filePath(): string;
  loadAudit(): Promise<AuditLoadResult>;
  saveAudit(snapshot: AuditSnapshot): Promise<void>;
  loadAuditSync?(): AuditLoadResult;
  saveAuditSync?(snapshot: AuditSnapshot): void;
}

export interface ThresholdsStore {
  filePath(): string;
  loadRaw(): Promise<ThresholdsReadResult>;
  saveRaw(key: string, body: string): Promise<void>;
}

export interface IngestOpsState {
  configured: boolean;
  summary: OpsSummary | null;
  problem: string | null;
}

export interface IngestSnapshot {
  collectorId: string;
  atMs: number;
  receivedAtMs: number;
  probes: ProbeResult[];
  systems: Record<SystemId, SystemHealth>;
  logs: LogEntry[];
  ops?: Partial<Record<OpsSource, IngestOpsState>>;
}

export interface IngestWriteResult {
  atMs: number;
  receivedAtMs: number;
  logsInserted: number;
}

export interface IngestStore {
  saveHeartbeat(snapshot: IngestSnapshot): Promise<IngestWriteResult>;
  latestHeartbeat(): Promise<IngestSnapshot | null>;
}

export interface AlertsStore {
  listAlertRecords(limit?: number): Promise<AlertRecord[]>;
  activeAlertRecords(): Promise<AlertRecord[]>;
  heldAlertRecords(): Promise<AlertRecord[]>;
  alertsFiredUpTo(t: number, limit?: number): Promise<AlertRecord[]>;
  getAlertRecord(id: string): Promise<AlertRecord | null>;
  saveAlertRecord(a: AlertRecord): Promise<void>;
  insertAlertRecord(a: Omit<AlertRecord, "id">): Promise<AlertRecord>;
  pruneAlerts(beforeMs: number): Promise<number>;
}

export interface IncidentsStore {
  listIncidentRecords(opts?: { unresolved?: boolean; limit?: number }): Promise<IncidentRecord[]>;
  getIncidentRecord(id: string): Promise<IncidentRecord | null>;
  saveIncidentRecord(i: IncidentRecord): Promise<void>;
  insertIncidentRecord(i: Omit<IncidentRecord, "id">): Promise<IncidentRecord>;
  appendIncidentEvent(id: string, event: IncidentEvent): Promise<void>;
  pruneIncidents(beforeMs: number): Promise<number>;
}

export type StoredNotificationRecord = Omit<Notification, "read"> & { readBy: string[] };

export interface NotificationsStore {
  addNotification(n: Omit<Notification, "id" | "read">): Promise<string>;
  listNotifications(limit?: number): Promise<StoredNotificationRecord[]>;
  knownNotificationIds(ids: string[]): Promise<Set<string>>;
  markNotificationsRead(opts: { all?: boolean; ids?: string[]; keepLimit: number }, user: string): Promise<void>;
}

export interface HealthStore {
  recordHealth(target: string, health: Health, reason: string, at: number, serverNow?: number): Promise<void>;
  spansBetween(target: string, fromMs: number, toMs: number): Promise<Span[]>;
  healthAt(target: string, t: number): Promise<{ health: Health; reason: string | null } | null>;
  firstSampleSince(fromMs: number): Promise<number | null>;
  stackSpanBounds(): Promise<{ fromMs: number; toMs: number }[]>;
  pruneHealth(beforeMs: number): Promise<void>;
}

export interface LogInsertRow {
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

export interface LogSourceRecord {
  cursor: string;
  base: string | null;
  last_ok_ms: number | null;
  last_error: string | null;
  dropped: number;
  heartbeats: string | null;
}

export interface LogsStore {
  queryLogs(query: {
    system?: SystemId[];
    level?: LogLevel[];
    q?: string;
    fromMs?: number;
    toMs?: number;
    slug?: string;
    noise?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<{ entries: LogEntry[]; nextCursor: string | null; total: number }>;
  noiseStats(filter: LogFilter, now: number): Promise<{ hidden: number; perMinute: number }>;
  errorGroups(filter: LogFilter, limit?: number): Promise<LogErrorGroup[]>;
  errorCounts(fromMs: number, toMs: number): Promise<{ system: string; n: number }[]>;
  repeatedErrors(
    fromMs: number,
    toMs: number,
    min: number,
    limit?: number,
  ): Promise<{ system: string; key: string; message: string; n: number; firstId: string; lastAt: string }[]>;
  errorsPerBucket(fromMs: number, toMs: number, bucketMs: number): Promise<number[]>;
  logsForSlug(slug: string, limit?: number): Promise<LogEntry[]>;
  logStats(filter: LogFilter): Promise<LogStats>;
  recentLogs(system: SystemId, limit?: number): Promise<LogEntry[]>;
  lastErrorOf(system: SystemId, beforeMs: number): Promise<{ at: string; message: string } | null>;
  getLog(id: string): Promise<LogEntry | null>;
  insertLogs(source: string, rows: LogInsertRow[]): Promise<number>;
  pruneLogs(beforeMs: number): Promise<number>;
  /** Drops the plain HTTP request lines (NOISE_MESSAGES at info or debug) older than beforeMs. */
  pruneNoise(beforeMs: number): Promise<number>;
  ensureLogSource(source: string): Promise<LogSourceRecord>;
  updateLogSourceError(source: string, error: string): Promise<void>;
  updateLogSourceBase(source: string, base: string): Promise<void>;
  updateLogSourceTry(source: string, triedMs: number): Promise<void>;
  commitLogBatch(
    source: string,
    rows: LogInsertRow[],
    update: { cursor: string; okMs: number; dropped: number; heartbeats: string },
  ): Promise<number>;
  restartLogSource(source: string, base: string): Promise<void>;
  lastLogOkMs(source: string): Promise<number | null>;
}

export interface OpsStore {
  loadOpsState(source: OpsSource): Promise<{
    triedAt: number | null;
    okAt: number | null;
    error: string | null;
    summary: OpsSummary | null;
  }>;
  recordPullSuccess(source: OpsSource, now: number, summary: OpsSummary): Promise<void>;
  recordPullFailure(source: OpsSource, now: number, error: string): Promise<void>;
  storeDailySummary(source: OpsSource, summary: OpsSummary, at: number, mergeStuck?: boolean): Promise<void>;
  pruneOps(snapshotCutoffMs: number, dailyCutoffMs: number): Promise<void>;
  snapshotAt(source: OpsSource, t: number): Promise<{
    atMs: number;
    untilMs: number | null;
    ok: boolean;
    error: string | null;
    body: OpsSummary | null;
  } | null>;
  snapshotsBetween(source: OpsSource, fromMs: number, toMs: number): Promise<{ atMs: number; summary: OpsSummary }[]>;
  firstSnapshotSince(fromMs: number): Promise<number | null>;
  dailySummary(source: OpsSource, date: string): Promise<OpsSummary | null>;
  dailyAt(source: OpsSource, date: string): Promise<number | null>;
  dailySlowest(source: OpsSource, date: string): Promise<Record<string, { minutes: number; stage: string }> | null>;
  opsDates(): Promise<string[]>;
  samvadiaPoints(fromMs: number, toMs: number): Promise<{
    atMs: number;
    untilMs: number;
    storiesIn: number | null;
    octopusOkAt: string | null;
  }[]>;
}

export interface LoginIpsStore {
  checkNewIpsAndRecord(
    events: { app: string; user: string; ip: string; atMs: number; success: boolean }[],
  ): Promise<boolean[]>;
}

export type StorageKind = "sqlite" | "postgres";

export interface StorageBackend {
  kind: StorageKind;
  init(): Promise<void>;
  close(): Promise<void>;
  sqlite?: DbStore;
  users: UsersStore;
  sessions: SessionsStore;
  audit: AuditStore;
  thresholds: ThresholdsStore;
  ingest: IngestStore;
  alerts: AlertsStore;
  incidents: IncidentsStore;
  notifications: NotificationsStore;
  health: HealthStore;
  logs: LogsStore;
  ops: OpsStore;
  loginIps: LoginIpsStore;
}
