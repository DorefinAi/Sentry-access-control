// Pulls log lines and heartbeats from each backend's GET /owner/logs (dev-docs/ops-logs-contract.md)
// into StorageBackend. Runs every 15 s in local mode only (skipped in web mode or STORAGE=postgres).
// Every line is checked and redacted again here; a line that does not fit is dropped.
import type { LogLevel, LogSourceStatus, SystemId } from "@/types/control";
import type { PeopleSystem } from "@/types/people";
import { SYSTEM_LABEL } from "@/types/people";
import { noteRefusal, pausedFor } from "./backoff";
import { NotConnected, ownerConfig, ownerEnvSet, ownerFetch } from "./ownerApi";
import { redactFields, redactText } from "./redact";
import { storage, storageBackendName, type LogInsertRow } from "./storage";
import { isRecord } from "./validate";

export const LOG_SOURCES: PeopleSystem[] = ["samvadia", "socia"];
const ACTOR = "sentry-sync";
const INTERVAL_MS = 15_000;
const PAGE = 1000;
const MAX_PAGES_PER_PULL = 10; // a backlog catches up over a few ticks instead of one long one
const KEEP_DAYS = 30;
const KEEP_REQUESTS_HOURS = 24; // plain HTTP request lines: most of what Socia writes, useful only while fresh
const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

const ALLOWED: Record<PeopleSystem, SystemId[]> = {
  samvadia: ["samvadia-api", "samvadia-worker"],
  socia: ["socia-api", "socia-ingest", "socia-render", "socia-publish", "socia-crons"],
};

const isWebMode = () => process.env.SENTRY_MODE?.trim().toLowerCase() === "web";

/** A backend is configured (URL and key set), or web mode has received an ingested heartbeat. */
export async function logsLive(): Promise<boolean> {
  if (isWebMode()) {
    return (await storage().ingest.latestHeartbeat()) !== null;
  }
  return LOG_SOURCES.some(ownerEnvSet);
}

const optText = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.slice(0, max) : null);

/** One backend line → a row, or null when it does not fit the contract. */
export function readEntry(source: PeopleSystem, v: unknown): LogInsertRow | null {
  if (!isRecord(v)) return null;
  const id = typeof v.id === "number" ? String(v.id) : v.id;
  if (typeof id !== "string" || !/^\d{1,19}$/.test(id)) return null;
  const atMs = typeof v.at === "string" ? Date.parse(v.at) : NaN;
  if (Number.isNaN(atMs)) return null;
  if (typeof v.system !== "string" || !(ALLOWED[source] as string[]).includes(v.system)) return null;
  if (typeof v.level !== "string" || !(LEVELS as string[]).includes(v.level)) return null;
  if (typeof v.message !== "string") return null;
  const fields = redactFields(v.fields);
  return {
    src_id: id,
    at_ms: atMs,
    at: new Date(atMs).toISOString(),
    system: v.system,
    level: v.level,
    logger: optText(v.logger, 80),
    message: redactText(v.message.slice(0, 2000)),
    slug: optText(v.slug, 120),
    item_id: optText(v.itemId, 120),
    fields: fields ? JSON.stringify(fields) : null,
  };
}

function readHeartbeats(source: PeopleSystem, v: unknown): LogSourceStatus["processes"] {
  if (!Array.isArray(v)) return [];
  return v
    .filter(isRecord)
    .filter((h) => typeof h.process === "string" && typeof h.beatAt === "string" && !Number.isNaN(Date.parse(h.beatAt)))
    .slice(0, 50)
    .map((h) => ({
      process: String(h.process).slice(0, 64),
      system: typeof h.system === "string" && (ALLOWED[source] as string[]).includes(h.system) ? h.system : "",
      host: optText(h.host, 120) ?? "",
      startedAt: typeof h.startedAt === "string" && !Number.isNaN(Date.parse(h.startedAt)) ? h.startedAt : (h.beatAt as string),
      beatAt: h.beatAt as string,
    }));
}

async function restartSource(source: PeopleSystem, base: string, why: string): Promise<void> {
  await storage().logs.restartLogSource(source, base);
  console.error(`[logs] ${SYSTEM_LABEL[source]} ${why}; starting again from its newest lines`);
}

// The cursor is only meaningful for one backend database. Two ways it can stop matching:
// - the URL changed (local → Render): seen by comparing with the stored base;
// - the backend's database was reset at the same URL, so its ids start again below our cursor.
//   The contract has no "max id", so after every PROBE_EVERY-th empty answer we ask for the newest
//   line (after=0&limit=1); if its id is below our cursor, the backend was reset.
const PROBE_EVERY = 10;
const emptyPulls = new Map<PeopleSystem, number>();

async function newestId(source: PeopleSystem, fetchImpl?: typeof fetch): Promise<bigint | null> {
  const body = await ownerFetch(source, "logs?after=0&limit=1", ACTOR, {}, fetchImpl);
  if (!isRecord(body) || !Array.isArray(body.entries)) return null;
  const last = body.entries[body.entries.length - 1];
  const id = isRecord(last) ? (typeof last.id === "number" ? String(last.id) : last.id) : null;
  return typeof id === "string" && /^\d{1,19}$/.test(id) ? BigInt(id) : null;
}

