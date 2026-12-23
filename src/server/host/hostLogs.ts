// The server's own logs, stored beside the backends' lines (source "server") so the Logs page, the
// error counts and the alerts can use them:
// - the Windows System and Application event logs: critical, error and warning events, plus restarts
//   someone asked for (wevtutil, read-only). An unexpected shutdown is marked "[unexpected shutdown]";
// - the start scripts' watchdog logs (samvadia/logs, digital/logs): every start and exit, and what the
//   process wrote to its error output just before it stopped;
// - the Samvadia Cloudflare tunnel's warnings and errors, and Website Push's (nothing else reports it).
// Every line gets the same id each time it is read, so reading a file again stores nothing twice.
import { execFile } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { LogLevel, SystemId } from "@/types/control";
import { redactText } from "../redact";
import { storage, storageBackendName, type LogInsertRow } from "../storage";
import { nowMs } from "../time";

export const SERVER_SOURCE = "server";
export const CRASH_MARK = "[unexpected shutdown]";
const INTERVAL_MS = 60_000;
const FIRST_LOOK_MS = 7 * 86_400_000;
const OVERLAP_MS = 10 * 60_000;
const TAIL_BYTES = 256 * 1024;
const MAX_MESSAGE = 2000;

/** Windows events that are normal on every PC and only hide the real ones: "provider:id". */
const NOISE = new Set(["Microsoft-Windows-DistributedCOM:10016"]);

function hash8(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return String(h % 100_000_000).padStart(8, "0");
}

/** A stable numeric id (19 digits): the second it happened, what kind of source, and which line. */
const lineId = (atMs: number, kind: number, rest: string) => `${String(Math.floor(atMs / 1000)).padStart(10, "0")}${kind}${rest.slice(-8).padStart(8, "0")}`;

function row(atMs: number, id: string, system: SystemId, level: LogLevel, logger: string, message: string): LogInsertRow {
  return { src_id: id, at_ms: atMs, at: new Date(atMs).toISOString(), system, level, logger: logger.slice(0, 80), message: redactText(message.slice(0, MAX_MESSAGE)), slug: null, item_id: null, fields: null };
}

// ─── Windows event log ──────────────────────────────────────────────────────

const unescapeXml = (s: string) =>
  s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
    const named: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
    if (e[0] !== "#") return named[e.toLowerCase()];
    const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });

