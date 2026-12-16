// The watch loop, started once per process by instrumentation.ts:
// - every 30 s: pull each backend's ops summary (ops/pull.ts), run the health probes
//   (probes/probes.ts) and record one health sample per system and for the stack (probes/health.ts);
// - every 60 s: run the detection rules (detect/engine.ts);
// - every hour: prune old snapshots, health history, and resolved alerts / incidents over 180 days;
//   every 5 min: refresh the git history.
// The latest probe round is kept in memory for the screens.
import type { SystemId } from "@/types/control";
import { pruneAlerts } from "./alerts";
import { pruneIncidents } from "./incidents";
import { refreshChanges } from "./changes";
import { runDetection, type DetectResult } from "./detect/engine";
import type { DetectContext } from "./detect/rules";
import { errorCounts, repeatedErrors } from "./logs";
import { freshSummary, opsProblem, opsState, pruneOps, pullAllOps, snapshotAt } from "./ops/pull";
import { OPS_SOURCES, type OpsSource } from "./ops/types";
import { db } from "./db";
import { pruneHealth, recordHealth } from "./probes/health";
import { backendOf, composeSystems, defaultProbeDeps, runProbes, stackHealth, type ProbeDeps, type ProbeResult, type SystemHealth } from "./probes/probes";
import { storage, type IngestSnapshot } from "./storage";
import { ruleThresholds } from "./thresholds";
import { nowMs } from "./time";

const TICK_MS = 30_000;
export const DEFAULT_INGEST_STALE_SECONDS = 90;

export function ingestStaleMs(): number {
  const raw = Number(process.env.INGEST_STALE_SECONDS);
  const sec = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_INGEST_STALE_SECONDS;
  return sec * 1000;
}

export type SentryMode = "local" | "web";

/** "web" reads ingested snapshots from storage; "local" (default) runs local probes & ops pulls. */
export function sentryMode(): SentryMode {
  return process.env.SENTRY_MODE?.trim().toLowerCase() === "web" ? "web" : "local";
}

export function resetMonitorState(): void {
  g.__sentryMonitor = undefined;
}

interface MonitorState {
  timer: ReturnType<typeof setInterval> | null;
  running: Promise<void> | null;
  ticks: number;
  probeAt: number | null;
  probes: ProbeResult[];
  systems: Record<SystemId, SystemHealth> | null;
  lastDetect: DetectResult | null;
  lastPrune: number;
  lastChanges: number;
}

const g = globalThis as typeof globalThis & { __sentryMonitor?: MonitorState };
const state = (): MonitorState =>
  (g.__sentryMonitor ??= { timer: null, running: null, ticks: 0, probeAt: null, probes: [], systems: null, lastDetect: null, lastPrune: 0, lastChanges: 0 });

type WebSnapshotView =
  | { kind: "missing"; reason: string; systems: Record<SystemId, SystemHealth> }
  | { kind: "stale"; snap: IngestSnapshot; silentSec: number; reason: string; systems: Record<SystemId, SystemHealth> }
  | { kind: "fresh"; snap: IngestSnapshot };

function webSnapshot(now = nowMs()): WebSnapshotView {
  const snap = storage().ingest.latestHeartbeat();
  if (!snap) {
    const reason = "No heartbeat received yet";
    return { kind: "missing", reason, systems: composeSystems([], () => reason) };
  }
  const ageMs = Math.max(0, now - snap.receivedAtMs);
  if (ageMs > ingestStaleMs()) {
    const silentSec = Math.max(1, Math.round(ageMs / 1000));
    const reason = `Office collector silent for ${silentSec} s`;
    return { kind: "stale", snap, silentSec, reason, systems: composeSystems([], () => reason) };
  }
  return { kind: "fresh", snap };
}

