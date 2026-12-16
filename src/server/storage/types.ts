// Unified storage interface in front of Sentry's SQLite database (src/server/db.ts)
// and local JSON files (users, sessions, audit, thresholds).
// Default implementation: SQLite + atomic local JSON (sqliteJson.ts).
// Optional skeleton: Postgres (postgres.ts), selected via env STORAGE=postgres.
import type { LogEntry, Preferences, SystemId } from "@/types/control";
import type { RoleId } from "../auth";
import type { OpsSource, OpsSummary } from "../ops/types";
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
  loadAudit(): AuditLoadResult;
  saveAudit(snapshot: AuditSnapshot): Promise<void>;
  saveAuditSync(snapshot: AuditSnapshot): void;
}

export interface ThresholdsStore {
  filePath(): string;
  loadRaw(): ThresholdsReadResult;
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
  saveHeartbeat(snapshot: IngestSnapshot): IngestWriteResult;
  latestHeartbeat(): IngestSnapshot | null;
}

export type StorageKind = "sqlite" | "postgres";

export interface StorageBackend {
  kind: StorageKind;
  db: DbStore;
  users: UsersStore;
  sessions: SessionsStore;
  audit: AuditStore;
  thresholds: ThresholdsStore;
  ingest: IngestStore;
}
