// Pulls GET /owner/ops/summary from each configured backend (every 30 s from monitor.ts in local mode).
// Backed by StorageBackend (SQLite or Postgres).
import { SYSTEM_LABEL } from "@/types/people";
import { noteRefusal, pausedFor } from "../backoff";
import { NotConnected, ownerConfig, ownerEnvSet } from "../ownerApi";
import { storage } from "../storage";
import { ruleThresholds } from "../thresholds";
import { nowMs, previousDate } from "../time";
import { fetchSummary } from "./client";
import { OPS_SOURCES, type OpsSource, type OpsSummary } from "./types";

const SNAPSHOT_KEEP_DAYS = 2;
const DAILY_KEEP_DAYS = 400;
const REPLAY_GAP_MS = 120_000; // a snapshot further than this before a moment does not describe it

export interface OpsState {
  source: OpsSource;
  configured: boolean;
  triedAt: number | null; // last pull attempt
  okAt: number | null; // last good pull
  error: string | null; // why the last pull failed (or why the backend is not connected)
  summary: OpsSummary | null; // the last good answer; check okAt before trusting it
}

const g = globalThis as typeof globalThis & { __sentryOps?: Partial<Record<OpsSource, OpsState>> };
const cache = () => (g.__sentryOps ??= {});

/** For tests: forget the in-memory cache (the database stays). */
export function resetOpsCache(): void {
  g.__sentryOps = {};
}

/** The state from the database, for a process that just started (nothing pulled yet). */
async function loadState(source: OpsSource): Promise<OpsState> {
  const s = await storage().ops.loadOpsState(source);
  return { source, configured: true, ...s };
}

/** What Sentry knows about one backend right now. */
export async function opsState(source: OpsSource): Promise<OpsState> {
  if (!ownerEnvSet(source)) {
    const c = ownerConfig(source);
    return {
      source,
      configured: false,
      triedAt: null,
      okAt: null,
      error: c instanceof NotConnected ? c.message : `${SYSTEM_LABEL[source]} is not connected.`,
      summary: null,
    };
  }
  const hit = cache()[source];
  if (hit) return hit;
  const loaded = await loadState(source);
  cache()[source] = loaded;
  return loaded;
}

/** The summary only while it is fresh (pulled within opsStaleSec); null otherwise. */
export async function freshSummary(source: OpsSource, now = nowMs()): Promise<OpsSummary | null> {
  const [s, levels] = await Promise.all([opsState(source), ruleThresholds()]);
  if (!s.summary || s.okAt === null) return null;
  return now - s.okAt <= levels.opsStaleSec * 1000 ? s.summary : null;
}

/** Why the summary of a backend cannot be used right now, or null when it can. */
export async function opsProblem(source: OpsSource, now = nowMs()): Promise<string | null> {
  const s = await opsState(source);
  if (!s.configured) return s.error;
  if (await freshSummary(source, now)) return null;
  if (s.error) return s.error;
  if (s.okAt === null) return `Sentry has not read ${SYSTEM_LABEL[source]}'s ops status yet.`;
  return `No ops status from ${SYSTEM_LABEL[source]} for ${Math.round((now - s.okAt) / 1000)} s.`;
}

/** One pull from one backend. Never throws: a failure is stored and kept in the state. */
export async function pullOps(source: OpsSource, fetchImpl?: typeof fetch, now = nowMs()): Promise<OpsState> {
  const prev = await opsState(source);
  if (!prev.configured) return prev;
  // After a refused key or a rate limit, wait before asking again (backoff.ts)
  const pause = pausedFor(source, now);
  if (pause) return failed(source, prev, now, pause.reason);
  try {
    const summary = await fetchSummary(source, { fetchImpl });
    await storage().ops.recordPullSuccess(source, now, summary);
    // The day turned over: read yesterday's final numbers once, so its report is complete
    const before = prev.summary?.date;
    if (before && summary.date && before !== summary.date && before === previousDate(summary.date)) {
      try {
        const last = await fetchSummary(source, { date: before, fetchImpl });
        await storage().ops.storeDailySummary(source, last, now, false);
      } catch (e) {
        console.error(`[ops] ${SYSTEM_LABEL[source]}: could not read the final summary of ${before}: ${(e as Error).message}`);
      }
    }
    const next: OpsState = { source, configured: true, triedAt: now, okAt: now, error: null, summary };
    cache()[source] = next;
    return next;
  } catch (e) {
    const paused = noteRefusal(source, e, now);
    const error = paused ? pausedFor(source, now)!.reason : e instanceof Error ? e.message.slice(0, 300) : "The ops summary could not be read.";
    return failed(source, prev, now, error);
  }
}