/** Pulls everything new from one backend (up to MAX_PAGES_PER_PULL pages). Returns the lines stored. */
export async function pullSource(source: PeopleSystem, fetchImpl?: typeof fetch): Promise<number> {
  const logsStore = storage().logs;
  // After a refused key or a rate limit, wait before asking again (backoff.ts); the status says why
  const pause = pausedFor(source);
  if (pause) {
    await logsStore.ensureLogSource(source);
    await logsStore.updateLogSourceError(source, pause.reason);
    return 0;
  }
  const config = ownerConfig(source);
  if (!(config instanceof NotConnected)) {
    const known = (await logsStore.ensureLogSource(source)).base;
    if (known === null) await logsStore.updateLogSourceBase(source, config.base);
    else if (known !== config.base) {
      await restartSource(source, config.base, "URL changed");
      emptyPulls.delete(source);
    }
  }
  let cursor = (await logsStore.ensureLogSource(source)).cursor;
  let stored = 0;
  const now = Date.now();
  await logsStore.updateLogSourceTry(source, now);
  try {
    for (let page = 0; page < MAX_PAGES_PER_PULL; page++) {
      const body = await ownerFetch(source, `logs?after=${encodeURIComponent(cursor)}&limit=${PAGE}`, ACTOR, {}, fetchImpl);
      if (!isRecord(body) || !Array.isArray(body.entries)) throw new Error(`${SYSTEM_LABEL[source]} sent logs in a shape Sentry does not understand.`);
      const rows = body.entries.map((e) => readEntry(source, e)).filter((r): r is LogInsertRow => r !== null);
      const next = typeof body.next === "string" && /^\d{1,19}$/.test(body.next) ? body.next : null;
      stored += await logsStore.commitLogBatch(source, rows, {
        cursor: next ?? cursor,
        okMs: Date.now(),
        dropped: typeof body.dropped === "number" && body.dropped >= 0 ? Math.floor(body.dropped) : 0,
        heartbeats: JSON.stringify(readHeartbeats(source, body.heartbeats)),
      });
      if (next) cursor = next;
      if (body.entries.length === 0 && !next && cursor !== "0" && !(config instanceof NotConnected)) {
        const n = (emptyPulls.get(source) ?? 0) + 1;
        emptyPulls.set(source, n);
        if (n % PROBE_EVERY === 0) {
          const newest = await newestId(source, fetchImpl);
          if (newest !== null && newest < BigInt(cursor)) {
            await restartSource(source, config.base, "database was reset (its newest id is below Sentry's cursor)");
            emptyPulls.delete(source);
          }
        }
      } else if (body.entries.length) emptyPulls.delete(source);
      if (body.entries.length < PAGE || !next) break;
    }
  } catch (e) {
    const paused = noteRefusal(source, e);
    const message = paused ? pausedFor(source)!.reason : e instanceof Error ? e.message.slice(0, 300) : "Pull failed.";
    await logsStore.updateLogSourceError(source, message);
    throw e;
  }
  return stored;
}

/** Drops stored lines older than KEEP_DAYS, and plain request lines older than KEEP_REQUESTS_HOURS. */
export async function pruneLogs(now = Date.now()): Promise<number> {
  const logsStore = storage().logs;
  return (await logsStore.pruneLogs(now - KEEP_DAYS * 86_400_000)) + (await logsStore.pruneNoise(now - KEEP_REQUESTS_HOURS * 3_600_000));
}

const g = globalThis as typeof globalThis & { __sentryLogSync?: { timer: ReturnType<typeof setInterval>; running: Promise<void> | null; lastPrune: number } };

/** One pull of every configured backend; overlapping calls share the run in progress. */
export function syncAll(): Promise<void> {
  if (isWebMode() || storageBackendName() === "postgres") return Promise.resolve();
  const state = (g.__sentryLogSync ??= { timer: undefined as unknown as ReturnType<typeof setInterval>, running: null, lastPrune: 0 });
  if (state.running) return state.running;
  state.running = (async () => {
    for (const source of LOG_SOURCES) {
      if (!ownerEnvSet(source)) continue;
      try {
        await pullSource(source);
      } catch (e) {
        console.error(`[logs] pulling from ${SYSTEM_LABEL[source]} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (Date.now() - state.lastPrune > 3_600_000) {
      state.lastPrune = Date.now();
      await pruneLogs();
    }
  })().finally(() => {
    state.running = null;
  });
  return state.running;
}

/** Starts the 15 s pull loop once per process (instrumentation.ts). Disabled in web mode and STORAGE=postgres. */
export function startLogSync(): void {
  if (isWebMode() || storageBackendName() === "postgres") return;
  if (g.__sentryLogSync?.timer) return;
  const state = (g.__sentryLogSync ??= { timer: undefined as unknown as ReturnType<typeof setInterval>, running: null, lastPrune: 0 });
  state.timer = setInterval(() => void syncAll().catch(() => undefined), INTERVAL_MS);
  state.timer.unref?.();
  void syncAll().catch(() => undefined);
}

/** Status of each configured backend, for the Logs page. */
export async function sourceStatus(): Promise<LogSourceStatus[]> {
  if (isWebMode()) return [];
  const logsStore = storage().logs;
  const configured = LOG_SOURCES.filter(ownerEnvSet);
  return Promise.all(
    configured.map(async (source) => {
      const row = await logsStore.ensureLogSource(source);
      let processes: LogSourceStatus["processes"] = [];
      try {
        processes = row.heartbeats ? (JSON.parse(row.heartbeats) as LogSourceStatus["processes"]) : [];
      } catch {
        processes = [];
      }
      return {
        source,
        label: SYSTEM_LABEL[source],
        lastOkAt: row.last_ok_ms ? new Date(row.last_ok_ms).toISOString() : null,
        lastError: row.last_error,
        dropped: row.dropped,
        processes,
      };
    }),
  );
}
