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

/** Percent of watched time in [fromMs, toMs] that was up (ok or warn); null when nothing was watched. */
export async function uptimePct(target: string, fromMs: number, toMs: number): Promise<number | null> {
  let up = 0;
  let down = 0;
  for (const s of await spansBetween(target, fromMs, toMs)) {
    const len = Math.max(0, Math.min(s.toMs, toMs) - Math.max(s.fromMs, fromMs));
    if (s.health === "ok" || s.health === "warn") up += len;
    else if (s.health === "down") down += len;
  }
  if (up + down === 0) return null;
  return Math.round((up / (up + down)) * 10_000) / 100;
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

/** The current up streak at t, the longest in the last 30 days, and the last outage. */
export async function streakAt(target: string, t: number): Promise<Streak> {
  const from = t - 30 * DAY;
  const spans = await spansBetween(target, from, t);
  if (!spans.length) return { known: false, upSince: ist(t), streakSec: 0, longestStreakSec: 0, lastOutage: null };
  const downs = await outages(target, from, t);
  const firstKnown = Math.max(spans[0].fromMs, from);
  const last = downs.at(-1) ?? null;
  if (last && last.to === null) {
    return { known: true, upSince: ist(t), streakSec: 0, longestStreakSec: longest(downs, firstKnown, 0), lastOutage: last };
  }
  const upSinceMs = last ? Date.parse(last.to!) : firstKnown;
  const streakSec = Math.max(0, Math.round((t - upSinceMs) / 1000));
  return { known: true, upSince: ist(upSinceMs), streakSec, longestStreakSec: longest(downs, firstKnown, streakSec), lastOutage: last };
}

function longest(downs: Outage[], firstKnown: number, current: number): number {
  let best = current;
  let prevEnd = firstKnown;
  for (const d of downs) {
    best = Math.max(best, Math.round((Date.parse(d.from) - prevEnd) / 1000));
    if (d.to) prevEnd = Date.parse(d.to);
  }
  return best;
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