/** Why a system has no probe data: its backend's problem, or Socia's phase for X. */
export function noDataReason(id: SystemId, now = nowMs()): string {
  if (sentryMode() === "web") {
    const w = webSnapshot(now);
    if (w.kind === "missing" || w.kind === "stale") return w.reason;
  }
  if (id === "x") {
    const phase = freshSummary("socia", now)?.phase;
    if (phase === 1) return "Phase 1: posts are marked on X by hand, so there is nothing to watch";
    return "Socia does not report an X check";
  }
  if (id === "postgres") return "Neither backend could be asked about its database";
  const source = backendOf(id);
  if (source) return opsProblem(source, now) ?? "No check reported for it yet";
  return "Not measured yet";
}

/** The latest probe round (null before the first one has run). */
export function latestProbes(now = nowMs()): { at: number | null; probes: ProbeResult[]; systems: Record<SystemId, SystemHealth> | null } {
  if (sentryMode() === "web") {
    const w = webSnapshot(now);
    if (w.kind === "missing") return { at: null, probes: [], systems: w.systems };
    if (w.kind === "stale") return { at: w.snap.receivedAtMs, probes: [], systems: w.systems };
    return { at: w.snap.receivedAtMs, probes: w.snap.probes, systems: w.snap.systems };
  }
  const s = state();
  return { at: s.probeAt, probes: s.probes, systems: s.systems };
}

/** One probe round: probes → system health → health samples (or read latest ingested snapshot in web mode). */
export async function probeRound(deps: ProbeDeps = defaultProbeDeps()): Promise<Record<SystemId, SystemHealth>> {
  if (sentryMode() === "web") {
    const w = webSnapshot(deps.now);
    if (w.kind === "missing") {
      Object.assign(state(), { probeAt: null, probes: [], systems: w.systems });
      return w.systems;
    }
    if (w.kind === "stale") {
      Object.assign(state(), { probeAt: w.snap.receivedAtMs, probes: [], systems: w.systems });
      return w.systems;
    }
    Object.assign(state(), { probeAt: w.snap.receivedAtMs, probes: w.snap.probes, systems: w.snap.systems });
    return w.snap.systems;
  }
  const results = await runProbes(deps);
  const systems = composeSystems(results, (id) => noDataReason(id, deps.now));
  for (const [id, h] of Object.entries(systems)) recordHealth(id, h.health, h.reason, deps.now);
  const stack = stackHealth(systems);
  recordHealth("stack", stack.health, stack.reason, deps.now);
  Object.assign(state(), { probeAt: deps.now, probes: results, systems });
  return systems;
}

const LOG_STALE_MS = 45_000; // about 2 log sync intervals (15 s) plus slack

/** Configured backends whose last good log pull is older than LOG_STALE_MS. */
export function staleLogSources(now = nowMs()): Set<OpsSource> {
  const out = new Set<OpsSource>();
  for (const src of OPS_SOURCES) {
    if (!opsState(src).configured) continue;
    const row = db().prepare("SELECT last_ok_ms FROM log_sources WHERE source = ?").get(src) as { last_ok_ms: number | null } | undefined;
    if (!row?.last_ok_ms || now - row.last_ok_ms > LOG_STALE_MS) out.add(src);
  }
  return out;
}

export function opsFromSnapshot(snap: IngestSnapshot | null, now: number): DetectContext["ops"] {
  const staleMs = ruleThresholds().opsStaleSec * 1000;
  const ingestMaxMs = ingestStaleMs();
  const ageMs = snap ? Math.max(0, now - snap.receivedAtMs) : 0;
  const collectorSilent = !!snap && ageMs > ingestMaxMs;
  const silentSec = collectorSilent ? Math.max(1, Math.round(ageMs / 1000)) : 0;
  return Object.fromEntries(
    OPS_SOURCES.map((src) => {
      if (!snap) return [src, { configured: false, summary: null, problem: "No heartbeat received yet" }];
      const entry = snap.ops?.[src];
      if (!entry) return [src, { configured: false, summary: null, problem: null }];
      if (collectorSilent) {
        return [src, { configured: entry.configured, summary: null, problem: `Office collector silent for ${silentSec} s` }];
      }
      const fresh = entry.summary && ageMs <= staleMs ? entry.summary : null;
      const problem = fresh ? null : entry.problem ?? (entry.summary ? `Office heartbeat is ${Math.round(ageMs / 1000)} s old.` : null);
      return [src, { configured: entry.configured, summary: fresh, problem }];
    }),
  ) as DetectContext["ops"];
}

