// The mission-control readouts, all from stored history: telemetry from ops snapshots and the logs
// table, streaks and uptime from health samples, gauges from the moment's ops summaries.
import type { Gauge, Health, OverviewRange, StackUptime, System, TelemetryPoint, UptimeStreak } from "@/types/control";
import { errorsPerBucket } from "./logs";
import type { Moment } from "./moment";
import { stuckTotal } from "./ops/stuck";
import { streakAt, uptimeOver, uptimePct } from "./probes/health";
import { storage } from "./storage";
import { GAUGE_SPECS, thresholds, type GaugeId } from "./thresholds";
import { dayStartMs, ist, istDate } from "./time";

const MIN = 60_000;
const DAY = 86_400_000;
const BUCKET_MS = 10 * MIN;
const NEAR_MS = 2 * MIN; // a snapshot this close before a bucket edge stands for that edge

interface SnapPoint {
  atMs: number;
  untilMs: number; // the same answer was seen until then
  storiesIn: number | null;
  octopusOkAt: string | null;
}

/** Samvadia's snapshots of one day, reduced to the two numbers telemetry needs. */
function samvadiaPoints(fromMs: number, toMs: number): Promise<SnapPoint[]> {
  return storage().ops.samvadiaPoints(fromMs, toMs);
}

/** Activity buckets for the selected range ("1h", "24h", or "7d") up to the moment. */
export async function telemetry(m: Moment, range: OverviewRange = "24h"): Promise<TelemetryPoint[]> {
  if (range === "7d") {
    const bucketMs = 6 * 3_600_000; // 6-hour buckets across 7 days (28 points)
    const start = m.atMs - 7 * DAY;
    const end = m.atMs;
    const [points, errors] = await Promise.all([samvadiaPoints(start, end), errorsPerBucket(start, end + 1, bucketMs)]);
    const buckets = Math.max(1, Math.ceil((end - start + 1) / bucketMs));
    const polls = new Set(points.map((p) => p.octopusOkAt).filter((x): x is string => !!x).map((x) => Date.parse(x)).filter((t) => t >= start && t <= end));
    return Array.from({ length: buckets }, (_, b) => {
      const from = start + b * bucketMs;
      const to = from + bucketMs;
      const inBucket = points.filter((p) => p.atMs >= from && p.atMs < to && p.storiesIn !== null);
      const storiesIn = inBucket.length >= 2 ? Math.max(0, (inBucket.at(-1)!.storiesIn ?? 0) - (inBucket[0].storiesIn ?? 0)) : 0;
      let feedPolls = 0;
      for (const t of polls) if (t >= from && t < to) feedPolls++;
      return { at: ist(from), storiesIn, errors: errors[b] ?? 0, feedPolls };
    });
  }

  const date = istDate(m.atMs);
  const start = dayStartMs(date);
  const end = m.atMs;
  const [points, errors] = await Promise.all([samvadiaPoints(start, end), errorsPerBucket(start, end + 1, BUCKET_MS)]);
  const valueAt = (t: number): number | null => {
    if (t <= start) return 0;
    let best: SnapPoint | null = null;
    for (const p of points) {
      if (p.atMs > t) break;
      best = p;
    }
    return best && t - best.untilMs <= NEAR_MS ? best.storiesIn : null;
  };
  const buckets = Math.max(1, Math.ceil((end - start + 1) / BUCKET_MS));
  const polls = new Set(points.map((p) => p.octopusOkAt).filter((x): x is string => !!x).map((x) => Date.parse(x)).filter((t) => t >= start && t <= end));

  const stories: (number | null)[] = [];
  for (let b = 0; b < buckets; b++) {
    const v0 = valueAt(start + b * BUCKET_MS);
    const v1 = valueAt(Math.min(start + (b + 1) * BUCKET_MS, end));
    stories.push(v0 !== null && v1 !== null ? Math.max(0, v1 - v0) : null);
  }
  // Hours Sentry did not watch fully: the backend's hourly count, shown in the hour's first bucket
  const hourly = m.ops.samvadia.summary && m.ops.samvadia.summary.date === date ? m.ops.samvadia.summary.hourly : null;
  for (let h = 0; h < 24; h++) {
    const idx = Array.from({ length: 6 }, (_, k) => h * 6 + k).filter((i) => i < buckets);
    if (!idx.length || !idx.some((i) => stories[i] === null)) continue;
    idx.forEach((i, k) => (stories[i] = k === 0 ? (hourly?.[h]?.storiesIn ?? 0) : 0));
  }

  const all = Array.from({ length: buckets }, (_, b) => {
    const from = start + b * BUCKET_MS;
    const to = from + BUCKET_MS;
    let feedPolls = 0;
    for (const t of polls) if (t >= from && t < to) feedPolls++;
    return { at: ist(from), storiesIn: stories[b] ?? 0, errors: errors[b] ?? 0, feedPolls };
  });

  if (range === "1h") {
    const cutoff = m.atMs - 3_600_000;
    const recent = all.filter((p) => Date.parse(p.at) + BUCKET_MS > cutoff);
    return recent.length ? recent : all.slice(-6);
  }
  return all;
}

