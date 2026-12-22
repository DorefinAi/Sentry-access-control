// Signed office-collector heartbeat ingest:
// - Rate-limits per IP (reusing session.ts clientIp & pruneFailures; failed auth weighs more).
// - Checks Content-Length and signature/timestamp headers BEFORE reading the request stream.
// - Enforces a strict 1 MB body cap while streaming, then verifies HMAC-SHA256 before JSON.parse.
// - Enforces a 5-minute replay window, seen-signature 409 deduplication, and monotonic collector timestamps.
// - Validates & caps probes, systems, logs, and ops.summary, strips control chars, and redacts secrets.
import { REF_MAX } from "@/lib/storyRef";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Health, LogEntry, LogLevel, SystemId } from "@/types/control";
import { SYSTEM_IDS } from "./catalog";
import { badRequest, conflict, HttpError } from "./http";
import { readSummary } from "./ops/client";
import { OPS_SOURCES, type OpsSource, type OpsSummary } from "./ops/types";
import type { ProbeResult, SystemHealth } from "./probes/probes";
import { redactFields, redactText, type FieldValue } from "./redact";
import { clientIp, pruneFailures } from "./session";
import { storage, type IngestOpsState, type IngestSnapshot } from "./storage";
import { nowMs } from "./time";
import { isRecord, isSystemId, LOG_LEVELS } from "./validate";

export const INGEST_SIGNATURE_HEADER = "x-sentry-signature";
export const INGEST_TIMESTAMP_HEADER = "x-sentry-timestamp";
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const MAX_INGEST_BODY_BYTES = 1024 * 1024; // 1 MB
export const MAX_PROBES_PER_HEARTBEAT = 200;
export const MAX_PARTS_PER_SYSTEM = 20;
export const MAX_LOGS_PER_HEARTBEAT = 500;

export const INGEST_RATE_WINDOW_MS = 60_000;
export const INGEST_RATE_LOCK_MS = 5 * 60_000;
export const INGEST_RATE_MAX_WEIGHT = 60;
export const INGEST_FAIL_WEIGHT = 12;

const MAX_SEEN_SIGNATURES = 5000;
const MAX_COLLECTORS = 500;
const HEALTH_SET = new Set<Health>(["ok", "warn", "down", "unknown"]);
const LEVEL_SET = new Set<LogLevel>(LOG_LEVELS);
const SAFE_ID_RE = /^[\w.-]+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

interface RateEntry {
  count: number;
  since: number;
  lockedUntil: number;
}

interface CollectorTime {
  tsMs: number;
  clientAtMs: number | null;
}

interface IngestSecurityState {
  seenSignatures: Map<string, number>;
  lastCollectorTimes: Map<string, CollectorTime>;
  rateLimits: Map<string, RateEntry>;
}

const g = globalThis as typeof globalThis & { __sentryIngestSecurity?: IngestSecurityState };

function securityState(): IngestSecurityState {
  return (g.__sentryIngestSecurity ??= {
    seenSignatures: new Map(),
    lastCollectorTimes: new Map(),
    rateLimits: new Map(),
  });
}

/** For tests: reset in-memory replay store, monotonic collector times, and rate-limit counters. */
export function resetIngestSecurityState(): void {
  g.__sentryIngestSecurity = undefined;
}

export function stripControlChars(s: string): string {
  return s.replace(CONTROL_CHARS_RE, "");
}

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return stripControlChars(raw).trim().slice(0, max);
}

function clampToWindow(tsMs: number, now: number): number {
  return Math.min(now + REPLAY_WINDOW_MS, Math.max(now - REPLAY_WINDOW_MS, Math.floor(tsMs)));
}

function hasMaxDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false;
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!hasMaxDepth(item, maxDepth, depth + 1)) return false;
    }
    return true;
  }
  for (const v of Object.values(value)) {
    if (!hasMaxDepth(v, maxDepth, depth + 1)) return false;
  }
  return true;
}

function unauthorized(detail: string): HttpError {
  console.warn(`[ingest] auth rejected: ${detail}`);
  return new HttpError(401, "unauthorized", "Unauthorized.");
}

export function signIngestPayload(
  rawBody: string,
  secret: string,
  timestampMs = Date.now(),
): { timestamp: string; signature: string } {
  const timestamp = String(Math.floor(timestampMs));
  const signature = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return { timestamp, signature };
}

