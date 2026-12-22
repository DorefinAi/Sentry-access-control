// Thresholds the team can move, kept in memory and persisted via StorageBackend
// (thresholds.local.json by default, or PostgreSQL when STORAGE=postgres):
import { badRequest, notFound } from "./http";
import { addNotification } from "./notifications";
import { storage } from "./storage";
import { recordAction } from "./store";
import { nowIso } from "./time";
import { isRecord } from "./validate";

export type GaugeId = "stuck" | "queue" | "uptime" | "to-feed" | "octopus-lag";

export interface GaugeSpec {
  label: string;
  unit: string;
  max: number;
  direction: "up" | "down"; // up = higher is worse
  warnAt: number;
  dangerAt: number;
}

export const GAUGE_SPECS: Record<GaugeId, GaugeSpec> = {
  stuck: { label: "Stuck stories", unit: "stories", max: 20, direction: "up", warnAt: 1, dangerAt: 5 },
  queue: { label: "Queue depth", unit: "jobs", max: 30, direction: "up", warnAt: 10, dangerAt: 25 },
  uptime: { label: "Uptime 24h", unit: "%", max: 100, direction: "down", warnAt: 99.5, dangerAt: 99 },
  "to-feed": { label: "Median time to feed", unit: "min", max: 30, direction: "up", warnAt: 15, dangerAt: 25 },
  "octopus-lag": { label: "Octopus last poll", unit: "s", max: 300, direction: "up", warnAt: 120, dangerAt: 300 },
};

export const GAUGE_IDS = Object.keys(GAUGE_SPECS) as GaugeId[];

/** Detection levels (detect/rules.ts). Times in seconds or minutes as named; hours are IST. */
export interface RuleLevels {
  heartbeatWarnSec: number; // a process silent this long is a warning
  heartbeatDownSec: number; // ... and this long is down (critical)
  heartbeatGoneSec: number; // ... and this long is "gone" (a retired process): unknown, no alert
  errorSpikeWindowMin: number; // errors are counted over this window
  errorSpikeMin: number; // at least this many errors in the window
  errorSpikeFactor: number; // and this many times the normal rate (last 24 h)
  errorRepeatCount: number; // the same error this many times...
  errorRepeatWindowMin: number; // ...within this many minutes
  noIntakeMinutes: number; // no story in for this long during working hours
  workStartHour: number; // working hours, IST
  workEndHour: number;
  backupMaxHours: number; // the newest backup may be this old
  quietOctopusMin: number; // in working hours, a check whose last success is older than this is "gone quiet"
  quietWhatsappMin: number;
  quietOutlookMin: number;
  quietShareMin: number;
  stuckMinMinutes: number; // Sentry's own floor on top of the backends' stuck limits (0 = take theirs)
  autoIncidentMinutes: number; // a critical alert open this long opens an incident
  opsStaleSec: number; // an ops summary older than this is not used
  cpuWarnPct: number; // this PC: 5 min average processor use
  memWarnPct: number;
  diskWarnPct: number; // how full a disk may be
  diskDownPct: number;
  gpuWarnC: number; // graphics card temperature
  gpuDownC: number;
}

export const RULE_DEFAULTS: RuleLevels = {
  heartbeatWarnSec: 90,
  heartbeatDownSec: 300,
  heartbeatGoneSec: 3600,
  errorSpikeWindowMin: 10,
  errorSpikeMin: 5,
  errorSpikeFactor: 3,
  errorRepeatCount: 5,
  errorRepeatWindowMin: 30,
  noIntakeMinutes: 60,
  workStartHour: 8,
  workEndHour: 23,
  backupMaxHours: 26,
  quietOctopusMin: 15,
  quietWhatsappMin: 120,
  quietOutlookMin: 60,
  quietShareMin: 60,
  stuckMinMinutes: 0,
  autoIncidentMinutes: 5,
  opsStaleSec: 120,
  cpuWarnPct: 90,
  memWarnPct: 90,
  diskWarnPct: 85,
  diskDownPct: 95,
  gpuWarnC: 83,
  gpuDownC: 90,
};

