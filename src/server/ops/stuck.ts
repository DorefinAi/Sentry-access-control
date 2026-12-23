// How many stories are really stuck at each stage. A backend lists at most 50 stuck items; contract 1.2
// adds the true number per stage. For a backend that does not send it yet, a full list is topped up from
// the stage's own waiting count, and marked "about".
import type { OpsStuck, OpsSummary } from "./types";

const LIST_MAX = 50;
/** The backends' stuck limits, minutes (contract 1.2); only used to read an older backend's full list. */
const LIMIT_MIN: Record<string, number> = { intake: 10, desk: 30, ftp: 15, feed: 10, octopus: 30, ingest: 10, convert: 10, compose: 10, render: 10, operator: 60 };

export interface StageStuck {
  stage: string;
  count: number;
  about: boolean; // true: worked out from the waiting count, so it can be a little high
  oldestMin: number;
  items: OpsStuck[]; // the listed ones, oldest first; can be empty when another stage filled the list
}

/** Every stage with something stuck, in the order the backend lists them. minMinutes: Sentry's own floor. */
export function stuckByStage(s: OpsSummary | null, now: number, minMinutes = 0): StageStuck[] {
  if (!s) return [];
  const listed = new Map<string, OpsStuck[]>();
  for (const x of s.stuck) listed.set(x.stage, [...(listed.get(x.stage) ?? []), x]);
  const full = s.stuck.length >= LIST_MAX;
  const out: StageStuck[] = [];
  for (const stage of new Set([...listed.keys(), ...s.stages.map((x) => x.id)])) {
    const all = listed.get(stage) ?? [];
    const items = all.filter((x) => x.minutes >= minMinutes).sort((a, b) => b.minutes - a.minutes);
    const st = s.stages.find((x) => x.id === stage);
    const waitedMin = st?.oldestWaitingAt ? Math.floor((now - Date.parse(st.oldestWaitingAt)) / 60_000) : 0;
    let count = items.length;
    let about = false;
    // With a floor of our own, items cut from the list may be under it: the total is only an upper bound then
    const cutByFloor = items.length < all.length;
    if (!cutByFloor && st?.stuck !== undefined) {
      if (st.stuck > count && (all.length || waitedMin >= minMinutes)) {
        count = st.stuck;
        about = minMinutes > 0;
      }
    } else if (!cutByFloor && full && st && st.waiting > count && waitedMin > (LIMIT_MIN[stage] ?? Infinity) && waitedMin >= minMinutes) {
      count = st.waiting;
      about = st.waiting > 1;
    }
    if (count) out.push({ stage, count, about, oldestMin: Math.max(waitedMin && !items.length ? waitedMin : 0, items[0]?.minutes ?? 0), items });
  }
  return out;
}

/** The whole backend's stuck count. */
export function stuckTotal(s: OpsSummary | null, now: number): { count: number; about: boolean } {
  const stages = stuckByStage(s, now);
  return { count: stages.reduce((n, x) => n + x.count, 0), about: stages.some((x) => x.about) };
}

/** "41 min", "23 h", "57 days". */
export function waited(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} days`;
}
