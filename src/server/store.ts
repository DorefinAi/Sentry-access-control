// In-memory store for the audit trail (action log, console sign-ins) and the sign-in throttle.
// Lives on globalThis so dev hot reloads keep it; the audit trail is persisted via StorageBackend
// (audit.local.json by default, or PostgreSQL when STORAGE=postgres).
// When STORAGE=postgres, no background timers or process exit hooks are registered; changes flush immediately.
import type { Evidence, LoginEvent } from "@/types/control";
import { storage, storageBackendName, type AuditSnapshot } from "./storage";
import { HIDDEN_USER, MAX_AUDIT_ACTIONS } from "./storage/shared";
import { nowIso } from "./time";

export { addNotification } from "./notifications";

export type ActionKind = "ack" | "resolve" | "reopen" | "note" | "incident_opened" | "incident_resolved" | "incident_note" | "team" | "people" | "settings" | "account";

export interface Action {
  at: string;
  user: string; // who did it
  kind: ActionKind;
  text: string;
  evidence?: Evidence[];
  realAt?: string; // the time it was recorded (same clock as at; kept for older saved entries)
}

// A console sign-in attempt, kept for the logins report ("sentry" app) and for "last login".
export interface ConsoleLogin {
  id: string; // on a success, the session id (randomUUID)
  user: string;
  name: string | null;
  role: string | null;
  at: string;
  ip: string;
  userAgent: string;
  result: LoginEvent["result"];
  iat?: number; // session issued (success only); bumped when the cookie is re-issued
  endedAt?: string; // signed out or revoked
  lastSeen?: string;
}

interface Store {
  bootedAt: number;
  actionLog: Action[];
  loginLog: ConsoleLogin[];
  loginFailures: Map<string, { count: number; since: number; lockedUntil: number }>; // see takeAttempt in session.ts
}

const g = globalThis as typeof globalThis & { __sentryStore?: Partial<Store> };

/** Synchronous access to the per-process login throttle map (never touches disk or DB). */
export function loginFailures(): Store["loginFailures"] {
  const s = (g.__sentryStore ??= {});
  return (s.loginFailures ??= new Map());
}

/** Loads the audit trail from the active StorageBackend if not loaded yet (always refreshes in Postgres mode). */
export async function ensureStore(): Promise<Store> {
  const s = (g.__sentryStore ??= {});
  s.bootedAt ??= Date.now();
  s.loginFailures = loginFailures();
  if (!s.actionLog || !s.loginLog || storageBackendName() === "postgres") {
    const loaded = await storage().audit.loadAudit();
    if (loaded.broken) auditState().broken = true;
    if (storageBackendName() === "postgres") {
      s.actionLog = loaded.snapshot?.actionLog ?? [];
      s.loginLog = loaded.snapshot?.loginLog ?? [];
    } else {
      s.actionLog ??= loaded.snapshot?.actionLog ?? [];
      s.loginLog ??= loaded.snapshot?.loginLog ?? [];
      startAuditSaver();
    }
  }
  return s as Store;
}

/** Synchronous accessor (SQLite/memory fast path; assumes ensureStore() or SQLite loadAuditSync). */
export function store(): Store {
  const s = (g.__sentryStore ??= {});
  s.bootedAt ??= Date.now();
  s.loginFailures = loginFailures();
  if (!s.actionLog || !s.loginLog) {
    const audit = storage().audit;
    if (audit.loadAuditSync) {
      const loaded = audit.loadAuditSync();
      if (loaded.broken) auditState().broken = true;
      s.actionLog ??= loaded.snapshot?.actionLog ?? [];
      s.loginLog ??= loaded.snapshot?.loginLog ?? [];
      startAuditSaver();
    } else {
      s.actionLog ??= [];
      s.loginLog ??= [];
    }
  }
  return s as Store;
}

/** Now, in IST (the real clock). */
export function liveNow(): string {
  return nowIso();
}

export async function recordAction(action: Action): Promise<void> {
  const s = await ensureStore();
  s.actionLog.push({ ...action, realAt: new Date().toISOString() });
  if (s.actionLog.length > MAX_AUDIT_ACTIONS) s.actionLog.splice(0, s.actionLog.length - MAX_AUDIT_ACTIONS);
  markAuditDirty();
  if (storageBackendName() === "postgres") {
    await saveAudit();
  }
}

// ─── Audit persistence ──────────────────────────────────────────────────────

export const AUDIT_FILE = () => storage().audit.filePath();

interface AuditState {
  dirty: boolean;
  writing: Promise<void>;
  soon: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setInterval> | null;
  broken: boolean;
  exitHook: boolean;
}

function auditState(): AuditState {
  const a = globalThis as typeof globalThis & { __sentryAudit?: AuditState };
  return (a.__sentryAudit ??= { dirty: false, writing: Promise.resolve(), soon: null, timer: null, broken: false, exitHook: false });
}

function auditSnapshot(): AuditSnapshot | null {
  const s = g.__sentryStore;
  if (auditState().broken || !s?.actionLog || !s.loginLog) return null;
  const loginLog = s.loginLog.map((l) => (l.result === "success" ? l : { ...l, user: HIDDEN_USER }));
  return { version: 1, actionLog: s.actionLog, loginLog };
}

/** Writes the audit store if anything changed since the last write. */
export function saveAudit(): Promise<void> {
  const st = auditState();
  st.writing = st.writing.then(async () => {
    if (!st.dirty) return;
    st.dirty = false;
    const snap = auditSnapshot();
    if (snap === null) return;
    try {
      await storage().audit.saveAudit(snap);
    } catch (e) {
      st.dirty = true;
      console.error(`[audit] saving audit failed: ${(e as Error).message}`);
    }
  });
  return st.writing;
}

function saveAuditNow(): void {
  if (storageBackendName() === "postgres") return;
  const st = auditState();
  if (!st.dirty) return;
  const snap = auditSnapshot();
  if (snap === null) return;
  try {
    storage().audit.saveAuditSync?.(snap);
    st.dirty = false;
  } catch (e) {
    console.error(`[audit] saving audit on exit failed: ${(e as Error).message}`);
  }
}

/** Call after any change to the action log or the sign-in log (including edits in place). */
export function markAuditDirty(): void {
  auditState().dirty = true;
  if (storageBackendName() !== "postgres") {
    saveAuditSoon();
  }
}

function saveAuditSoon(): void {
  if (storageBackendName() === "postgres") return;
  const st = auditState();
  if (st.soon) return;
  st.soon = setTimeout(() => {
    st.soon = null;
    void saveAudit();
  }, 1000);
  st.soon.unref?.();
}

function startAuditSaver(): void {
  if (storageBackendName() === "postgres") return;
  const st = auditState();
  if (!st.exitHook) {
    st.exitHook = true;
    process.on("exit", saveAuditNow);
  }
  if (st.timer) return;
  st.timer = setInterval(() => void saveAudit(), 10_000);
  st.timer.unref?.();
}
