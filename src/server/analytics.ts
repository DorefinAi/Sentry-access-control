// The Analytics page: Samvadia's GET /owner/ops/analytics plus the response times Sentry's own checks
// already measure every 30 s (nothing is asked again for them). An answer is kept for a minute, so
// several open pages cost Samvadia one read.
import type { Analytics, AnalyticsSpeed } from "@/types/analytics";
import { badRequest } from "./http";
import { recentTimes } from "./monitor";
import { fetchAnalytics } from "./ops/client";
import { dayStartMs, istDate, nowMs, todayIst } from "./time";
import { dateParam } from "./validate";

/** Figures start on this day. */
export const FIRST_DAY = "2026-12-18";
const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
const DAY = 86_400_000;
const KEEP_MS = 60_000;
const KEEP_MAX = 20;

const SPEED: { target: string; label: string }[] = [
  { target: "http:samvadia-api", label: "Samvadia server, on this PC" },
  { target: "http:public:samvadia-api", label: "Samvadia server, through the internet" },
  { target: "http:assignment-desk", label: "Desk page, on this PC" },
  { target: "http:public:samvadia-desk", label: "Desk page, through the internet" },
];

type Answer = Omit<Analytics, "speed" | "firstDay">;
const g = globalThis as typeof globalThis & { __sentryAnalytics?: Map<string, { at: number; answer: Promise<Answer> }> };

/** The asked range, checked: from the first complete day, at most a year, never past today. */
export function analyticsRange(from: string | null, to: string | null): { from: string; to: string } {
  const today = todayIst();
  const end = dateParam(to, today);
  if (end > today) throw badRequest("The last day cannot be after today.");
  if (end < FIRST_DAY) throw badRequest(`Figures start on ${FIRST_DAY}.`);
  const earliest = istDate(dayStartMs(end) - (DEFAULT_DAYS - 1) * DAY);
  const start = dateParam(from, earliest > FIRST_DAY ? earliest : FIRST_DAY);
  if (start < FIRST_DAY) throw badRequest(`Figures start on ${FIRST_DAY}.`);
  if (start > end) throw badRequest("The first day must not be after the last day.");
  if ((dayStartMs(end) - dayStartMs(start)) / DAY >= MAX_DAYS) throw badRequest("Choose at most one year.");
  return { from: start, to: end };
}

export function speedRows(): AnalyticsSpeed[] {
  return SPEED.map(({ target, label }) => {
    const all = recentTimes(target);
    const ms = all.filter((v): v is number => v !== null).sort((a, b) => a - b);
    return { id: target, label, middleMs: ms.length ? ms[Math.floor(ms.length / 2)] : null, slowestMs: ms.at(-1) ?? null, checks: ms.length, failed: all.length - ms.length };
  });
}

export async function getAnalytics(range: { from: string; to: string }, fetchImpl?: typeof fetch): Promise<Analytics> {
  const kept = (g.__sentryAnalytics ??= new Map());
  const now = nowMs();
  // Today is part of the key: at midnight the "today" columns change
  const key = `${range.from}|${range.to}|${todayIst()}`;
  let hit = kept.get(key);
  if (!hit || now - hit.at >= KEEP_MS) {
    for (const [k, v] of kept) if (now - v.at >= KEEP_MS || kept.size >= KEEP_MAX) kept.delete(k);
    hit = { at: now, answer: fetchAnalytics(range.from, range.to, fetchImpl) };
    kept.set(key, hit);
    const mine = hit;
    // A failure is not kept: the next request asks again
    mine.answer.catch(() => {
      if (kept.get(key) === mine) kept.delete(key);
    });
  }
  return { ...(await hit.answer), firstDay: FIRST_DAY, speed: speedRows() };
}
