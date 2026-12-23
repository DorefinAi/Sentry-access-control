// Log lines for the Logs page, the system pages, the summaries and the detection rules: the lines
// stored via StorageBackend (SQLite or Postgres). HTTP request lines ("incoming request" / "request
// completed", most of what Socia writes) are left out unless noise is asked for.
import type { LogEntry, LogErrorGroup, LogLevel, LogPage, LogQuery, LogRange, SystemId } from "@/types/control";
import { badRequest, notFound } from "./http";
import { logsLive, sourceStatus } from "./logSync";
import { storage } from "./storage";
import { NOISE_MESSAGES as SHARED_NOISE_MESSAGES } from "./storage/shared";
import { nowMs } from "./time";
import { intParam, isoParam, LOG_LEVELS, oneOf, systemList } from "./validate";

/** Request lines hidden by default (Fastify / pino access logs). */
export const NOISE_MESSAGES = SHARED_NOISE_MESSAGES;

export interface LogFilter {
  system?: SystemId[];
  level?: LogLevel[];
  q?: string;
  fromMs?: number;
  toMs?: number;
  slug?: string;
  noise?: boolean; // true: keep the request lines
}

const RANGES: LogRange[] = ["15m", "1h", "6h", "24h", "today", "all"];
const IST_OFFSET_MS = 5.5 * 3600e3;

export function rangeStart(range: LogRange, now: number): number | undefined {
  const back: Partial<Record<LogRange, number>> = { "15m": 15 * 60e3, "1h": 3600e3, "6h": 6 * 3600e3, "24h": 24 * 3600e3 };
  if (range === "all") return undefined;
  if (range === "today") {
    const day = new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
    return Date.parse(`${day}T00:00:00+05:30`);
  }
  return now - back[range]!;
}

export function parseLogQuery(params: URLSearchParams): LogQuery & { fromMs?: number; toMs?: number } {
  const system = params.get("system") ? systemList(params.get("system"), "system") : undefined;
  let level: LogLevel[] | undefined;
  const rawLevel = params.get("level");
  if (rawLevel) {
    const levels = rawLevel.split(",").map((l) => l.trim().toLowerCase());
    const bad = levels.filter((l) => !(LOG_LEVELS as string[]).includes(l));
    if (bad.length) throw badRequest(`level must be one of: ${LOG_LEVELS.join(", ")}.`);
    level = levels as LogLevel[];
  }
  let fromMs = isoParam(params.get("from"), "from");
  const toMs = isoParam(params.get("to"), "to", "end");
  const range = params.get("range") ? oneOf(params.get("range"), RANGES, "range") : undefined;
  if (range && fromMs === undefined && toMs === undefined) fromMs = rangeStart(range, nowMs());
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) throw badRequest("from must be before to.");
  const q = params.get("q")?.trim() || undefined;
  if (q && q.length > 200) throw badRequest("q is too long (max 200 characters).");
  const slug = params.get("slug")?.trim() || undefined;
  const cursor = params.get("cursor") || undefined;
  if (cursor && !/^\d+(?:_\d+)?$/.test(cursor)) throw badRequest("cursor is not valid. Use the nextCursor from the last page.");
  const limit = intParam(params.get("limit"), "limit", 1, 500, 100);
  const rawNoise = params.get("noise");
  if (rawNoise !== null && !["0", "1", "true", "false"].includes(rawNoise)) throw badRequest("noise must be 1 or 0.");
  return {
    noise: rawNoise === "1" || rawNoise === "true",
    system,
    level,
    q,
    from: params.get("from") || undefined,
    to: params.get("to") || undefined,
    range,
    fromMs,
    toMs,
    slug,
    cursor,
    limit,
  };
}

/** The most common error messages under the same filters (error level only), most frequent first. */
export function errorGroups(f: LogFilter, limit = 10): Promise<LogErrorGroup[]> {
  return storage().logs.errorGroups(f, limit);
}

// ─── For the detection rules, telemetry and traces ──────────────────────────

/** Error lines per system in [fromMs, toMs). */
export function errorCounts(fromMs: number, toMs: number): Promise<{ system: string; n: number }[]> {
  return storage().logs.errorCounts(fromMs, toMs);
}

/** Error messages seen at least `min` times in [fromMs, toMs), per system, most frequent first. */
export function repeatedErrors(
  fromMs: number,
  toMs: number,
  min: number,
  limit?: number,
): Promise<{ system: string; key: string; message: string; n: number; firstId: string; lastAt: string }[]> {
  return storage().logs.repeatedErrors(fromMs, toMs, min, limit);
}

/** Error lines per bucket of bucketMs, from fromMs up to toMs (telemetry). */
export function errorsPerBucket(fromMs: number, toMs: number, bucketMs: number): Promise<number[]> {
  return storage().logs.errorsPerBucket(fromMs, toMs, bucketMs);
}

/** One story's log lines (trace evidence), oldest first. */
export function logsForSlug(slug: string, limit = 200): Promise<LogEntry[]> {
  return storage().logs.logsForSlug(slug, limit);
}

// ─── Shared ─────────────────────────────────────────────────────────────────

/** Counts over every matching line, for summaries. Exact however many lines match. */
export interface LogStats {
  total: number;
  byLevel: Record<LogLevel, number>;
  bySystem: [SystemId, number][]; // most lines first
  // The most common error message; ties go to the one seen first. firstId is its oldest matching line.
  topError: { message: string; count: number; firstId: string } | null;
}

export function logStats(f: LogFilter): Promise<LogStats> {
  return storage().logs.logStats(f);
}

export async function queryLogs(query: ReturnType<typeof parseLogQuery>): Promise<LogPage> {
  const logsStore = storage().logs;
  const [page, live, sources] = await Promise.all([logsStore.queryLogs(query), logsLive(), sourceStatus()]);
  const extra = query.cursor
    ? {}
    : {
        ...(query.noise ? {} : { noise: await logsStore.noiseStats(query, nowMs()) }),
        errorGroups: await logsStore.errorGroups(query),
      };
  return {
    live,
    sources,
    entries: page.entries,
    nextCursor: page.nextCursor,
    total: page.total,
    ...extra,
  };
}

/** Lines at warn or worse of these systems since fromMs that contain the text: how many, and the newest. */
export async function logLines(systems: SystemId[], text: string, fromMs: number): Promise<{ n: number; last: LogEntry | null }> {
  const page = await storage().logs.queryLogs({ system: systems, level: ["warn", "error"], q: text, fromMs, limit: 1 });
  return { n: page.total, last: page.entries[0] ?? null };
}

/** The newest `limit` lines of one system, newest first. */
export function recentLogs(system: SystemId, limit = 50): Promise<LogEntry[]> {
  return storage().logs.recentLogs(system, limit);
}

export async function getLog(id: string): Promise<LogEntry> {
  const entry = await storage().logs.getLog(id);
  if (!entry) throw notFound(`No log line with id ${id}.`);
  return entry;
}