export function parseIngestTimestamp(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d{1,16}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  // Support unix seconds (<= 10 digits) as well as unix milliseconds (13 digits)
  return trimmed.length <= 10 ? n * 1000 : n;
}

function parseHeaderAuth(headers: Headers, secret: string, now: number): { rawTs: string; tsMs: number; sigHex: string } {
  if (!secret.trim()) {
    throw new HttpError(503, "ingest_not_configured", "Ingest secret (INGEST_SECRET) is not configured.");
  }
  const rawSig = headers.get(INGEST_SIGNATURE_HEADER)?.trim() ?? "";
  const rawTs = headers.get(INGEST_TIMESTAMP_HEADER)?.trim() ?? "";
  if (!rawSig || !rawTs) {
    throw unauthorized("missing signature or timestamp header");
  }
  const tsMs = parseIngestTimestamp(rawTs);
  if (tsMs === null) {
    throw unauthorized("invalid timestamp header format");
  }
  if (Math.abs(now - tsMs) > REPLAY_WINDOW_MS) {
    throw unauthorized("timestamp outside 5 minute replay window");
  }
  const sigHex = rawSig.startsWith("sha256=") ? rawSig.slice(7) : rawSig;
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) {
    throw unauthorized("malformed signature header");
  }
  return { rawTs, tsMs, sigHex: sigHex.toLowerCase() };
}

export function verifyIngestSignature(
  rawBody: string,
  headers: Headers,
  secret: string,
  now = Date.now(),
): void {
  const { rawTs, sigHex } = parseHeaderAuth(headers, secret, now);
  const expected = createHmac("sha256", secret).update(`${rawTs}.${rawBody}`).digest();
  const actual = Buffer.from(sigHex, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
    throw unauthorized("signature mismatch");
  }
}

function checkAndCountIngestIp(ip: string, now: number): void {
  const limits = securityState().rateLimits;
  const existing = limits.get(ip);
  if (existing && existing.lockedUntil > now) {
    const wait = Math.max(1, Math.ceil((existing.lockedUntil - now) / 1000));
    throw new HttpError(429, "too_many_attempts", `Too many requests. Wait ${wait} s and try again.`, {
      "Retry-After": String(wait),
    });
  }
  let entry = existing;
  if (!entry || !(now - entry.since < INGEST_RATE_WINDOW_MS)) {
    entry = { count: 0, since: now, lockedUntil: 0 };
  }
  entry.count += 1;
  if (entry.count >= INGEST_RATE_MAX_WEIGHT) {
    entry = { count: 0, since: now, lockedUntil: now + INGEST_RATE_LOCK_MS };
  }
  limits.set(ip, entry);
  pruneFailures(limits, now);
}

function penalizeIngestIp(ip: string, now: number): void {
  const limits = securityState().rateLimits;
  let entry = limits.get(ip);
  if (entry && entry.lockedUntil > now) return;
  if (!entry || !(now - entry.since < INGEST_RATE_WINDOW_MS)) {
    entry = { count: 0, since: now, lockedUntil: 0 };
  }
  entry.count += INGEST_FAIL_WEIGHT - 1;
  if (entry.count >= INGEST_RATE_MAX_WEIGHT) {
    entry = { count: 0, since: now, lockedUntil: now + INGEST_RATE_LOCK_MS };
  }
  limits.set(ip, entry);
  pruneFailures(limits, now);
}

function pruneSeenSignatures(seen: Map<string, number>, now: number): void {
  for (const [sig, exp] of seen) {
    if (exp <= now) seen.delete(sig);
  }
  if (seen.size <= MAX_SEEN_SIGNATURES) return;
  const excess = seen.size - MAX_SEEN_SIGNATURES;
  let removed = 0;
  for (const key of seen.keys()) {
    seen.delete(key);
    removed++;
    if (removed >= excess) break;
  }
}

function checkContentLengthHeader(headers: Headers, maxBytes: number): void {
  const cl = headers.get("content-length");
  if (cl === null) return;
  const trimmed = cl.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw badRequest("Invalid Content-Length header.");
  }
  const len = Number(trimmed);
  if (!Number.isSafeInteger(len) || len > maxBytes) {
    throw new HttpError(413, "payload_too_large", "Request body exceeds 1 MB limit.");
  }
}

