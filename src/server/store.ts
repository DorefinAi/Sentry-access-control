// In-memory store for the audit trail (action log, console sign-ins) and the sign-in throttle.
// Lives on globalThis so dev hot reloads keep it; the audit trail is persisted via StorageBackend
// (audit.local.json by default, or Postgres skeleton when STORAGE=postgres).
import type { Evidence, LoginEvent } from "@/types/control";
import { storage, type AuditSnapshot } from "./storage";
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

export function store(): Store {
  const s = (g.__sentryStore ??= {});
  s.bootedAt ??= Date.now();
  if (!s.actionLog || !s.loginLog) {
    const loaded = storage().audit.loadAudit();
    if (loaded.broken) auditState().broken = true;
    s.actionLog ??= loaded.snapshot?.actionLog ?? [];
    s.loginLog ??= loaded.snapshot?.loginLog ?? [];
    startAuditSaver();
  }
  s.loginFailures ??= new Map();
  return s as Store;
}

/** Now, in IST (the real clock). */
export function liveNow(): string {
  return nowIso();
}

export function recordAction(action: Action): void {
  const log = store().actionLog;
  log.push({ ...action, realAt: new Date().toISOString() });
  if (log.length > MAX_ACTIONS) log.splice(0, log.length - MAX_ACTIONS);
  markAuditDirty();
}

// ─── Audit persistence ──────────────────────────────────────────────────────

const HIDDEN_USER = "(hidden)"; // same as logins.HIDDEN_USER (logins.ts imports this file)

const MAX_ACTIONS = 20_000;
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
      console.error(`[audit] saving audit.local.json failed: ${(e as Error).message}`);
    }
  });
  return st.writing;
}

function saveAuditNow(): void {
  const st = auditState();
  if (!st.dirty) return;
  const snap = auditSnapshot();
  if (snap === null) return;
  try {
    storage().audit.saveAuditSync(snap);
    st.dirty = false;
  } catch (e) {
    console.error(`[audit] saving audit.local.json on exit failed: ${(e as Error).message}`);
  }
}

/** Call after any change to the action log or the sign-in log (including edits in place). */
export function markAuditDirty(): void {
  auditState().dirty = true;
  saveAuditSoon();
}

function saveAuditSoon(): void {
  const st = auditState();
  if (st.soon) return;
  st.soon = setTimeout(() => {
    st.soon = null;
    void saveAudit();
  }, 1000);
  st.soon.unref?.();
}

function startAuditSaver(): void {
  const st = auditState();
  if (!st.exitHook) {
    st.exitHook = true;
    process.on("exit", saveAuditNow);
  }
  if (st.timer) return;
  st.timer = setInterval(() => void saveAudit(), 10_000);
  st.timer.unref?.();
}