/** wevtutil's RenderedXml output as log rows; events that cannot be read are dropped. */
export function parseEvents(xml: string, kind: number): LogInsertRow[] {
  const out: LogInsertRow[] = [];
  for (const [ev] of xml.matchAll(/<Event [\s\S]*?<\/Event>/g)) {
    const provider = /<Provider Name=['"]([^'"]*)/.exec(ev)?.[1];
    const id = /<EventID[^>]*>(\d+)</.exec(ev)?.[1];
    const record = /<EventRecordID>(\d+)</.exec(ev)?.[1];
    const atMs = Date.parse(/<TimeCreated SystemTime=['"]([^'"]*)/.exec(ev)?.[1] ?? "");
    const lv = Number(/<Level>(\d+)</.exec(ev)?.[1] ?? NaN);
    if (!provider || !id || !record || Number.isNaN(atMs) || NOISE.has(`${provider}:${id}`)) continue;
    const text = unescapeXml(/<RenderingInfo[\s\S]*?<Message>([\s\S]*?)<\/Message>/.exec(ev)?.[1] ?? "").replace(/\s+/g, " ").trim();
    const crash = (provider === "Microsoft-Windows-Kernel-Power" && id === "41") || (provider === "EventLog" && id === "6008");
    const level: LogLevel = crash || lv === 1 || lv === 2 ? "error" : lv === 3 ? "warn" : "info";
    const message = text || `${provider} event ${id} (Windows gave no text for it)`;
    out.push(row(atMs, lineId(atMs, kind, record), "server", level, `windows:${provider}:${id}`, crash ? `${CRASH_MARK} ${message}` : message));
  }
  return out;
}

function readEvents(log: "System" | "Application", sinceMs: number, kind: number): Promise<LogInsertRow[]> {
  const age = `TimeCreated[timediff(@SystemTime) <= ${Math.max(60_000, Math.round(sinceMs))}]`;
  const query = `*[System[(Level=1 or Level=2 or Level=3${log === "System" ? " or EventID=1074" : ""}) and ${age}]]`;
  return new Promise((resolve, reject) => {
    execFile("wevtutil", ["qe", log, `/q:${query}`, "/f:RenderedXml", "/c:1000", "/rd:true"], { timeout: 20_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(new Error(`Windows ${log} log could not be read: ${err.message.slice(0, 200)}`)) : resolve(parseEvents(String(stdout), kind)),
    );
  });
}

// ─── The start scripts' log files ───────────────────────────────────────────

interface Service {
  dir: "samvadia" | "digital";
  name: string; // the file's first part: api.log, api.err.log, ...
  label: string;
  system: SystemId;
}

export const SERVICES: Service[] = [
  { dir: "samvadia", name: "api", label: "Samvadia API", system: "samvadia-api" },
  { dir: "samvadia", name: "desk", label: "Assignment desk", system: "assignment-desk" },
  { dir: "samvadia", name: "tunnel", label: "Samvadia tunnel", system: "assignment-desk" },
  { dir: "digital", name: "api", label: "Socia API", system: "socia-api" },
  { dir: "digital", name: "worker", label: "Socia worker", system: "socia-ingest" },
  { dir: "digital", name: "desk", label: "Digital desk", system: "digital-desk" },
  { dir: "digital", name: "webpush", label: "Website Push", system: "website-push" },
];

/** "[2026-12-22 17:50:36] exited with code ..." (the PC's clock is IST). */
export function parseWatchdog(text: string, s: Service): (LogInsertRow & { exited: boolean })[] {
  const out: (LogInsertRow & { exited: boolean })[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\uFEFF?\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\] (starting|exited)\b(?: with code (-?\d+))?/.exec(line);
    const atMs = m ? Date.parse(`${m[1]}T${m[2]}+05:30`) : NaN;
    if (!m || Number.isNaN(atMs)) continue;
    const exited = m[3] === "exited";
    const message = exited ? `${s.label} stopped${m[4] ? ` (exit code ${m[4]})` : ""}; its watchdog starts it again` : `${s.label} started`;
    out.push({ ...row(atMs, lineId(atMs, 3, hash8(`${s.dir}/${s.name}:${m[3]}`)), s.system, exited ? "warn" : "info", `watchdog:${s.dir}/${s.name}`, message), exited });
  }
  return out;
}

/** cloudflared's own lines: warnings and errors, without query strings (they can carry tokens). */
export function parseTunnel(text: string, s: Service): LogInsertRow[] {
  const out: LogInsertRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (WRN|ERR|FTL) +(.+)$/.exec(line);
    const atMs = m ? Date.parse(m[1]) : NaN;
    if (!m || Number.isNaN(atMs)) continue;
    // Warn, not error: a restart behind the tunnel makes a burst of these, and the public address is probed anyway
    out.push(row(atMs, lineId(atMs, 4, hash8(m[3])), s.system, m[2] === "FTL" ? "error" : "warn", "cloudflared", `${s.label}: ${m[3].replace(/(https?:\/\/[^\s?"]+)\?[^\s"]*/g, "$1")}`));
  }
  return out;
}

/** pino JSON lines at warn (40) or worse. */
export function parsePino(text: string, s: Service): LogInsertRow[] {
  const out: LogInsertRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line) as { level?: unknown; time?: unknown; msg?: unknown; err?: { message?: unknown }; error?: unknown };
      if (typeof j.level !== "number" || j.level < 40 || typeof j.time !== "number") continue;
      const why = typeof j.err?.message === "string" ? j.err.message : typeof j.error === "string" ? j.error : "";
      const detail = why ? `: ${why}` : "";
      out.push(row(j.time, lineId(j.time, 5, hash8(line)), s.system, j.level >= 50 ? "error" : "warn", s.name, `${typeof j.msg === "string" && j.msg ? j.msg : "(no message)"}${detail}`));
    } catch {
      // the first line of a tail is usually cut in half
    }
  }
  return out;
}

