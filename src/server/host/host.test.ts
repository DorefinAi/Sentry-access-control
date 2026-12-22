// This PC's health, its log readers, the alert rule and the public address checks, with fake data.
// Run: node --no-warnings --import ./scripts/test-resolve.mjs src/server/host/host.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "sentry-host-test-"));
process.env.SENTRY_REPOS_ROOT = dir;
process.chdir(dir);
const load = async <T>(rel: string): Promise<T> => (await import(new URL(rel, import.meta.url).href)) as T;
const host = await load<typeof import("./host")>("./host.ts");
const logs = await load<typeof import("./hostLogs")>("./hostLogs.ts");
const probes = await load<typeof import("../probes/probes")>("../probes/probes.ts");
const rules = await load<typeof import("../detect/rules")>("../detect/rules.ts");
const { RULE_DEFAULTS } = await load<typeof import("../thresholds")>("../thresholds.ts");
const { storage } = await load<typeof import("../storage")>("../storage/index.ts");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
const NOW = Date.parse("2026-12-22T22:00:00+05:30");
const reading = (over = {}) => ({
  cpuPct: 20, cpuMinutes: 5, memUsedPct: 50, memFreeGb: 32, memTotalGb: 64, uptimeSec: 400_000, crashedAt: null,
  disks: [{ drive: "C:", usedPct: 42, freeGb: 557 }],
  gpu: { name: "RTX", tempC: 40, utilPct: 9, memUsedMb: 10_236, memTotalMb: 23_028, powerW: 9.4, powerLimitW: 300 },
  ...over,
});
const health = (over = {}) => Object.fromEntries(host.hostProbes(reading(over), RULE_DEFAULTS, NOW).map((p) => [p.target, p.health]));

await test("a normal PC is all ok", () => {
  assert.deepEqual(new Set(Object.values(health())), new Set(["ok"]));
});
await test("full disk, hot card, busy processor, full memory and a crash are caught at their levels", () => {
  assert.equal(health({ disks: [{ drive: "D:", usedPct: 85, freeGb: 1 }] })["host:disk:D:"], "warn");
  assert.equal(health({ disks: [{ drive: "D:", usedPct: 95, freeGb: 1 }] })["host:disk:D:"], "down");
  assert.equal(health({ gpu: { ...reading().gpu, tempC: 83 } })["host:gpu"], "warn");
  assert.equal(health({ gpu: { ...reading().gpu, tempC: 90 } })["host:gpu"], "down");
  assert.equal(health({ gpu: null })["host:gpu"], "unknown");
  assert.equal(health({ cpuPct: 95 })["host:cpu"], "warn");
  assert.equal(health({ cpuPct: 95, cpuMinutes: 1 })["host:cpu"], "ok", "one busy minute is not an alert");
  assert.equal(health({ cpuPct: null })["host:cpu"], "unknown");
  assert.equal(health({ memUsedPct: 90 })["host:memory"], "warn");
  assert.equal(health({ crashedAt: NOW - 3_600_000 })["host:restart"], "warn");
  assert.equal(health({ crashedAt: NOW - 25 * 3_600_000 })["host:restart"], "ok");
});
await test("processor use and nvidia-smi output are read", () => {
  assert.equal(host.cpuPercent({ at: 0, busy: 100, total: 1000 }, { at: 1, busy: 350, total: 2000 }), 25);
  assert.equal(host.cpuPercent({ at: 0, busy: 1, total: 1 }, { at: 1, busy: 1, total: 1 }), null);
  assert.equal(host.parseGpu("RTX 4090, 40, 9, 10236, 23028, 9.37, 300.00")?.tempC, 40);
  assert.equal(host.parseGpu("RTX 4090, [N/A], 9, 10236, 23028, 9.37, 300.00")?.tempC, null);
  assert.equal(host.parseGpu("no devices"), null);
});
await test("the alert rule names the problem, and leaves alerts alone when it cannot read the PC", async () => {
  const blind: (string | undefined)[] = [];
  const at = (over: object) => ({ probes: host.hostProbes(reading(over), RULE_DEFAULTS, NOW), levels: RULE_DEFAULTS }) as unknown as Parameters<typeof rules.serviceDown>[0];
  const found = await rules.RULES["server-health"](at({ disks: [{ drive: "D:", usedPct: 96, freeGb: 3 }], gpu: null }), (t) => blind.push(t));
  assert.deepEqual(found.map((f) => [f.target, f.severity]), [["host:disk:D:", "critical"]]);
  assert.match(found[0].title, /Disk D: 96% full/);
  assert.deepEqual(blind, ["host:gpu"]);
});

const event = (provider: string, id: number, level: number, record: number, message: string) =>
  `<Event xmlns='x'><System><Provider Name='${provider}' Guid='{1}'/><EventID Qualifiers='0'>${id}</EventID><Level>${level}</Level><TimeCreated SystemTime='2026-12-22T10:00:00.5290671Z'/><EventRecordID>${record}</EventRecordID></System><RenderingInfo Culture='en-IN'><Message>${message}</Message><Level>Error</Level></RenderingInfo></Event>\n`;
