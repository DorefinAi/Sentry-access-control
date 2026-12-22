// This PC, the server everything runs on: processor, memory, disks, graphics card, and whether
// Windows went down unexpectedly. Every probe round (30 s) takes one light reading: Node's own os and
// statfs calls plus one read-only nvidia-smi query. Nothing here changes the machine.
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import os from "node:os";
import type { Health } from "@/types/control";
import type { ProbeResult } from "../probes/probes";
import type { RuleLevels } from "../thresholds";
import { hhmm, istDate } from "../time";
import { storage } from "../storage";

const GB = 1024 ** 3;
const CPU_KEEP_MS = 5 * 60_000; // the processor is judged on its 5 minute average, not on one busy moment
export const RESTART_ALERT_MS = 24 * 3_600_000;

export interface CpuTimes {
  at: number;
  busy: number;
  total: number;
}

export interface GpuReading {
  name: string;
  tempC: number | null;
  utilPct: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  powerW: number | null;
  powerLimitW: number | null;
}

export interface HostReading {
  cpuPct: number | null; // average since the oldest kept reading; null on the first round
  cpuMinutes: number;
  memUsedPct: number;
  memFreeGb: number;
  memTotalGb: number;
  disks: { drive: string; usedPct: number; freeGb: number }[];
  gpu: GpuReading | null;
  uptimeSec: number;
  crashedAt: number | null; // the last unexpected shutdown Windows recorded
}

export type HostLevels = Pick<RuleLevels, "cpuWarnPct" | "memWarnPct" | "diskWarnPct" | "diskDownPct" | "gpuWarnC" | "gpuDownC">;

// ─── Pure pieces ────────────────────────────────────────────────────────────

export function cpuPercent(from: CpuTimes, to: CpuTimes): number | null {
  const total = to.total - from.total;
  if (total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round(((to.busy - from.busy) / total) * 100)));
}

/** One line of nvidia-smi csv (noheader, nounits). "[N/A]" and the like become null. */
export function parseGpu(line: string): GpuReading | null {
  const cells = line.split(",").map((c) => c.trim());
  if (cells.length < 7) return null;
  const num = (s: string) => (s !== "" && Number.isFinite(Number(s)) ? Number(s) : null);
  return { name: cells[0], tempC: num(cells[1]), utilPct: num(cells[2]), memUsedMb: num(cells[3]), memTotalMb: num(cells[4]), powerW: num(cells[5]), powerLimitW: num(cells[6]) };
}

const uptimeText = (sec: number) => (sec >= 172_800 ? `${Math.floor(sec / 86_400)} days` : sec >= 7200 ? `${Math.floor(sec / 3600)} h` : `${Math.floor(sec / 60)} min`);

export function hostProbes(r: HostReading, levels: HostLevels, now: number): ProbeResult[] {
  const out: ProbeResult[] = [];
  const add = (target: string, label: string, health: Health, reason: string, value: number | null) =>
    out.push({ target: `host:${target}`, label, health, reason, systems: ["server"], value, at: now });

  if (r.cpuPct === null) add("cpu", "Processor", "unknown", "Processor: measuring, ready in 30 s", null);
  else add("cpu", "Processor", r.cpuMinutes >= 4 && r.cpuPct >= levels.cpuWarnPct ? "warn" : "ok", `Processor ${r.cpuPct}% busy (last ${Math.max(1, Math.round(r.cpuMinutes))} min)`, r.cpuPct);

  add("memory", "Memory", r.memUsedPct >= levels.memWarnPct ? "warn" : "ok", `Memory ${r.memUsedPct}% used, ${r.memFreeGb} GB of ${r.memTotalGb} GB free`, r.memUsedPct);

  for (const d of r.disks) {
    const health: Health = d.usedPct >= levels.diskDownPct ? "down" : d.usedPct >= levels.diskWarnPct ? "warn" : "ok";
    add(`disk:${d.drive}`, `Disk ${d.drive}`, health, `Disk ${d.drive} ${d.usedPct}% full, ${d.freeGb} GB free`, d.usedPct);
  }

  if (!r.gpu || r.gpu.tempC === null) add("gpu", "Graphics card", "unknown", "Graphics card could not be read", null);
  else {
    const { tempC, utilPct, memUsedMb, memTotalMb, powerW, powerLimitW } = r.gpu;
    const parts = [`Graphics card ${tempC} °C`];
    if (utilPct !== null) parts.push(`${utilPct}% busy`);
    if (memUsedMb !== null && memTotalMb !== null) parts.push(`memory ${Math.round(memUsedMb / 102.4) / 10} of ${Math.round(memTotalMb / 102.4) / 10} GB`);
    if (powerW !== null) parts.push(`${Math.round(powerW)} W${powerLimitW !== null ? ` of ${Math.round(powerLimitW)} W` : ""}`);
    add("gpu", "Graphics card", tempC >= levels.gpuDownC ? "down" : tempC >= levels.gpuWarnC ? "warn" : "ok", parts.join(", "), tempC);
  }

  const crashed = r.crashedAt !== null && now - r.crashedAt < RESTART_ALERT_MS;
  add(
    "restart",
    "Windows",
    crashed ? "warn" : "ok",
    crashed ? `Windows shut down unexpectedly; it came back at ${hhmm(r.crashedAt!)} on ${istDate(r.crashedAt!)}` : `Windows running for ${uptimeText(r.uptimeSec)}`,
    r.uptimeSec,
  );
  return out;
}

