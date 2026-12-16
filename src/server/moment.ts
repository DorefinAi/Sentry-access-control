// The inputs for one board: live (the latest pulls and probes, alerts and incidents from the
// database) or a replay of an earlier moment today, rebuilt only from what Sentry stored.
import type { Alert, SystemId } from "@/types/control";
import { SYSTEM_LABEL } from "@/types/people";
import { alertsAt, listAlerts } from "./alerts";
import { SYSTEM_IDS } from "./catalog";
import { badRequest, conflict } from "./http";
import { incidentRecords, incidentsAt, type IncidentRecord } from "./incidents";
import { latestProbes, noDataReason, opsFromSnapshot, sentryMode } from "./monitor";
import { firstSnapshotSince, freshSummary, opsProblem, opsState, snapshotAt } from "./ops/pull";
import { OPS_SOURCES, type OpsSource, type OpsSummary } from "./ops/types";
import { firstSampleSince, healthAt } from "./probes/health";
import { composeSystems, type ProbeResult, type SystemHealth } from "./probes/probes";
import { storage } from "./storage";
import { dayStartMs, hhmm, ist, nowMs, todayIst } from "./time";

export interface OpsView {
  configured: boolean;
  summary: OpsSummary | null; // null when it cannot be used (problem says why)
  problem: string | null;
}

export interface Moment {
  atMs: number;
  at: string; // the moment the data describes
  asOf: string; // what the board says it shows
  replay: boolean;
  alerts: Alert[];
  incidents: IncidentRecord[];
  ops: Record<OpsSource, OpsView>;
  systems: Record<SystemId, SystemHealth>;
  probes: ProbeResult[]; // the live round; empty on a replay (probe details are not stored)
}

export async function liveMoment(now = nowMs()): Promise<Moment> {
  if (sentryMode() === "web") {
    const [snap, latest, alerts, incidents] = await Promise.all([
      storage().ingest.latestHeartbeat(),
      latestProbes(now),
      listAlerts(),
      incidentRecords(),
    ]);
    const ops = await opsFromSnapshot(snap, now);
    const systems = latest.systems ?? composeSystems([], () => "No heartbeat received yet");
    return {
      atMs: now,
      at: ist(now),
      asOf: latest.at !== null ? ist(latest.at) : ist(now),
      replay: false,
      alerts,
      incidents,
      ops,
      systems,
      probes: latest.probes,
    };
  }
  const opsEntries = await Promise.all(
    OPS_SOURCES.map(async (s) => [s, { configured: (await opsState(s)).configured, summary: await freshSummary(s, now), problem: await opsProblem(s, now) }] as const),
  );
  const ops = Object.fromEntries(opsEntries) as Moment["ops"];
  const [latest, alerts, incidents] = await Promise.all([latestProbes(), listAlerts(), incidentRecords()]);
  let systems = latest.systems;
  if (!systems) {
    const [samProb, socProb] = await Promise.all([opsProblem("samvadia", now), opsProblem("socia", now)]);
    const hasProblem = Boolean(samProb || socProb);
    const reasons = new Map<SystemId, string>();
    if (hasProblem) {
      await Promise.all(SYSTEM_IDS.map(async (id) => reasons.set(id, await noDataReason(id, now))));
    }
    systems = composeSystems([], (id) => (hasProblem ? (reasons.get(id) ?? "Not measured yet") : "Waiting for the first probe round"));
  }
  return { atMs: now, at: ist(now), asOf: ist(now), replay: false, alerts, incidents, ops, systems, probes: latest.probes };
}

/** The earliest moment today that stored history covers, or null when there is none. */
export async function replayFrom(now = nowMs()): Promise<string | null> {
  const start = dayStartMs(todayIst());
  const candidates = await Promise.all([firstSnapshotSince(start), firstSampleSince(start)]);
  const firsts = candidates.filter((t): t is number => t !== null && t < now);
  return firsts.length ? ist(Math.min(...firsts)) : null;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

// ?at=11:45 (today, IST) or a full ISO time. Clamped to what stored history covers today .. now.
export async function parseReplayAt(value: string, now = nowMs()): Promise<number> {
  let t: number;
  if (HHMM_RE.test(value)) t = Date.parse(`${todayIst()}T${value.length === 5 ? `${value}:00` : value}+05:30`);
  else if (ISO_RE.test(value)) t = Date.parse(value);
  else throw badRequest("at must be a time today like 11:45, or a full ISO time like 2026-11-20T11:45:00+05:30.");
  if (Number.isNaN(t)) throw badRequest("at is not a real time.");
  const from = await replayFrom(now);
  if (!from) throw conflict("There is no stored history for today yet, so there is nothing to replay.");
  return Math.min(Math.max(t, Date.parse(from)), now);
}

export async function momentAt(t: number): Promise<Moment> {
  const opsEntries = await Promise.all(
    OPS_SOURCES.map(async (s): Promise<[OpsSource, OpsView]> => {
      const configured = (await opsState(s)).configured;
      const snap = await snapshotAt(s, t);
      if (!snap) return [s, { configured, summary: null, problem: `Sentry has no stored ${SYSTEM_LABEL[s]} status for ${hhmm(t)}.` }];
      if (!snap.summary) return [s, { configured, summary: null, problem: `At ${hhmm(snap.atMs)}: ${snap.error ?? "no answer"}` }];
      return [s, { configured, summary: snap.summary, problem: null }];
    }),
  );
  const ops = Object.fromEntries(opsEntries) as Moment["ops"];
  const sysEntries = await Promise.all(
    SYSTEM_IDS.map(async (id): Promise<[SystemId, SystemHealth]> => {
      const h = await healthAt(id, t);
      return [id, h ? { health: h.health, reason: h.reason ?? "", parts: [] } : { health: "unknown", reason: "Sentry was not watching at that moment", parts: [] }];
    }),
  );
  const systems = Object.fromEntries(sysEntries) as Moment["systems"];
  const [alerts, incidents] = await Promise.all([alertsAt(t), incidentsAt(t)]);
  return { atMs: t, at: ist(t), asOf: ist(t), replay: true, alerts, incidents, ops, systems, probes: [] };
}