/** A failed (or skipped) pull: kept in memory and, if the database lets us, in the snapshots. */
async function failed(source: OpsSource, prev: OpsState, now: number, error: string): Promise<OpsState> {
  try {
    await storage().ops.recordPullFailure(source, now, error);
  } catch (e) {
    console.error(`[ops] ${SYSTEM_LABEL[source]}: could not store the failed pull: ${(e as Error).message}`);
  }
  const next: OpsState = { ...prev, triedAt: now, error: error.slice(0, 400) };
  cache()[source] = next;
  return next;
}

/** Pulls every configured backend; one failing never stops the others (or the probe round after). */
export async function pullAllOps(fetchImpl?: typeof fetch): Promise<void> {
  const results = await Promise.allSettled(OPS_SOURCES.filter(ownerEnvSet).map((s) => pullOps(s, fetchImpl)));
  for (const r of results) if (r.status === "rejected") console.error(`[ops] pull failed: ${(r.reason as Error)?.message ?? r.reason}`);
}

export function pruneOps(now = nowMs()): Promise<void> {
  return storage().ops.pruneOps(now - SNAPSHOT_KEEP_DAYS * 86_400_000, now - DAILY_KEEP_DAYS * 86_400_000);
}

// ─── History ────────────────────────────────────────────────────────────────

export interface Snapshot {
  atMs: number;
  summary: OpsSummary | null;
  error: string | null;
}

/** The snapshot that describes moment t: the newest one at or before t, if it is recent enough. */
export async function snapshotAt(source: OpsSource, t: number): Promise<Snapshot | null> {
  const row = await storage().ops.snapshotAt(source, t);
  if (!row || t - (row.untilMs ?? row.atMs) > REPLAY_GAP_MS) return null;
  return { atMs: row.atMs, summary: row.body, error: row.ok ? null : row.error };
}

/** Good snapshots in [fromMs, toMs], oldest first. */
export function snapshotsBetween(source: OpsSource, fromMs: number, toMs: number): Promise<{ atMs: number; summary: OpsSummary }[]> {
  return storage().ops.snapshotsBetween(source, fromMs, toMs);
}

/** The earliest stored snapshot at or after fromMs (any backend), or null. */
export function firstSnapshotSince(fromMs: number): Promise<number | null> {
  return storage().ops.firstSnapshotSince(fromMs);
}

/** The final (latest) summary Sentry stored for a day. */
export function dailySummary(source: OpsSource, date: string): Promise<OpsSummary | null> {
  return storage().ops.dailySummary(source, date);
}

/** When the stored summary of a day was pulled (epoch ms), or null. */
export function dailyAt(source: OpsSource, date: string): Promise<number | null> {
  return storage().ops.dailyAt(source, date);
}

/** The longest-stuck stories seen during a day, slowest first. */
export async function dailySlowest(source: OpsSource, date: string): Promise<{ slug: string; minutes: number; stage: string }[]> {
  const map = await storage().ops.dailySlowest(source, date);
  if (!map) return [];
  return Object.entries(map)
    .map(([slug, v]) => ({ slug, minutes: v.minutes, stage: v.stage }))
    .sort((a, b) => b.minutes - a.minutes);
}

/** Days with a stored summary from any backend. */
export function opsDates(): Promise<string[]> {
  return storage().ops.opsDates();
}
