// Shared pure helpers used by both SQLite/JSON and Postgres storage backends
// (and local-to-Postgres import scripts) so retention, validation, and shaping stay identical.
import type { LogLevel } from "@/types/control";
import type { RoleId } from "../auth";
import type { OpsStuck, OpsSummary } from "../ops/types";
import type { ConsoleLogin } from "../store";
import type { StoredSessionRecord, StoredUserRecord } from "./types";

export const ROLES: RoleId[] = ["owner", "admin", "operator", "viewer"];
export const USERNAME_RE = /^[a-z0-9._-]{2,40}$/;
export const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const MAX_AUDIT_ACTIONS = 20_000;
export const MAX_AUDIT_LOGINS = 5_000;
export const HIDDEN_USER = "(hidden)";

export const NOISE_MESSAGES = ["incoming request", "request completed"];
export const LOG_LEVEL_ORDER: LogLevel[] = ["debug", "info", "warn", "error"];

export const HEALTH_SPAN_GAP_MS = 120_000;
export const INGEST_HEARTBEATS_KEEP = 100;
export const NOTIFICATIONS_KEEP = 5000;

export function isStoredUser(u: unknown): u is StoredUserRecord {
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

export function isStoredSession(s: unknown): s is StoredSessionRecord {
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

export function ingestLogSource(collectorId: string): string {
  const clean = collectorId.trim().replace(/[^\w.-]/g, "_").slice(0, 64) || "office";
  return `ingest:${clean}`;
}

export function levelsFor(level?: LogLevel[]): LogLevel[] | null {
  if (!level?.length) return null;
  if (level.length === 1) return LOG_LEVEL_ORDER.slice(LOG_LEVEL_ORDER.indexOf(level[0]));
  return level;
}

/** Keeps at most `max` sign-in records: failed/locked entries drop first (oldest first), then oldest successes. */
export function trimLoginLogRecords(log: ConsoleLogin[], max = MAX_AUDIT_LOGINS): ConsoleLogin[] {
  const copy = [...log];
  let excess = copy.length - max;
  if (excess <= 0) return copy;
  const kept = copy.filter((l) => (excess > 0 && l.result !== "success" ? (excess--, false) : true));
  if (excess > 0) kept.splice(0, excess);
  return kept;
}

export function mergeSlowestMap(
  prev: Record<string, { minutes: number; stage: string }> | null,
  stuck: OpsStuck[],
): Record<string, { minutes: number; stage: string }> {
  const map: Record<string, { minutes: number; stage: string }> = prev ? { ...prev } : {};
  for (const s of stuck) {
    if (!map[s.slug] || map[s.slug].minutes < s.minutes) {
      map[s.slug] = { minutes: s.minutes, stage: s.stage };
    }
  }
  const top = Object.entries(map)
    .sort((a, b) => b[1].minutes - a[1].minutes)
    .slice(0, 50);
  return Object.fromEntries(top);
}

export const sameOpsSummary = (summary: OpsSummary | null): string | null =>
  summary ? JSON.stringify({ ...summary, generatedAt: "" }) : null;

export function extractSamvadiaPoint(body: OpsSummary | null): {
  storiesIn: number | null;
  octopusOkAt: string | null;
} {
  if (!body) return { storiesIn: null, octopusOkAt: null };
  const n = body.flow?.storiesIn;
  const oct = body.checks?.find((c) => c.id === "octopus")?.lastOkAt ?? null;
  return {
    storiesIn: typeof n === "number" ? n : null,
    octopusOkAt: typeof oct === "string" ? oct : null,
  };
}

export function parseJsonSafe<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