const RULE_LIMITS: Record<keyof RuleLevels, [number, number]> = {
  heartbeatWarnSec: [10, 3600],
  heartbeatDownSec: [10, 86_400],
  heartbeatGoneSec: [60, 30 * 86_400],
  errorSpikeWindowMin: [1, 120],
  errorSpikeMin: [1, 100_000],
  errorSpikeFactor: [1, 1000],
  errorRepeatCount: [2, 100_000],
  errorRepeatWindowMin: [1, 1440],
  noIntakeMinutes: [5, 1440],
  workStartHour: [0, 23],
  workEndHour: [1, 24],
  backupMaxHours: [1, 24 * 30],
  quietOctopusMin: [1, 1440],
  quietWhatsappMin: [1, 1440],
  quietOutlookMin: [1, 1440],
  quietShareMin: [1, 1440],
  stuckMinMinutes: [0, 1440],
  autoIncidentMinutes: [0, 1440],
  opsStaleSec: [30, 3600],
  cpuWarnPct: [10, 100],
  memWarnPct: [10, 100],
  diskWarnPct: [10, 100],
  diskDownPct: [10, 100],
  gpuWarnC: [30, 110],
  gpuDownC: [30, 110],
};

type Levels = Record<GaugeId, { warnAt: number; dangerAt: number }>;
interface Saved {
  levels: Levels;
  rules: RuleLevels;
  file: string;
}
const g = globalThis as typeof globalThis & { __sentryThresholds?: Saved; __sentryRuleOverrides?: Partial<RuleLevels> };

function valid(id: GaugeId, warnAt: number, dangerAt: number): string | null {
  const { max, direction } = GAUGE_SPECS[id];
  const inRange = (n: number) => Number.isFinite(n) && n >= 0 && n <= max;
  if (!inRange(warnAt) || !inRange(dangerAt)) return `warnAt and dangerAt must be between 0 and ${max}.`;
  if (direction === "up" && !(warnAt < dangerAt)) return "warnAt must be below dangerAt (higher is worse on this gauge).";
  if (direction === "down" && !(warnAt > dangerAt)) return "warnAt must be above dangerAt (lower is worse on this gauge).";
  return null;
}

async function load(): Promise<Saved> {
  const tStore = storage().thresholds;
  const file = tStore.filePath();
  if (g.__sentryThresholds?.file === file && storage().kind !== "postgres") return g.__sentryThresholds;
  const levels = Object.fromEntries(GAUGE_IDS.map((id) => [id, { warnAt: GAUGE_SPECS[id].warnAt, dangerAt: GAUGE_SPECS[id].dangerAt }])) as Levels;
  const rules: RuleLevels = { ...RULE_DEFAULTS };
  const { raw, readable } = await tStore.loadRaw();
  if (raw) {
    for (const id of GAUGE_IDS) {
      const s = raw[id];
      if (isRecord(s) && typeof s.warnAt === "number" && typeof s.dangerAt === "number" && !valid(id, s.warnAt, s.dangerAt)) levels[id] = { warnAt: s.warnAt, dangerAt: s.dangerAt };
    }
    const r = isRecord(raw.rules) ? raw.rules : {};
    for (const k of Object.keys(RULE_DEFAULTS) as (keyof RuleLevels)[]) {
      const v = r[k];
      const [lo, hi] = RULE_LIMITS[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi) rules[k] = v;
    }
    if (rules.heartbeatDownSec <= rules.heartbeatWarnSec) rules.heartbeatDownSec = Math.max(RULE_DEFAULTS.heartbeatDownSec, rules.heartbeatWarnSec + 1);
    if (rules.heartbeatGoneSec <= rules.heartbeatDownSec) rules.heartbeatGoneSec = Math.max(RULE_DEFAULTS.heartbeatGoneSec, rules.heartbeatDownSec + 1);
    if (rules.workEndHour <= rules.workStartHour) Object.assign(rules, { workStartHour: RULE_DEFAULTS.workStartHour, workEndHour: RULE_DEFAULTS.workEndHour });
  }
  if (g.__sentryRuleOverrides) Object.assign(rules, g.__sentryRuleOverrides);
  const saved = (g.__sentryThresholds = { levels, rules, file });
  // Write the rule defaults into storage once, so the team can see and change them there
  const missing = !raw || !isRecord(raw.rules) || Object.keys(RULE_DEFAULTS).some((k) => !(k in (raw!.rules as Record<string, unknown>)));
  if (readable && missing && !g.__sentryRuleOverrides) {
    try {
      await save(saved);
    } catch (e) {
      console.error(`[thresholds] could not write thresholds: ${(e as Error).message}`);
    }
  }
  return saved;
}

