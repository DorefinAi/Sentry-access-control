// Health over time. Each probe round (every 30 s) records one sample per system and one for the
// whole stack. Samples are stored run-length encoded in health_spans via StorageBackend.
import type { Health, Outage } from "@/types/control";
import { storage } from "../storage";
import { HEALTH_SPAN_GAP_MS } from "../storage/shared";
import { ist, istDate, nowMs } from "../time";

export const SPAN_GAP_MS = HEALTH_SPAN_GAP_MS;
const KEEP_DAYS = 35;
const DAY = 86_400_000;

export interface Span {
  id: number;
  target: string;
  health: Health;
  reason: string | null;
  fromMs: number;
  toMs: number;
}

/** Records one sample: stretches the open span, or starts a new one when the health changed. */
export function recordHealth(target: string, health: Health, reason: string, at = nowMs()): Promise<void> {
  return storage().health.recordHealth(target, health, reason, at);
}

export function spansBetween(target: string, fromMs: number, toMs: number): Promise<Span[]> {
  return storage().health.spansBetween(target, fromMs, toMs);
}

export interface Uptime {
  pct: number | null; // percent of the watched time that was up (ok or warn); null when nothing was watched
  watchedPct: number; // how much of the window Sentry watched at all
}

/** Uptime over [fromMs, toMs], with how much of it was watched: 100% of ten minutes is not a good day. */
export async function uptimeOver(target: string, fromMs: number, toMs: number): Promise<Uptime> {
  let up = 0;
  let down = 0;
  for (const s of await spansBetween(target, fromMs, toMs)) {
    const len = Math.max(0, Math.min(s.toMs, toMs) - Math.max(s.fromMs, fromMs));
    if (s.health === "ok" || s.health === "warn") up += len;
    else if (s.health === "down") down += len;
  }
  if (up + down === 0) return { pct: null, watchedPct: 0 };
  return { pct: Math.round((up / (up + down)) * 10_000) / 100, watchedPct: Math.min(100, Math.round(((up + down) / (toMs - fromMs)) * 1000) / 10) };
}

export async function uptimePct(target: string, fromMs: number, toMs: number): Promise<number | null> {
  return (await uptimeOver(target, fromMs, toMs)).pct;
}

/** The health recorded at moment t, if Sentry was watching then. */
export function healthAt(target: string, t: number): Promise<{ health: Health; reason: string | null } | null> {
  return storage().health.healthAt(target, t);
}

/** Down stretches in a window, joined when they touch; `to` is null while still down at the end. */
export async function outages(target: string, fromMs: number, toMs: number): Promise<Outage[]> {
  const out: (Outage & { fromMs: number; toMs: number })[] = [];
  const spans = await spansBetween(target, fromMs, toMs);
  for (const s of spans) {
    if (s.health !== "down") continue;
    const prev = out.at(-1);
    if (prev && s.fromMs - prev.toMs <= SPAN_GAP_MS) {
      prev.toMs = s.toMs;
      continue;
    }
    out.push({ from: ist(s.fromMs), to: null, reason: s.reason ?? "down", fromMs: s.fromMs, toMs: s.toMs });
  }
  const last = spans.at(-1);
  return out.map((o) => {
    const ongoing = !!last && last.health === "down" && o.toMs === last.toMs && toMs - o.toMs <= SPAN_GAP_MS;
    return { from: o.from, to: ongoing ? null : ist(o.toMs), reason: o.reason };
  });
}

export interface Streak {
  known: boolean; // false: Sentry has no samples for this target in the window
  upSince: string;
  streakSec: number;
  longestStreakSec: number;
  lastOutage: Outage | null;
}

/** A longer hole than this between samples means Sentry was off: nobody can say the target stayed up. */
const UNWATCHED_MS = 15 * 60_000;

/** The current up streak at t, the longest in the last 30 days, and the last outage. Streaks never cross a time Sentry was off. */
export async function streakAt(target: string, t: number): Promise<Streak> {
  const from = t - 30 * DAY;
  const spans = await spansBetween(target, from, t);
  if (!spans.length) return { known: false, upSince: ist(t), streakSec: 0, longestStreakSec: 0, lastOutage: null };
  const lastOutage = (await outages(target, from, t)).at(-1) ?? null;
  let start: number | null = null; // of the streak being walked
  let end = 0;
  let longest = 0;
  for (const s of spans) {
    const a = Math.max(s.fromMs, from);
    if (start !== null && (s.health === "down" || a - end > UNWATCHED_MS)) {
      longest = Math.max(longest, end - start);
      start = null;
    }
    if (s.health !== "down") start ??= a;
    end = Math.min(s.toMs, t);
  }
  if (start === null) return { known: true, upSince: ist(t), streakSec: 0, longestStreakSec: Math.round(longest / 1000), lastOutage };
  if (t - end <= UNWATCHED_MS) end = t;
  return { known: true, upSince: ist(start), streakSec: Math.round((end - start) / 1000), longestStreakSec: Math.round(Math.max(longest, end - start) / 1000), lastOutage };
}

/** The earliest sample at or after fromMs (any target), or null. */
export function firstSampleSince(fromMs: number): Promise<number | null> {
  return storage().health.firstSampleSince(fromMs);
}

/** IST days on which Sentry recorded any health sample. */
export async function healthDates(): Promise<string[]> {
  const rows = await storage().health.stackSpanBounds();
  const dates = new Set<string>();
  for (const r of rows) {
    // Every IST day the span touches (a long healthy stretch covers several days)
    for (let t = r.fromMs; t <= r.toMs; t += DAY) dates.add(istDate(t));
    dates.add(istDate(r.toMs));
  }
  return [...dates].sort().reverse();
}

export function pruneHealth(now = nowMs()): Promise<void> {
  return storage().health.pruneHealth(now - KEEP_DAYS * DAY);
}