/** The detection rules' view of now. */
export function detectionContext(now = nowMs()): DetectContext {
  if (sentryMode() === "web") {
    const w = webSnapshot(now);
    if (w.kind === "missing") {
      return {
        now,
        levels: ruleThresholds(),
        probes: [],
        systems: w.systems,
        ops: opsFromSnapshot(null, now),
        errorCounts: () => [],
        repeatedErrors: () => [],
        logsStale: new Set(OPS_SOURCES),
        storiesInAt: () => null,
        collectorSilent: null,
      };
    }
    if (w.kind === "stale") {
      return {
        now,
        levels: ruleThresholds(),
        probes: [],
        systems: w.systems,
        ops: opsFromSnapshot(w.snap, now),
        errorCounts: () => [],
        repeatedErrors: () => [],
        logsStale: new Set(OPS_SOURCES),
        storiesInAt: (t) => {
          const stored = snapshotAt("samvadia", t);
          return stored?.summary ? stored.summary.flow.storiesIn : null;
        },
        collectorSilent: { collectorId: w.snap.collectorId, silentSec: w.silentSec },
      };
    }
    return {
      now,
      levels: ruleThresholds(),
      probes: w.snap.probes,
      systems: w.snap.systems,
      ops: opsFromSnapshot(w.snap, now),
      errorCounts,
      repeatedErrors: (from, to, min) => repeatedErrors(from, to, min),
      logsStale: new Set<OpsSource>(),
      storiesInAt: (t) => {
        const stored = snapshotAt("samvadia", t);
        return stored?.summary ? stored.summary.flow.storiesIn : null;
      },
      collectorSilent: null,
    };
  }
  const s = state();
  const ops = Object.fromEntries(OPS_SOURCES.map((src) => [src, { configured: opsState(src).configured, summary: freshSummary(src, now), problem: opsProblem(src, now) }])) as DetectContext["ops"];
  return {
    now,
    levels: ruleThresholds(),
    probes: s.probes,
    systems: s.systems ?? composeSystems([], (id) => noDataReason(id, now)),
    ops,
    errorCounts,
    repeatedErrors: (from, to, min) => repeatedErrors(from, to, min), // every group: detection needs them all
    logsStale: staleLogSources(now),
    storiesInAt: (t) => {
      const snap = snapshotAt("samvadia", t);
      return snap?.summary ? snap.summary.flow.storiesIn : null;
    },
  };
}

async function tick(): Promise<void> {
  const s = state();
  s.ticks++;
  if (sentryMode() === "web") {
    const latest = latestProbes();
    Object.assign(s, { probeAt: latest.at, probes: latest.probes, systems: latest.systems });
  } else {
    await pullAllOps();
    await probeRound();
  }
  // Detection every second round (60 s), once a probe round has given it something to look at
  if (s.ticks % 2 === 1) s.lastDetect = runDetection(detectionContext());
  const now = nowMs();
  if (now - s.lastPrune > 3_600_000) {
    s.lastPrune = now;
    pruneOps(now);
    pruneHealth(now);
    pruneAlerts(now); // resolved alerts and incidents are kept 180 days
    pruneIncidents(now);
  }
  if (now - s.lastChanges > 300_000) {
    s.lastChanges = now;
    void refreshChanges().catch((e) => console.error(`[changes] reading git history failed: ${(e as Error).message}`));
  }
}

/** One full round now; overlapping calls share the round in progress. */
export function monitorOnce(): Promise<void> {
  const s = state();
  if (s.running) return s.running;
  s.running = tick()
    .catch((e) => console.error(`[monitor] round failed: ${e instanceof Error ? e.message : e}`))
    .finally(() => {
      s.running = null;
    });
  return s.running;
}

/** Starts the 30 s loop once per process (instrumentation.ts). */
export function startMonitor(): void {
  const s = state();
  if (s.timer) return;
  s.timer = setInterval(() => void monitorOnce(), TICK_MS);
  s.timer.unref?.();
  void monitorOnce();
}