export async function thresholds(): Promise<Levels> {
  return (await load()).levels;
}

export async function ruleThresholds(): Promise<RuleLevels> {
  return (await load()).rules;
}

/** For tests: forget what was loaded, so the next read comes from storage (or the defaults). */
export function resetThresholds(rules?: Partial<RuleLevels>): void {
  g.__sentryThresholds = undefined;
  g.__sentryRuleOverrides = rules;
}

export function isGaugeId(id: string): id is GaugeId {
  return (GAUGE_IDS as string[]).includes(id);
}

export async function parseThresholdPatch(id: string, body: unknown): Promise<{ warnAt: number; dangerAt: number }> {
  if (!isGaugeId(id)) throw notFound(`There is no gauge called "${id}". Gauges: ${GAUGE_IDS.join(", ")}.`);
  if (!isRecord(body)) throw badRequest('Send {"warnAt": 85} and/or {"dangerAt": 95}.');
  for (const k of ["warnAt", "dangerAt"] as const) {
    if (body[k] !== undefined && typeof body[k] !== "number") throw badRequest(`${k} must be a number.`);
  }
  if (body.warnAt === undefined && body.dangerAt === undefined) throw badRequest("Nothing to change. Send warnAt and/or dangerAt.");
  const cur = (await thresholds())[id];
  const next = { warnAt: (body.warnAt as number | undefined) ?? cur.warnAt, dangerAt: (body.dangerAt as number | undefined) ?? cur.dangerAt };
  const problem = valid(id, next.warnAt, next.dangerAt);
  if (problem) throw badRequest(problem);
  return next;
}

function save(s: Saved): Promise<void> {
  const body = JSON.stringify({ ...s.levels, rules: s.rules }, null, 2) + "\n";
  return storage().thresholds.saveRaw(s.file, body);
}

const fmt = (id: GaugeId, n: number) => `${n}${GAUGE_SPECS[id].unit === "%" ? "%" : ` ${GAUGE_SPECS[id].unit}`}`;

export async function setThreshold(id: GaugeId, next: { warnAt: number; dangerAt: number }, actor: string): Promise<void> {
  const s = await load();
  const before = s.levels[id];
  await save({ ...s, levels: { ...s.levels, [id]: next } });
  s.levels[id] = next;

  const at = nowIso();
  const changes = [
    before.warnAt !== next.warnAt ? `${GAUGE_SPECS[id].label} warning to ${fmt(id, next.warnAt)}` : null,
    before.dangerAt !== next.dangerAt ? `${GAUGE_SPECS[id].label} danger to ${fmt(id, next.dangerAt)}` : null,
  ].filter(Boolean);
  if (changes.length) {
    const text = `${actor} set ${changes.join(" and ")}`;
    await recordAction({ at, user: actor, kind: "settings", text });
    await addNotification({ at, kind: "team_change", severity: "info", title: text, body: "Gauge threshold changed", evidence: [] });
  }
}
