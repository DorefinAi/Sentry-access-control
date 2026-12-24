// The Analytics page's server side against a fake Samvadia: the allowed days, reading the answer, the
// one-minute memory and response times. Who may see it: guards.test.ts.
// Run: node --no-warnings --import ./scripts/test-resolve.mjs src/server/analytics.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProbeResult } from "./probes/probes";

const dir = mkdtempSync(path.join(tmpdir(), "sentry-analytics-test-"));
process.chdir(dir);
process.env.SAMVADIA_API_URL = "http://127.0.0.1:8000";
process.env.SAMVADIA_OWNER_KEY = "s".repeat(40);

const load = async <T>(rel: string): Promise<T> => (await import(new URL(rel, import.meta.url).href)) as T;
const analytics = await load<typeof import("./analytics")>("./analytics.ts");
const monitor = await load<typeof import("./monitor")>("./monitor.ts");
const time = await load<typeof import("./time")>("./time.ts");
const { db } = await load<typeof import("./db")>("./db.ts");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
let clock = Date.parse("2026-12-23T16:00:00+05:30");
time.setClockForTests(() => clock);

const body = {
  generatedAt: "2026-12-23T16:00:00+05:30",
  from: "2026-12-18",
  to: "2026-12-23",
  today: "2026-12-23",
  days: [{ date: "2026-12-23", stories: 5, whatsapp: 3, outlook: 2, portal: 0, reporters: 2, unmatched: 1, districtKnown: 4, approved: 1 }, { date: "bad" }],
  districts: [{ name: "Ajmer", stories: 4, today: 4, reporters: 2, approved: 1 }, { name: null, stories: 1, today: 1, reporters: 0, approved: 0 }],
  emptyDistricts: ["Beawar", 7],
  reporters: [{ name: "Sunita", code: "SUNITA", stories: 4, today: 4, daysActive: 1, whatsapp: 3, outlook: 1, portal: 0, withFiles: 2, mostlyFrom: null, phone: "919800000001" }, { code: "X" }],
  silentReporters: ["Quiet One"],
  unmatched: [{ source: "whatsapp", stories: 1, senders: 1, contact: "919800000001" }],
  hours: [{ hour: 9, stories: 6 }],
  fullDays: 5,
  load: { lateJobs: 2, databaseBytes: 1000 },
};
function fake(answers: { status: number; body: unknown }[]) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(new URL(url).pathname + new URL(url).search);
    const a = answers[Math.min(calls.length, answers.length) - 1];
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const RANGE = { from: "2026-12-18", to: "2026-12-23" };

await test("the days: from 18 December, then the last 30, never the future or a wrong order", () => {
  assert.deepEqual(analytics.analyticsRange(null, null), RANGE);
  assert.deepEqual(analytics.analyticsRange("2026-12-20", "2026-12-21"), { from: "2026-12-20", to: "2026-12-21" });
  assert.throws(() => analytics.analyticsRange("2026-12-17", null), /start on 2026-12-18/);
  assert.throws(() => analytics.analyticsRange(null, "2026-12-24"), /after today/);
  assert.throws(() => analytics.analyticsRange("2026-12-22", "2026-12-20"), /must not be after/);
  assert.throws(() => analytics.analyticsRange("nonsense", null), /YYYY-MM-DD/);
  const was = clock;
  clock = Date.parse("2027-03-10T09:00:00+05:30");
  assert.deepEqual(analytics.analyticsRange(null, null), { from: "2027-02-09", to: "2027-03-10" });
  clock = was;
});

await test("the answer is read and checked; bad rows and unknown fields are dropped", async () => {
  const { f, calls } = fake([{ status: 200, body }]);
  const a = await analytics.getAnalytics(RANGE, f);
  assert.deepEqual(calls, ["/owner/ops/analytics?from=2026-12-18&to=2026-12-23"]);
  assert.equal(a.days.length, 1);
  assert.deepEqual(a.emptyDistricts, ["Beawar"]);
  assert.equal(a.reporters.length, 1);
  assert.equal(a.districts[1].name, null);
  assert.equal(a.hours.length, 24);
  assert.equal(a.hours[9].stories, 6);
  assert.ok(!JSON.stringify(a).includes("919800000001"), "no phone number passes");
});

await test("the same days are asked once a minute; a failure is not kept", async () => {
  const { f, calls } = fake([{ status: 200, body }]);
  clock += 60_000;
  await Promise.all([analytics.getAnalytics(RANGE, f), analytics.getAnalytics(RANGE, f)]);
  clock += 59_000;
  await analytics.getAnalytics(RANGE, f);
  assert.equal(calls.length, 1);
  clock += 1_000;
  await analytics.getAnalytics(RANGE, f);
  assert.equal(calls.length, 2);
  clock += 60_000;
  const bad = fake([{ status: 404, body: { detail: "Not Found" } }, { status: 200, body: { days: 1 } }, { status: 200, body }]);
  await assert.rejects(analytics.getAnalytics(RANGE, bad.f), /does not serve GET \/owner\/ops\/analytics yet/);
  await assert.rejects(analytics.getAnalytics(RANGE, bad.f), /shape Sentry does not understand/);
  assert.equal((await analytics.getAnalytics(RANGE, bad.f)).load.lateJobs, 2);
});

await test("response times come from the last 20 checks; an unanswered one counts as failed", () => {
  const probe = (health: "ok" | "down" | "unknown", value: number | null): ProbeResult => ({ target: "http:samvadia-api", label: "", health, reason: "", systems: [], value, at: clock });
  for (let i = 1; i <= 25; i++) monitor.rememberTimes([probe("ok", i * 10)]);
  monitor.rememberTimes([probe("down", null)]);
  monitor.rememberTimes([probe("unknown", null)]);
  const [api, web] = analytics.speedRows();
  assert.deepEqual([api.middleMs, api.slowestMs, api.checks, api.failed], [160, 250, 19, 1]);
  assert.deepEqual([web.middleMs, web.slowestMs, web.checks, web.failed], [null, null, 0, 0]);
});

db().close();
process.chdir(tmpdir());
rmSync(dir, { recursive: true, force: true });
console.log(`${passed} passed`);
