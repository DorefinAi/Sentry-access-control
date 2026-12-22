// Alerts about this PC itself, from the "host:" probes (host/host.ts).
import type { ProbeResult } from "../probes/probes";
import type { RuleLevels } from "../thresholds";
import type { Finding, Rule } from "./rules";

type Help = { meaning: (l: RuleLevels) => string; check: string[]; fix: string[] };

const HELP: Record<string, Help> = {
  cpu: {
    meaning: (l) => `The processor has averaged over ${l.cpuWarnPct}% for 5 min. Everything on this PC gets slower.`,
    check: ["Open Task Manager and sort by CPU.", "Is a video conversion, training run or backup in progress?"],
    fix: ["Let the heavy job finish, or stop it if it should not be running."],
  },
  memory: {
    meaning: (l) => `Memory use is over ${l.memWarnPct}%. Windows starts using the disk instead and programs may be stopped.`,
    check: ["Open Task Manager and sort by Memory.", "Is a program growing all the time?"],
    fix: ["Close what is not needed, or restart the program that keeps growing."],
  },
  disk: {
    meaning: (l) => `A disk is over ${l.diskWarnPct}% full (critical at ${l.diskDownPct}%). When it is full, the database, uploads and backups stop.`,
    check: ["Which folder grew? Look at logs, media previews and D:\\pg-backups first."],
    fix: ["Move or remove old files that are safe to remove.", "Never delete database files by hand."],
  },
  gpu: {
    meaning: (l) => `The graphics card is over ${l.gpuWarnC} °C (critical at ${l.gpuDownC} °C). This PC has shut down under heavy graphics load before.`,
    check: ["Is training or video work running?", "Is the card's power limit still set (task SamvadiaGpuLimit, 300 W)?", "Are the fans turning and the air vents clear?"],
    fix: ["Pause the heavy job and let the card cool down.", "Set the power limit again if it was lost."],
  },
  restart: {
    meaning: () => "Windows recorded a shutdown nobody asked for: a power cut, overheating, or a crash. This alert clears 24 h after it.",
    check: ["Open Logs, system This PC, around that time.", "Was there a power cut?", "Was the graphics card under heavy load?"],
    fix: ["Check that Samvadia, Socia and both tunnels came back (Overview).", "If it keeps happening, check the power supply and cooling."],
  },
  logs: {
    meaning: () => "Sentry cannot read one of the server's logs, so errors in it would go unseen.",
    check: ["Read the reason on the This PC page."],
    fix: ["Fix the path or permission it names; the alert clears at the next good read."],
  },
};

export const hostHealth: Rule = (ctx, blind = () => undefined) => {
  const out: Finding[] = [];
  for (const p of ctx.probes as ProbeResult[]) {
    if (!p.target.startsWith("host:")) continue;
    // Could not be read this round: an open alert stays as it is
    if (p.health === "unknown") blind(p.target === "host:reading" ? undefined : p.target);
    if (p.health !== "warn" && p.health !== "down") continue;
    const help = HELP[p.target.split(":")[1]];
    if (!help) continue;
    out.push({
      ruleId: "server-health",
      target: p.target,
      severity: p.health === "down" ? "critical" : "warning",
      title: `This PC: ${p.reason}`,
      systems: ["server"],
      evidence: [{ kind: "system", id: "server", label: "This PC (server)" }],
      runbook: { meaning: help.meaning(ctx.levels), checkFirst: help.check, fix: help.fix },
    });
  }
  return out;
};