async function readBodyWithLimit(req: Request, maxBytes = MAX_INGEST_BODY_BYTES): Promise<string> {
  checkContentLengthHeader(req.headers, maxBytes);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, "payload_too_large", "Request body exceeds 1 MB limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
    total,
  ).toString("utf8");
}

function normalizeProbe(raw: unknown, now: number): ProbeResult | null {
  if (!isRecord(raw)) return null;
  const target = cleanText(raw.target, 120);
  if (!target) return null;
  const health: Health = typeof raw.health === "string" && HEALTH_SET.has(raw.health as Health) ? (raw.health as Health) : "unknown";
  const systems = Array.isArray(raw.systems)
    ? [...new Set(raw.systems.filter((s): s is SystemId => isSystemId(s)))].slice(0, SYSTEM_IDS.length)
    : [];
  const rawAt = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : now;
  const at = clampToWindow(rawAt, now);
  const label = cleanText(raw.label, 160) || target;
  const reason = typeof raw.reason === "string" ? redactText(cleanText(raw.reason, 400)) : "";
  const out: ProbeResult = {
    target,
    label,
    health,
    reason,
    systems,
    at,
  };
  if (typeof raw.value === "number" && Number.isFinite(raw.value)) out.value = raw.value;
  else if (raw.value === null) out.value = null;
  if (raw.gone === true) out.gone = true;
  return out;
}

function normalizeSystems(raw: unknown, probes: ProbeResult[], now: number): Record<SystemId, SystemHealth> {
  if (!isRecord(raw) || !hasMaxDepth(raw, 5)) {
    throw badRequest("systems must be an object mapping system ids to health states.");
  }
  const out = {} as Record<SystemId, SystemHealth>;
  for (const id of SYSTEM_IDS) {
    const entry = raw[id];
    const parts = probes.filter((p) => p.systems.includes(id)).slice(0, MAX_PARTS_PER_SYSTEM);
    if (isRecord(entry) && typeof entry.health === "string" && HEALTH_SET.has(entry.health as Health)) {
      const entryParts = Array.isArray(entry.parts)
        ? entry.parts
            .slice(0, MAX_PARTS_PER_SYSTEM)
            .map((p) => normalizeProbe(p, now))
            .filter((p): p is ProbeResult => p !== null)
        : parts;
      out[id] = {
        health: entry.health as Health,
        reason: typeof entry.reason === "string" ? redactText(cleanText(entry.reason, 400)) : "",
        parts: entryParts,
      };
    } else {
      out[id] = { health: "unknown", reason: parts[0]?.reason ?? "Not reported in heartbeat", parts };
    }
  }
  return out;
}

