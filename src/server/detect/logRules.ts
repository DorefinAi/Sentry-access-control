// Alerts for failures the apps only write to their logs: each entry names the line to look for and how
// long after the last one the alert stays open.
import type { Severity, SystemId } from "@/types/control";
import { systemName } from "../catalog";
import { waited } from "../ops/stuck";
import { hhmm } from "../time";
import type { LogMatch, Rule } from "./rules";

const HOUR = 3_600_000;
/** Cloudflare deletes a reporter's file this long after it arrived (cloudflare/media-edge). */
const R2_KEEP_HOURS = 7 * 24;

interface Watch {
  id: string;
  systems: SystemId[]; // whose lines to search; the first one is shown on the alert
  text: string;
  hours: number; // the lines come hourly at most: a little over two hours means "still true"
  severity: (m: LogMatch) => Severity;
  title: (m: LogMatch) => string;
  meaning: string;
  check: string[];
  fix: string[];
}

const hoursWaited = (m: LogMatch) => Math.round(Number(/has waited ([\d.]+) hours/.exec(m.last?.message ?? "")?.[1] ?? 0));

const WATCHES: Watch[] = [
  {
    id: "file-waiting",
    systems: ["samvadia-api", "samvadia-worker"],
    text: "in Cloudflare without reaching the drive",
    hours: 3,
    severity: (m) => (hoursWaited(m) >= R2_KEEP_HOURS - 48 ? "critical" : "warning"),
    title: (m) => `A reporter's file has waited ${waited(hoursWaited(m) * 60)} in Cloudflare and has not reached the drive`,
    meaning: "A reporter sent a photo or video through the portal and Samvadia has not saved it to the newsroom drive. Cloudflare deletes files 7 days after they arrive, so it can be lost.",
    check: ["Search Logs for \"media edge\": the lines around it say why the file is not taken.", "Is its story in Samvadia, and not merged or held?", "Can Samvadia write to the drive?"],
    fix: ["Fix what the log names; Samvadia then collects the file by itself.", "Close to 7 days: ask the reporter to send it again."],
  },
  {
    id: "files-without-story",
    systems: ["samvadia-api", "samvadia-worker"],
    text: "wait in Cloudflare for stories not in the office yet",
    hours: 3,
    severity: () => "warning",
    title: () => "Reporters' files are waiting for stories that have not reached the office",
    meaning: "Files from the reporter portal are at Cloudflare, but the stories they belong to have not been collected. Cloudflare deletes files after 7 days.",
    check: ["Is the reporter portal up (Systems)?", "Is Samvadia's portal pull on and working? Search Logs for \"portal\"."],
    fix: ["Turn the portal pull on or fix it; the files follow by themselves."],
  },
  {
    id: "send-failed",
    systems: ["website-push"],
    text: "story send failed; not retried",
    hours: 12,
    severity: () => "warning",
    title: (m) => `${m.n} ${m.n === 1 ? "story" : "stories"} did not reach the website in the last 12 h`,
    meaning: "Website Push tried each of these stories several times and gave up. They are not on the website, and it will not try them again by itself.",
    check: ["Is the website answering?", "Open the log lines: do they say timeout, or was the story refused?", "Is the internet connection slow?"],
    fix: ["Post the missing stories to the website by hand, or have them sent again.", "The alert clears 12 h after the last failure."],
  },
];

export const logWatch: Rule = async (ctx, blind = () => undefined) => {
  if (!ctx.logLines) {
    blind();
    return [];
  }
  const out = [];
  for (const w of WATCHES) {
    const m = await ctx.logLines(w.systems, w.text, ctx.now - w.hours * HOUR);
    if (!m.n || !m.last) continue;
    out.push({
      ruleId: "log-watch",
      target: `${w.systems[0]}:${w.id}`,
      severity: w.severity(m),
      title: w.title(m),
      systems: [w.systems[0]],
      evidence: [
        { kind: "log" as const, id: m.last.id, label: `Last line, ${hhmm(m.last.at)}` },
        { kind: "system" as const, id: w.systems[0], label: systemName(w.systems[0]) },
      ],
      runbook: { meaning: w.meaning, checkFirst: w.check, fix: w.fix },
    });
  }
  return out;
};