export async function streaks(m: Moment, systems: System[]): Promise<UptimeStreak[]> {
  const items = await Promise.all(
    systems.map(async (sys): Promise<UptimeStreak | null> => {
      const s = await streakAt(sys.id, m.atMs);
      if (!s.known) return null; // never watched: no streak to show
      return {
        system: sys.id,
        name: sys.name,
        health: sys.health,
        upSince: s.upSince,
        streakSec: s.streakSec,
        longestStreakSec: s.longestStreakSec,
        uptimePct7d: await uptimePct(sys.id, m.atMs - 7 * DAY, m.atMs),
        lastOutage: s.lastOutage,
      };
    }),
  );
  return items.filter((x): x is UptimeStreak => x !== null).sort((a, b) => b.streakSec - a.streakSec);
}

export async function stackUptime(m: Moment): Promise<StackUptime> {
  const [s, day, week] = await Promise.all([
    streakAt("stack", m.atMs),
    uptimeOver("stack", m.atMs - DAY, m.atMs),
    uptimeOver("stack", m.atMs - 7 * DAY, m.atMs),
  ]);
  return {
    upSince: s.upSince,
    streakSec: s.streakSec,
    longestStreakSec: s.longestStreakSec,
    uptimePct24h: day.pct,
    uptimePct7d: week.pct,
    watchedPct24h: day.watchedPct,
    watchedPct7d: week.watchedPct,
    lastOutage: s.lastOutage,
  };
}

function level(value: number | null, warnAt: number, dangerAt: number, direction: "up" | "down"): Health {
  if (value === null) return "unknown";
  if (direction === "down") return value <= dangerAt ? "down" : value <= warnAt ? "warn" : "ok";
  return value >= dangerAt ? "down" : value >= warnAt ? "warn" : "ok";
}

// One dial from its spec and the team's current thresholds. A null value shows "–" and unknown.
function dial(
  id: GaugeId,
  value: number | null,
  display: string,
  hint: string,
  levels: Record<GaugeId, { warnAt: number; dangerAt: number }>,
  live?: Gauge["live"],
): Gauge {
  const spec = GAUGE_SPECS[id];
  const { warnAt, dangerAt } = levels[id];
  return {
    id,
    label: spec.label,
    value: value ?? 0,
    max: spec.max,
    unit: spec.unit,
    display: value === null ? "–" : display,
    health: level(value, warnAt, dangerAt, spec.direction),
    warnAt,
    dangerAt,
    direction: spec.direction,
    hint,
    ...(live ? { live } : {}),
  };
}

export async function gauges(m: Moment, uptime: StackUptime): Promise<Gauge[]> {
  const sam = m.ops.samvadia.summary;
  const soc = m.ops.socia.summary;
  const anyOps = !!sam || !!soc;

  const totals = [stuckTotal(sam, m.atMs), stuckTotal(soc, m.atMs)];
  const stuck = anyOps ? totals[0].count + totals[1].count : null;
  const about = totals.some((x) => x.about) ? "About " : "";
  const queues = [...(sam?.queues ?? []), ...(soc?.queues ?? [])];
  const pending = anyOps ? queues.reduce((n, q) => n + q.pending, 0) : null;
  const levels = await thresholds();
  const upKnown = uptime.uptimePct24h !== null;
  const watched = uptime.watchedPct24h < 99 ? ` Sentry watched ${uptime.watchedPct24h}% of the time.` : "";
  const median = sam ? sam.flow.medianMinutesToFeed : null;
  const octopus = sam?.checks.find((c) => c.id === "octopus");
  const lag = octopus?.lastOkAt ? Math.max(0, Math.round((m.atMs - Date.parse(octopus.lastOkAt)) / 1000)) : null;
  const { warnAt: lagWarn } = levels["octopus-lag"];
  // On the live board the lag keeps counting up from the last poll until the next refresh
  const lagLive = !m.replay && octopus?.lastOkAt ? { since: octopus.lastOkAt, ratePerSec: 1, cap: GAUGE_SPECS["octopus-lag"].max } : undefined;
  const why = (src: string | null) => src ?? "No data";

  return [
    dial("stuck", stuck, String(stuck), stuck === null ? why(m.ops.samvadia.problem ?? m.ops.socia.problem) : stuck ? `${about}${stuck} ${stuck === 1 ? "story waits" : "stories wait"} past the stage limit` : "Nothing stuck", levels),
    dial("queue", pending, String(pending), pending === null ? why(m.ops.samvadia.problem) : `${pending} ${pending === 1 ? "job" : "jobs"} pending in the job queues`, levels),
    dial(
      "uptime",
      upKnown ? uptime.uptimePct24h : null,
      `${uptime.uptimePct24h}%`,
      !upKnown ? "No health history yet" : `${uptime.lastOutage ? `Last outage: ${uptime.lastOutage.reason}` : "No outage seen in the last 24 h"}${watched && "."}${watched}`,
      levels,
    ),
    dial("to-feed", median, `${median} min`, sam ? `${sam.flow.inFeed} stories in the feed today` : why(m.ops.samvadia.problem), levels),
    dial("octopus-lag", lag, `${lag} s`, lag === null ? (sam ? "Samvadia has not seen Octopus fetch the feed" : why(m.ops.samvadia.problem)) : lag >= lagWarn ? "Octopus is not fetching the feed" : "Octopus fetches the feed", levels, lagLive),
  ];
}