function sanitizeFields(rawFields: unknown): Record<string, FieldValue> | null {
  const redacted = redactFields(rawFields);
  if (!redacted) return null;
  const out: Record<string, FieldValue> = {};
  for (const [k, v] of Object.entries(redacted)) {
    const cleanKey = stripControlChars(k).slice(0, 64);
    if (!cleanKey) continue;
    out[cleanKey] = typeof v === "string" ? stripControlChars(v).slice(0, 500) : v;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeLog(raw: unknown, now: number, index: number): LogEntry | null {
  if (!isRecord(raw)) return null;
  if (!isSystemId(raw.system)) return null;
  const level: LogLevel = typeof raw.level === "string" && LEVEL_SET.has(raw.level as LogLevel) ? (raw.level as LogLevel) : "info";
  const rawMessage = cleanText(raw.message, 2000);
  if (!rawMessage) return null;

  const parsedAt = typeof raw.at === "string" ? Date.parse(raw.at) : NaN;
  const clampedAt = Number.isNaN(parsedAt) ? now : clampToWindow(parsedAt, now);
  const atIso = new Date(clampedAt).toISOString();

  const rawId = cleanText(raw.id, 120);
  const id = rawId || `hb-${now}-${index}`;
  const logger = cleanText(raw.logger, 80);

  const rawSlug = typeof raw.slug === "string" ? raw.slug.trim().slice(0, 120) : "";
  const slug = rawSlug && SAFE_ID_RE.test(rawSlug) ? rawSlug : undefined;

  const rawItemId = typeof raw.itemId === "string" ? raw.itemId.trim().slice(0, 120) : "";
  const itemId = rawItemId && SAFE_ID_RE.test(rawItemId) ? rawItemId : undefined;

  const fields = sanitizeFields(raw.fields);
  return {
    id,
    at: atIso,
    system: raw.system,
    level,
    ...(logger ? { logger } : {}),
    message: redactText(rawMessage),
    ...(slug ? { slug } : {}),
    ...(itemId ? { itemId } : {}),
    ...(fields ? { fields } : {}),
  };
}

function sanitizeOpsSummary(src: OpsSource, raw: unknown): OpsSummary {
  if (!isRecord(raw) || !hasMaxDepth(raw, 6)) {
    throw badRequest(`Invalid ops.${src}.summary payload.`);
  }
  let parsed: OpsSummary;
  try {
    parsed = readSummary(src, raw);
  } catch {
    throw badRequest(`Invalid ops.${src}.summary payload.`);
  }
  return {
    generatedAt: cleanText(parsed.generatedAt, 64) || new Date().toISOString(),
    date: cleanText(parsed.date, 16),
    phase: parsed.phase,
    processes: parsed.processes.map((p) => ({
      process: cleanText(p.process, 120),
      system: cleanText(p.system, 64),
      host: cleanText(p.host, 120),
      startedAt: cleanText(p.startedAt, 64),
      beatAt: cleanText(p.beatAt, 64),
    })),
    checks: parsed.checks.map((c) => ({
      id: cleanText(c.id, 40),
      label: cleanText(c.label, 80),
      ok: c.ok,
      lastOkAt: c.lastOkAt ? cleanText(c.lastOkAt, 64) : null,
      lastError: c.lastError !== null ? cleanText(c.lastError, 300) : null,
      detail: c.detail !== null ? cleanText(c.detail, 300) : null,
    })),
    stages: parsed.stages.map((s) => ({
      id: cleanText(s.id, 40),
      count: s.count,
      waiting: s.waiting,
      oldestWaitingAt: s.oldestWaitingAt ? cleanText(s.oldestWaitingAt, 64) : null,
      failed: s.failed,
      note: s.note !== null ? cleanText(s.note, 200) : null,
    })),
    flow: parsed.flow,
    hourly: parsed.hourly,
    stuck: parsed.stuck
      .filter((s) => SAFE_ID_RE.test(s.slug.trim()))
      .map((s) => ({
        slug: s.slug.trim().slice(0, REF_MAX),
        headline: cleanText(s.headline, 300),
        stage: cleanText(s.stage, 40),
        since: cleanText(s.since, 64),
        minutes: s.minutes,
      })),
    failures: parsed.failures.map((f) => ({
      label: cleanText(f.label, 80),
      count: f.count,
    })),
    queues: parsed.queues.map((q) => ({
      name: cleanText(q.name, 60),
      pending: q.pending,
      running: q.running,
      failed: q.failed,
      oldestPendingSec: q.oldestPendingSec,
    })),
  };
}

function normalizeOps(raw: unknown): Partial<Record<OpsSource, IngestOpsState>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw badRequest("ops must be an object.");
  const out: Partial<Record<OpsSource, IngestOpsState>> = {};
  for (const src of OPS_SOURCES) {
    const v = raw[src];
    if (v === undefined) continue;
    if (!isRecord(v)) throw badRequest(`ops.${src} must be an object.`);
    let summary: OpsSummary | null = null;
    if (v.summary !== undefined && v.summary !== null) {
      summary = sanitizeOpsSummary(src, v.summary);
    }
    const problem = typeof v.problem === "string" ? redactText(cleanText(v.problem, 400)) : null;
    out[src] = {
      configured: Boolean(v.configured),
      summary,
      problem: problem || null,
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function extractClientAtMs(body: Record<string, unknown>): number | null {
  if (body.atMs !== undefined) {
    if (typeof body.atMs !== "number" || !Number.isFinite(body.atMs)) {
      throw badRequest("atMs must be a finite unix timestamp in milliseconds.");
    }
    return Math.floor(body.atMs);
  }
  if (body.at !== undefined) {
    if (typeof body.at !== "string" || Number.isNaN(Date.parse(body.at))) {
      throw badRequest("at must be a valid ISO timestamp.");
    }
    return Date.parse(body.at);
  }
  return null;
}

export function parseIngestSnapshot(body: unknown, now = nowMs()): IngestSnapshot {
  if (!isRecord(body)) throw badRequest("Heartbeat payload must be a JSON object.");
  if (!Array.isArray(body.probes)) throw badRequest("probes must be an array.");

  const clientAtMs = extractClientAtMs(body);
  if (clientAtMs !== null && Math.abs(now - clientAtMs) > REPLAY_WINDOW_MS) {
    throw badRequest("Heartbeat atMs is more than 5 minutes from server time.");
  }

  const rawCollector = cleanText(body.collectorId, 64);
  const collectorId = rawCollector && SAFE_ID_RE.test(rawCollector) ? rawCollector : rawCollector ? rawCollector.replace(/[^\w.-]/g, "_").slice(0, 64) || "office" : "office";

  const slicedProbes = body.probes.slice(0, MAX_PROBES_PER_HEARTBEAT);
  if (!hasMaxDepth(slicedProbes, 4)) {
    throw badRequest("probes contains unexpectedly deep nesting.");
  }
  const probes = slicedProbes
    .map((p) => normalizeProbe(p, now))
    .filter((p): p is ProbeResult => p !== null);

  const systems = normalizeSystems(body.systems, probes, now);

  const rawLogs = body.logs !== undefined ? body.logs : body.recentLogs;
  if (rawLogs !== undefined && !Array.isArray(rawLogs)) {
    throw badRequest("logs must be an array.");
  }
  const logs = (Array.isArray(rawLogs) ? rawLogs : [])
    .slice(0, MAX_LOGS_PER_HEARTBEAT)
    .map((l, idx) => normalizeLog(l, now, idx))
    .filter((l): l is LogEntry => l !== null);

  const ops = normalizeOps(body.ops);

  return {
    collectorId,
    atMs: now,
    receivedAtMs: now,
    probes,
    systems,
    logs,
    ...(ops ? { ops } : {}),
  };
}

export async function ingestHeartbeat(req: Request, now = nowMs()) {
  const ip = clientIp(req);
  checkAndCountIngestIp(ip, now);

  // Check Content-Length and auth headers BEFORE reading the request stream.
  checkContentLengthHeader(req.headers, MAX_INGEST_BODY_BYTES);
  const secret = process.env.INGEST_SECRET?.trim() ?? "";
  let headerAuth: { rawTs: string; tsMs: number; sigHex: string };
  try {
    headerAuth = parseHeaderAuth(req.headers, secret, now);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) penalizeIngestIp(ip, now);
    throw err;
  }

  const rawBody = await readBodyWithLimit(req, MAX_INGEST_BODY_BYTES);
  try {
    verifyIngestSignature(rawBody, req.headers, secret, now);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) penalizeIngestIp(ip, now);
    throw err;
  }

  const sec = securityState();
  pruneSeenSignatures(sec.seenSignatures, now);
  const seenExp = sec.seenSignatures.get(headerAuth.sigHex);
  if (seenExp !== undefined && seenExp > now) {
    throw conflict("Duplicate heartbeat signature (replay rejected).");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw badRequest("The request body must be valid JSON.");
  }

  const snapshot = parseIngestSnapshot(parsed, now);
  const clientAtMs = isRecord(parsed) ? extractClientAtMs(parsed) : null;

  const prevTime = sec.lastCollectorTimes.get(snapshot.collectorId);
  if (prevTime) {
    if (headerAuth.tsMs <= prevTime.tsMs || (clientAtMs !== null && prevTime.clientAtMs !== null && clientAtMs <= prevTime.clientAtMs)) {
      throw conflict("Heartbeat timestamp must be newer than the last accepted heartbeat for this collector.");
    }
  }

  sec.seenSignatures.set(headerAuth.sigHex, headerAuth.tsMs + REPLAY_WINDOW_MS);
  if (sec.lastCollectorTimes.size >= MAX_COLLECTORS && !sec.lastCollectorTimes.has(snapshot.collectorId)) {
    const oldestKey = sec.lastCollectorTimes.keys().next().value;
    if (oldestKey !== undefined) sec.lastCollectorTimes.delete(oldestKey);
  }
  sec.lastCollectorTimes.set(snapshot.collectorId, { tsMs: headerAuth.tsMs, clientAtMs });

  const result = await storage().ingest.saveHeartbeat(snapshot);

  return {
    ok: true,
    collectorId: snapshot.collectorId,
    atMs: result.atMs,
    receivedAtMs: result.receivedAtMs,
    probesCount: snapshot.probes.length,
    systemsCount: Object.keys(snapshot.systems).length,
    logsInserted: result.logsInserted,
  };
}