// ─── Reading the machine ────────────────────────────────────────────────────

const g = globalThis as typeof globalThis & { __sentryCpu?: CpuTimes[] };

function cpuTimes(now: number): CpuTimes {
  let busy = 0;
  let total = 0;
  for (const { times: t } of os.cpus()) {
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    total += all;
    busy += all - t.idle;
  }
  return { at: now, busy, total };
}

function readGpu(): Promise<GpuReading | null> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw,power.limit", "--format=csv,noheader,nounits"],
      { timeout: 5_000, windowsHide: true },
      (err, stdout) => resolve(err ? null : parseGpu(String(stdout).split(/\r?\n/)[0] ?? "")),
    );
  });
}

const drives = () => (process.env.SENTRY_DISKS?.trim() || "C:,D:,E:").split(",").map((d) => d.trim().toUpperCase()).filter((d) => /^[A-Z]:$/.test(d));

async function readDisk(drive: string): Promise<HostReading["disks"][number] | null> {
  try {
    const s = await statfs(`${drive}\\`);
    const total = s.blocks * s.bsize;
    if (!total) return null;
    const free = s.bavail * s.bsize;
    return { drive, usedPct: Math.round(((total - free) / total) * 100), freeGb: Math.round(free / GB) };
  } catch {
    return null; // a drive this PC does not have
  }
}

/** When Windows last recorded an unexpected shutdown (stored by hostLogs.ts), or null. */
async function lastCrash(now: number): Promise<number | null> {
  const page = await storage().logs.queryLogs({ system: ["server"], level: ["error"], q: "[unexpected shutdown]", fromMs: now - RESTART_ALERT_MS, limit: 1 });
  const at = page.entries[0]?.at;
  return at ? Date.parse(at) : null;
}

export async function readHost(now: number): Promise<HostReading> {
  const kept = (g.__sentryCpu ??= []);
  const cur = cpuTimes(now);
  while (kept.length > 1 && now - kept[0].at > CPU_KEEP_MS) kept.shift();
  const oldest = kept[0] ?? null;
  kept.push(cur);
  const [gpu, disks, crashedAt] = await Promise.all([readGpu(), Promise.all(drives().map(readDisk)), lastCrash(now).catch(() => null)]);
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  return {
    cpuPct: oldest ? cpuPercent(oldest, cur) : null,
    cpuMinutes: oldest ? (now - oldest.at) / 60_000 : 0,
    memUsedPct: Math.round(((totalMem - freeMem) / totalMem) * 100),
    memFreeGb: Math.round(freeMem / GB),
    memTotalGb: Math.round(totalMem / GB),
    disks: disks.filter((d) => d !== null),
    gpu,
    uptimeSec: Math.round(os.uptime()),
    crashedAt,
  };
}