await test("Windows events become log lines; noise is dropped and a crash is marked", () => {
  const rows = logs.parseEvents(
    event("Service Control Manager", 7034, 2, 7123, "The X &amp; Y service\r\n stopped") + event("Microsoft-Windows-DistributedCOM", 10016, 3, 7124, "noise") + event("Microsoft-Windows-Kernel-Power", 41, 1, 7125, "") + event("User32", 1074, 4, 7126, "restart"),
    1,
  );
  assert.deepEqual(rows.map((r) => r.level), ["error", "error", "info"]);
  assert.equal(rows[0].message, "The X & Y service stopped");
  assert.ok(rows[1].message.startsWith(logs.CRASH_MARK));
  for (const r of rows) assert.match(r.src_id, /^\d{19}$/);
});
await test("a crashed process is logged once, with its last error output", async () => {
  const d = path.join(dir, "samvadia", "logs");
  mkdirSync(path.join(d, "kept"), { recursive: true });
  const t = new Date(Date.now() - 60_000);
  const local = new Date(t.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
  writeFileSync(path.join(d, "api.log"), `\uFEFF[${local}] exited with code 1 (output: x)\n[${local}] starting: python\n`);
  const words = path.join(d, "kept", "api.err.20261222-1.log");
  writeFileSync(words, "Traceback\nOperationalError: password=hunter2 too many connections\n");
  const wrote = new Date(Math.floor(t.getTime() / 1000) * 1000 - 1000);
  utimesSync(words, wrote, wrote);
  writeFileSync(path.join(d, "tunnel.err.log"), `${t.toISOString().slice(0, 19)}Z INF hello\n${t.toISOString().slice(0, 19)}Z ERR Request failed dest=https://a.example/events?key=abc123 type=http\n`);
  await logs.hostLogsOnce();
  const get = async () => (await storage().logs.queryLogs({ limit: 50 })).entries.filter((e) => e.logger?.startsWith("watchdog") || e.logger === "cloudflared");
  const first = await get();
  const crash = first.find((e) => /stopped/.test(e.message))!;
  assert.equal(crash.system, "samvadia-api");
  assert.match(crash.message, /exit code 1[^]*too many connections/);
  assert.ok(!crash.message.includes("hunter2"));
  const tunnel = first.find((e) => e.logger === "cloudflared")!;
  assert.equal(tunnel.level, "warn");
  assert.ok(!tunnel.message.includes("abc123"));
  assert.equal((await storage().logs.getLog(crash.id))?.message, crash.message);
  await logs.hostLogsOnce();
  assert.equal((await get()).length, first.length, "reading again stores nothing twice");
});
await test("the nightly backup log: good, too old, last run failed, never good", () => {
  const p = (log: string) => probes.backupLogProbe(log, NOW, 26, "D:/x");
  assert.equal(p("2026-12-22_1450 OK   socia 428.3 MB\r\n").health, "ok");
  assert.equal(p("2026-12-20_0315 OK   socia 1 MB\n").health, "warn");
  const failed = p("2026-12-21_2315 OK   socia 1 MB\n2026-12-22_0315 FAIL pg_dump socia failed\n");
  assert.equal(failed.health, "warn");
  assert.match(failed.reason, /last backup failed: pg_dump socia failed/);
  assert.equal(p("2026-12-22_0315 FAIL x\n").health, "down");
});
await test("a public address is asked twice before it counts as down, and is named as public", async () => {
  let asked = 0;
  const base = { now: NOW, levels: RULE_DEFAULTS, ops: { samvadia: { configured: false, summary: null, problem: null }, socia: { configured: false, summary: null, problem: null } }, backendUrl: () => null, scQuery: async () => null, listBackups: async () => null, systemUrl: () => null, publicChecks: [{ id: "desk", label: "Desk on the internet", url: "https://desk.example/", systems: ["assignment-desk" as const] }] };
  const flaky = (okFrom: number) => (async (u: string) => {
    if (!String(u).includes("desk.example")) return new Response("", { status: 200 });
    return new Response("", { status: ++asked >= okFrom ? 200 : 530 });
  }) as unknown as typeof fetch;
  const run = async (f: typeof fetch) => (await probes.runProbes({ ...base, fetchImpl: f })).find((r) => r.target === "http:public:desk")!;
  assert.equal((await run(flaky(2))).health, "ok");
  asked = 0;
  const down = await run(flaky(99));
  assert.equal(down.health, "down");
  assert.equal(asked, 2);
  const [f] = await rules.serviceDown({ probes: [down], levels: RULE_DEFAULTS } as unknown as Parameters<typeof rules.serviceDown>[0]);
  assert.match(f.title, /^Desk on the internet is down/);
});

console.log(`${passed} passed`);
process.chdir(tmpdir());
try {
  rmSync(dir, { recursive: true, force: true });
} catch {
  // Windows keeps the SQLite file open until the process ends
}