async function tail(file: string, bytes = TAIL_BYTES): Promise<string> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""; // not written yet
    throw e;
  }
  try {
    const { size } = await fh.stat();
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, size - length);
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** What the process last wrote to its error output before it stopped at `atMs` ("" when nothing). */
async function lastWords(dir: string, name: string, atMs: number): Promise<string> {
  const kept = path.join(dir, "kept");
  const keptNames = await readdir(kept).catch(() => [] as string[]);
  const files = [path.join(dir, `${name}.err.log`), path.join(dir, `${name}.err.prev.log`), ...keptNames.filter((f) => f.startsWith(`${name}.err.`)).map((f) => path.join(kept, f))];
  let best: { file: string; at: number } | null = null;
  for (const file of files) {
    const s = await stat(file).catch(() => null);
    if (!s || !s.size || s.mtimeMs > atMs + 2_000 || s.mtimeMs < atMs - 60_000) continue;
    if (!best || s.mtimeMs > best.at) best = { file, at: s.mtimeMs };
  }
  return best ? (await tail(best.file, 1200)).trim() : "";
}

const logsDir = (dir: Service["dir"]) => path.join(process.env.SENTRY_REPOS_ROOT?.trim() || path.resolve(process.cwd(), ".."), dir, "logs");

async function readService(s: Service, sinceAtMs: number): Promise<LogInsertRow[]> {
  const dir = logsDir(s.dir);
  const out: LogInsertRow[] = [];
  for (const { exited, ...r } of parseWatchdog(await tail(path.join(dir, `${s.name}.log`)), s)) {
    if (r.at_ms < sinceAtMs) continue;
    const words = exited ? await lastWords(dir, s.name, r.at_ms) : "";
    out.push(words ? { ...r, message: `${r.message}. Last error output: ${redactText(words)}`.slice(0, MAX_MESSAGE) } : r);
  }
  if (s.name === "tunnel") out.push(...parseTunnel(await tail(path.join(dir, "tunnel.err.log")), s));
  if (s.name === "webpush") out.push(...parsePino(await tail(path.join(dir, "webpush.out.log")), s));
  return out.filter((r) => r.at_ms >= sinceAtMs);
}

// ─── The loop ───────────────────────────────────────────────────────────────

interface HostLogState {
  timer: ReturnType<typeof setInterval> | null;
  running: Promise<number> | null;
  okAt: Record<string, number>; // per reader: when it last worked
  errors: Record<string, string>; // per reader: why it is failing now
}
const g = globalThis as typeof globalThis & { __sentryHostLogs?: HostLogState };
const state = (): HostLogState => (g.__sentryHostLogs ??= { timer: null, running: null, okAt: {}, errors: {} });

/** Readers failing right now, in plain words (shown as a probe on the server's page). */
export const hostLogProblems = (): string[] => Object.values(state().errors);
/** Whether every reader has worked at least once since Sentry started. */
export const hostLogsStarted = (): boolean => Object.keys(state().okAt).length > 0;

async function readAll(): Promise<number> {
  const s = state();
  const now = nowMs();
  let stored = 0;
  const readers: [string, (since: number) => Promise<LogInsertRow[]>][] = [
    ["windows-system", (since) => readEvents("System", since, 1)],
    ["windows-application", (since) => readEvents("Application", since, 2)],
    ...SERVICES.map((svc): [string, (since: number) => Promise<LogInsertRow[]>] => [`${svc.dir}/${svc.name}`, (since) => readService(svc, now - since)]),
  ];
  for (const [name, read] of readers) {
    try {
      const since = s.okAt[name] ? now - s.okAt[name] + OVERLAP_MS : FIRST_LOOK_MS;
      const rows = await read(since);
      if (rows.length) stored += await storage().logs.insertLogs(SERVER_SOURCE, rows);
      s.okAt[name] = now;
      delete s.errors[name];
    } catch (e) {
      const why = `${name}: ${(e as Error).message.slice(0, 200)}`;
      if (s.errors[name] !== why) console.error(`[server logs] ${why}`);
      s.errors[name] = why;
    }
  }
  return stored;
}

/** One read of every server log; overlapping calls share the one in progress. Returns new lines stored. */
export function hostLogsOnce(): Promise<number> {
  const s = state();
  return (s.running ??= readAll().finally(() => {
    s.running = null;
  }));
}

/** Starts the 60 s loop once per process (instrumentation.ts). Windows and local mode only. */
export function startHostLogs(): void {
  if (process.platform !== "win32" || storageBackendName() === "postgres" || process.env.SENTRY_MODE?.trim().toLowerCase() === "web") return;
  const s = state();
  if (s.timer) return;
  s.timer = setInterval(() => void hostLogsOnce(), INTERVAL_MS);
  s.timer.unref?.();
  void hostLogsOnce();
}
