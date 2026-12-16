// Storage contract & Postgres tests:
// - Verifies default (sqlite) vs STORAGE=postgres selection, zero local files/timers in postgres mode
// - Verifies sslConfigForUrl and serverless pool sizing
// - Runs the FULL storage contract identically against BOTH SQLite/JSON and Postgres (pg-mem)
// - Verifies migrate-postgres.mjs, import-local-to-postgres.mjs (--dry-run + real import, no hash leaks)
// - Verifies end-to-end SENTRY_MODE=web + STORAGE=postgres ingest -> overview -> logs -> detection
// Run: node --no-warnings --import ./scripts/test-resolve.mjs src/server/storage/storage.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DataType, newDb } from "pg-mem";

const dir = mkdtempSync(path.join(tmpdir(), "sentry-storage-test-"));
process.chdir(dir);

const load = async <T>(rel: string): Promise<T> => (await import(new URL(rel, import.meta.url).href)) as T;
const { storage, storageBackendName, setPostgresPoolForTests, resetStorageForTests } = await load<typeof import("./index")>("./index.ts");
const { createSqliteJsonStorage } = await load<typeof import("./sqliteJson")>("./sqliteJson.ts");
const {
  applyPostgresSchema,
  buildPgPoolConfig,
  buildPostgresRevokeSql,
  buildPostgresSchema,
  createPostgresPool,
  createPostgresStorage,
  CURRENT_SCHEMA_VERSION,
  isTransactionPoolerUrl,
  POSTGRES_SCHEMA,
  quotePgIdent,
  resolvePgSchema,
  sslConfigForUrl,
} = await load<typeof import("./postgres")>("./postgres.ts");
const { hashPassword } = await load<typeof import("../password.mjs")>("../password.mjs");
const { closeDb, db } = await load<typeof import("../db")>("../db.ts");
const { composeSystems } = await load<typeof import("../probes/probes")>("../probes/probes.ts");
const { setClockForTests } = await load<typeof import("../time")>("../time.ts");
type StorageBackend = import("./types").StorageBackend;
type AlertRecord = import("../alerts").AlertRecord;
type IncidentRecord = import("../incidents").IncidentRecord;
type OpsSummary = import("../ops/types").OpsSummary;

const migrateScript = (await import(new URL("../../../scripts/migrate-postgres.mjs", import.meta.url).href)) as {
  runMigrate: (opts?: { pool?: unknown; schema?: string; log?: (msg: string) => void }) => Promise<{ version: number; migrated: boolean }>;
};
const importScript = (await import(new URL("../../../scripts/import-local-to-postgres.mjs", import.meta.url).href)) as {
  importLocalToPostgres: (opts?: {
    dir?: string;
    dryRun?: boolean;
    pool?: unknown;
    schema?: string;
    log?: (msg: string) => void;
  }) => Promise<{ dryRun: boolean; users: number; thresholds: number; actions: number; logins: number }>;
};

function createPgMemPool() {
  const mem = newDb();
  // Register built-in Postgres functions used by queryLogs that pg-mem omits by default
  mem.public.registerFunction({
    name: "strpos",
    args: [DataType.text, DataType.text],
    returns: DataType.integer,
    implementation: (haystack: string, needle: string) => haystack.indexOf(needle) + 1,
  });
  const { Pool } = mem.adapters.createPg();
  return { mem, pool: new Pool() as unknown as import("./postgres").PgPoolLike };
}

function makeSummary(over: Partial<OpsSummary> = {}): OpsSummary {
  return {
    generatedAt: "2026-12-16T10:00:00+05:30",
    date: "2026-12-16",
    phase: null,
    processes: [
      {
        process: "worker",
        system: "samvadia-worker",
        host: "office-pc",
        startedAt: "2026-12-16T08:00:00+05:30",
        beatAt: "2026-12-16T09:59:50+05:30",
      },
    ],
    checks: [
      { id: "db", label: "Database", ok: true, lastOkAt: "2026-12-16T09:59:55+05:30", lastError: null, detail: null },
      { id: "octopus", label: "Octopus", ok: true, lastOkAt: "2026-12-16T09:58:00+05:30", lastError: null, detail: "ok" },
    ],
    stages: [{ id: "intake", count: 12, waiting: 1, oldestWaitingAt: null, failed: 0, note: null }],
    flow: {
      storiesIn: 25,
      bySource: { portal: 10, outlook: 8, whatsapp: 7, share: 0 },
      approved: 20,
      rejected: 2,
      inFeed: 18,
      collected: 17,
      medianMinutesToFeed: 11,
      posts: 4,
      recalled: 0,
    },
    hourly: [],
    stuck: [{ slug: "161226_JPR_RAIN", headline: "Rain", stage: "ftp", since: "2026-12-16T09:10:00+05:30", minutes: 50 }],
    failures: [],
    queues: [{ name: "default", pending: 2, running: 1, failed: 0, oldestPendingSec: 5 }],
    ...over,
  };
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

async function runStorageContractSuite(
  label: string,
  makeBackend: () => Promise<{ backend: StorageBackend; countHeartbeats: () => Promise<number>; cleanup: () => Promise<void> }>,
) {
  await test(`[${label}] users & rollback`, async () => {
    const { backend, cleanup } = await makeBackend();
    try {
      await backend.init();
      const empty = await backend.users.loadUsers();
      assert.deepEqual(empty, []);

      const hash = await hashPassword("correct horse battery");
      await backend.users.updateUsers((list) => {
        list.push(
          { username: "zoe", name: "Zoe", role: "viewer", passwordHash: hash, createdAt: "2026-12-16T10:00:00+05:30" },
          { username: "ada", name: "Ada", role: "owner", passwordHash: hash, prefs: { theme: "dark", density: "compact", defaultLanding: "/alerts", notify: { kinds: ["alert_fired"], critical: true } } },
        );
      });

      const loaded = await backend.users.loadUsers();
      assert.equal(loaded?.length, 2);
      assert.deepEqual(loaded?.map((u) => u.username), ["ada", "zoe"]);
      assert.equal(loaded?.[0].prefs?.theme, "dark");

      // Rollback on error leaves existing users unchanged
      await assert.rejects(
        () =>
          backend.users.updateUsers((list) => {
            list.push({ username: "bad", name: "Bad", role: "viewer", passwordHash: hash });
            throw new Error("abort user update");
          }),
        /abort user update/,
      );
      assert.equal((await backend.users.loadUsers())?.length, 2);

      // Update & delete
      await backend.users.updateUsers((list) => {
        const ada = list.find((u) => u.username === "ada")!;
        ada.sessionsValidAfter = 1700000000;
        ada.disabled = true;
        const idx = list.findIndex((u) => u.username === "zoe");
        list.splice(idx, 1);
      });
      const after = await backend.users.loadUsers();
      assert.equal(after?.length, 1);
      assert.equal(after?.[0].disabled, true);
      assert.equal(after?.[0].sessionsValidAfter, 1700000000);
    } finally {
      await cleanup();
    }
  });

  await test(`[${label}] sessions lifecycle`, async () => {
    const { backend, cleanup } = await makeBackend();
    try {
      await backend.init();
      const hash = await hashPassword("correct horse battery");
      await backend.users.updateUsers((list) => {
        list.push(
          { username: "ada", name: "Ada", role: "admin", passwordHash: hash },
          { username: "bob", name: "Bob", role: "viewer", passwordHash: hash },
        );
      });
      const now = Math.floor(Date.now() / 1000);
      const s1 = "11111111-1111-4111-8111-111111111111";
      const s2 = "22222222-2222-4222-8222-222222222222";
      const s3 = "33333333-3333-4333-8333-333333333333";
      const sExp = "44444444-4444-4444-8444-444444444444";

      await backend.sessions.addSession({ sid: s1, user: "ada", iat: now, exp: now + 3600, startedAt: "2026-12-16T10:00:00+05:30", ip: "1.1.1.1", userAgent: "UA1" });
      await backend.sessions.addSession({ sid: s2, user: "ada", iat: now, exp: now + 3600, startedAt: "2026-12-16T10:01:00+05:30", ip: "1.1.1.2", userAgent: "UA2" });
      await backend.sessions.addSession({ sid: s3, user: "bob", iat: now, exp: now + 3600, startedAt: "2026-12-16T10:02:00+05:30", ip: "2.2.2.2", userAgent: "UA3" });
      await backend.sessions.addSession({ sid: sExp, user: "ada", iat: now - 7200, exp: now - 10, startedAt: "2026-12-16T08:00:00+05:30", ip: "1.1.1.3", userAgent: "Expired" });

      assert.equal((await backend.sessions.listSessions()).length, 3);
      assert.equal((await backend.sessions.listSessions("ada")).length, 2);

      await backend.sessions.touchSession(s1, now + 50);
      assert.equal((await backend.sessions.listSessions("ada")).find((s) => s.sid === s1)?.iat, now + 50);

      assert.equal(await backend.sessions.endSessionsOf("ada", s1), 1);
      assert.deepEqual((await backend.sessions.listSessions("ada")).map((s) => s.sid), [s1]);

      await backend.sessions.endSession(s1);
      assert.equal((await backend.sessions.listSessions("ada")).length, 0);
      assert.equal((await backend.sessions.listSessions("bob")).length, 1);
    } finally {
      await cleanup();
    }
  });

  await test(`[${label}] audit & thresholds`, async () => {
    const { backend, cleanup } = await makeBackend();
    try {
      await backend.init();
      assert.deepEqual(await backend.audit.loadAudit(), { snapshot: null, broken: false });
      await backend.audit.saveAudit({
        version: 1,
        actionLog: [
          {
            at: "2026-12-16T10:00:00+05:30",
            user: "ada",
            kind: "ack",
            text: "Acked ALR-0001",
            evidence: [{ kind: "alert", id: "ALR-0001", label: "ALR-0001" }],
            realAt: "2026-12-16T04:30:00.123Z",
          },
        ],
        loginLog: [
          { id: "sid-1", user: "ada", name: "Ada", role: "Admin", at: "2026-12-16T09:50:00+05:30", ip: "10.0.0.1", userAgent: "UA", result: "success", iat: 1700000000 },
          { id: "login-2", user: "secret-typed-pw", name: null, role: null, at: "2026-12-16T09:51:00+05:30", ip: "10.0.0.2", userAgent: "UA", result: "bad_password" },
        ],
      });
      const loadedAudit = await backend.audit.loadAudit();
      assert.equal(loadedAudit.broken, false);
      assert.equal(loadedAudit.snapshot?.actionLog.length, 1);
      assert.equal(loadedAudit.snapshot?.actionLog[0].text, "Acked ALR-0001");
      assert.equal(loadedAudit.snapshot?.actionLog[0].evidence?.[0].id, "ALR-0001");
      assert.equal(loadedAudit.snapshot?.loginLog.length, 2);

      const t0 = await backend.thresholds.loadRaw();
      assert.equal(t0.readable, true);
      assert.equal(t0.raw, null);
      await backend.thresholds.saveRaw(t0.key, JSON.stringify({ stuck: { warnAt: 2, dangerAt: 8 }, rules: { opsStaleSec: 180 } }));
      const t1 = await backend.thresholds.loadRaw();
      assert.equal(t1.readable, true);
      assert.deepEqual((t1.raw as Record<string, unknown>).stuck, { warnAt: 2, dangerAt: 8 });
    } finally {
      await cleanup();
    }
  });

  await test(`[${label}] alerts, incidents, and notifications`, async () => {
    const { backend, cleanup } = await makeBackend();
    try {
      await backend.init();
      const baseAlert: Omit<AlertRecord, "id"> = {
        ruleId: "service-down",
        target: "http:samvadia-api",
        dedupeKey: "service-down:http:samvadia-api",
        title: "Samvadia down",
        severity: "critical",
        state: "open",
        systems: ["samvadia-api"],
        firedAt: "2026-12-16T10:00:00+05:30",
        lastSeenAt: "2026-12-16T10:00:00+05:30",
        ackedAt: null,
        resolvedAt: null,
        note: null,
        noteHistory: [],
        evidence: [],
        runbook: { meaning: "Down", checkFirst: ["Health"], fix: ["Restart"] },
        incidentId: null,
        resolvedBy: null,
        hold: false,
        criticalSince: "2026-12-16T10:00:00+05:30",
      };
      const a1 = await backend.alerts.insertAlertRecord(baseAlert);
      const a2 = await backend.alerts.insertAlertRecord({
        ...baseAlert,
        target: "http:socia-api",
        dedupeKey: "service-down:http:socia-api",
        firedAt: "2026-12-16T10:05:00+05:30",
        state: "resolved",
        hold: true,
      });
      assert.equal(a1.id, "ALR-0001");
      assert.equal(a2.id, "ALR-0002");
      assert.equal((await backend.alerts.getAlertRecord("alr-0001"))?.id, "ALR-0001");
      assert.equal((await backend.alerts.activeAlertRecords()).length, 1);
      assert.equal((await backend.alerts.heldAlertRecords()).length, 1);

      a1.state = "resolved";
      a1.hold = false;
      a1.resolvedAt = "2026-12-16T10:10:00+05:30";
      await backend.alerts.saveAlertRecord(a1);
      assert.equal((await backend.alerts.activeAlertRecords()).length, 0);
      assert.equal((await backend.alerts.alertsFiredUpTo(Date.parse("2026-12-16T10:01:00+05:30"))).length, 1);
      assert.equal(await backend.alerts.pruneAlerts(Date.parse("2026-12-16T10:02:00+05:30")), 1);
      assert.equal((await backend.alerts.listAlertRecords()).length, 1);

      const incBase: Omit<IncidentRecord, "id"> = {
        title: "Outage",
        severity: "critical",
        status: "open",
        openedAt: "2026-12-16T10:05:00+05:30",
        resolvedAt: null,
        openedBy: "auto",
        systems: ["samvadia-api"],
        impact: { storiesDelayed: 0, postsMissed: 0, minutesBlind: 0, summary: "Down" },
        affectedSlugs: [],
        timeline: [{ at: "2026-12-16T10:05:00+05:30", kind: "status", text: "Opened" }],
        rootCause: "",
        fix: "",
        followUps: [],
        alertIds: [],
      };
      const inc = await backend.incidents.insertIncidentRecord(incBase);
      assert.equal(inc.id, "INC-0001");
      await backend.incidents.appendIncidentEvent(inc.id, { at: "2026-12-16T10:06:00+05:30", kind: "note", text: "Checking" });
      const fetchedInc = await backend.incidents.getIncidentRecord("inc-0001");
      assert.equal(fetchedInc?.timeline.length, 2);
      assert.equal((await backend.incidents.listIncidentRecords({ unresolved: true })).length, 1);
      fetchedInc!.status = "resolved";
      await backend.incidents.saveIncidentRecord(fetchedInc!);
      assert.equal((await backend.incidents.listIncidentRecords({ unresolved: true })).length, 0);
      assert.equal(await backend.incidents.pruneIncidents(Date.parse("2026-12-16T10:10:00+05:30")), 1);

      const n1 = await backend.notifications.addNotification({
        at: "2026-12-16T10:00:00+05:30",
        kind: "alert_fired",
        severity: "critical",
        title: "Alert 1",
        body: "Body 1",
        evidence: [],
      });
      const n2 = await backend.notifications.addNotification({
        at: "2026-12-16T10:01:00+05:30",
        kind: "alert_resolved",
        severity: "info",
        title: "Alert 2",
        body: "Body 2",
        evidence: [],
      });
      assert.equal(n1, "ntf-0001");
      assert.equal(n2, "ntf-0002");
      assert.equal((await backend.notifications.knownNotificationIds([n1, "ntf-9999"])).size, 1);
      await backend.notifications.markNotificationsRead({ ids: [n1], keepLimit: 5000 }, "ada");
      const list = await backend.notifications.listNotifications(10);
      assert.equal(list.find((x) => x.id === n1)?.readBy.includes("ada"), true);
      assert.equal(list.find((x) => x.id === n2)?.readBy.includes("ada"), false);
      await backend.notifications.markNotificationsRead({ all: true, keepLimit: 5000 }, "ada");
      assert.equal((await backend.notifications.listNotifications(10)).every((x) => x.readBy.includes("ada")), true);
    } finally {
      await cleanup();
    }
  });

  await test(`[${label}] health spans, future-poison guard, logs, ops, loginIps, and ingest retention`, async () => {
    const { backend, countHeartbeats, cleanup } = await makeBackend();
    try {
      await backend.init();
      const T = Date.parse("2026-12-16T10:00:00+05:30");

      // Health spans: stretch, transition, gap, out-of-order, serverNow guard
      await backend.health.recordHealth("ftp", "ok", "ok1", T, T);
      await backend.health.recordHealth("ftp", "ok", "ok2", T + 30_000, T + 30_000);
      await backend.health.recordHealth("ftp", "down", "err1", T + 60_000, T + 60_000);
      await backend.health.recordHealth("ftp", "ok", "old", T + 15_000, T + 60_000); // out-of-order ignored
      await backend.health.recordHealth("ftp", "ok", "after-gap", T + 300_000, T + 300_000);
      await backend.health.recordHealth("stack", "ok", "All critical systems up", T, T);
      const spans = await backend.health.spansBetween("ftp", T, T + 400_000);
      assert.deepEqual(spans.map((s) => [s.health, s.fromMs, s.toMs]), [
        ["ok", T, T + 30_000],
        ["down", T + 30_000, T + 60_000],
        ["ok", T + 300_000, T + 300_000],
      ]);
      assert.equal((await backend.health.healthAt("ftp", T + 45_000))?.health, "down");
      assert.equal(await backend.health.healthAt("ftp", T + 200_000), null);
      assert.equal(await backend.health.firstSampleSince(T + 10_000), T + 10_000);
      assert.equal((await backend.health.stackSpanBounds()).length, 1);
      await backend.health.pruneHealth(T + 100_000);
      assert.equal((await backend.health.spansBetween("ftp", T, T + 400_000)).length, 1);

      // Logs + log_sources
      await backend.logs.ensureLogSource("samvadia");
      await backend.logs.updateLogSourceBase("samvadia", "http://127.0.0.1:8000");
      await backend.logs.updateLogSourceTry("samvadia", T);
      const inserted = await backend.logs.commitLogBatch(
        "samvadia",
        [
          { src_id: "1", at_ms: T + 1000, at: new Date(T + 1000).toISOString(), system: "samvadia-api", level: "info", logger: "http", message: "incoming request", slug: null, item_id: null, fields: null },
          { src_id: "2", at_ms: T + 2000, at: new Date(T + 2000).toISOString(), system: "samvadia-worker", level: "error", logger: "jobs", message: "job 1 failed 50%", slug: "S1", item_id: "I1", fields: JSON.stringify({ tmpl: "job %s failed" }) },
          { src_id: "3", at_ms: T + 3000, at: new Date(T + 3000).toISOString(), system: "samvadia-worker", level: "error", logger: "jobs", message: "job 2 failed 50%", slug: "S1", item_id: null, fields: JSON.stringify({ tmpl: "job %s failed" }) },
          { src_id: "4", at_ms: T + 4000, at: new Date(T + 4000).toISOString(), system: "samvadia-api", level: "error", logger: "ftp", message: "ftp error", slug: null, item_id: null, fields: null },
        ],
        { cursor: "4", okMs: T + 4000, dropped: 1, heartbeats: "[]" },
      );
      assert.equal(inserted, 4);
      assert.equal(await backend.logs.lastLogOkMs("samvadia"), T + 4000);
      assert.equal((await backend.logs.queryLogs({ q: "50%" })).total, 2);
      assert.equal((await backend.logs.noiseStats({}, T + 60_000)).hidden, 1);
      assert.equal((await backend.logs.errorCounts(T, T + 10_000)).length, 2);
      const rep = await backend.logs.repeatedErrors(T, T + 10_000, 2);
      assert.equal(rep.length, 1);
      assert.equal(rep[0].key, "tmpl:jobs|job %s failed");
      assert.equal(rep[0].firstId, "samvadia-2");
      assert.deepEqual(await backend.logs.errorsPerBucket(T, T + 10_000, 5_000), [3, 0]);
      assert.equal((await backend.logs.logsForSlug("S1")).length, 2);
      const stats = await backend.logs.logStats({});
      assert.equal(stats.total, 3);
      assert.equal(stats.byLevel.error, 3);
      assert.equal((await backend.logs.recentLogs("samvadia-api")).length, 1);
      assert.equal((await backend.logs.lastErrorOf("samvadia-api", T + 10_000))?.message, "ftp error");
      assert.equal((await backend.logs.getLog("samvadia-2"))?.slug, "S1");
      await backend.logs.restartLogSource("samvadia", "http://127.0.0.1:8001");
      assert.equal((await backend.logs.queryLogs({})).total, 0);

      // Ops snapshots + ops_daily
      const s1 = makeSummary({ generatedAt: "2026-12-16T10:00:00+05:30" });
      const s2 = makeSummary({ generatedAt: "2026-12-16T10:00:30+05:30" }); // only generatedAt changed -> extends until_ms
      await backend.ops.recordPullSuccess("samvadia", T, s1);
      await backend.ops.recordPullSuccess("samvadia", T + 30_000, s2);
      const snap = await backend.ops.snapshotAt("samvadia", T + 30_000);
      assert.equal(snap?.atMs, T);
      assert.equal(snap?.untilMs, T + 30_000);
      assert.equal((await backend.ops.snapshotsBetween("samvadia", T, T + 60_000)).length, 1);
      assert.equal(await backend.ops.firstSnapshotSince(T + 5000), T + 5000);
      assert.equal((await backend.ops.dailySummary("samvadia", "2026-12-16"))?.flow.storiesIn, 25);
      assert.equal(await backend.ops.dailyAt("samvadia", "2026-12-16"), T + 30_000);
      assert.equal((await backend.ops.dailySlowest("samvadia", "2026-12-16"))?.["161226_JPR_RAIN"]?.minutes, 50);
      assert.deepEqual(await backend.ops.opsDates(), ["2026-12-16"]);
      const pts = await backend.ops.samvadiaPoints(T, T + 60_000);
      assert.equal(pts[0].storiesIn, 25);
      assert.equal(pts[0].octopusOkAt, "2026-12-16T09:58:00+05:30");

      // Login IPs
      const ipFlags1 = await backend.loginIps.checkNewIpsAndRecord([
        { app: "sentry", user: "ada", ip: "10.0.0.1", atMs: T, success: true },
        { app: "sentry", user: "ada", ip: "10.0.0.1", atMs: T + 1000, success: true },
      ]);
      assert.deepEqual(ipFlags1, [false, false]);
      const ipFlags2 = await backend.loginIps.checkNewIpsAndRecord([
        { app: "sentry", user: "ada", ip: "10.0.0.2", atMs: T + 2000, success: true },
        { app: "sentry", user: "ada", ip: "10.0.0.3", atMs: T + 3000, success: false },
      ]);
      assert.deepEqual(ipFlags2, [true, false]);

      // Ingest heartbeats: logs + health_spans + 100-row retention cap
      const sysMap = composeSystems([], () => "ok");
      sysMap["samvadia-api"] = { health: "ok", reason: "200", parts: [] };
      const wr = await backend.ingest.saveHeartbeat({
        collectorId: "pc-1",
        atMs: T,
        receivedAtMs: T,
        probes: [],
        systems: sysMap,
        logs: [{ id: "99", at: new Date(T).toISOString(), system: "samvadia-api", level: "error", message: "ingest boom" }],
        ops: { samvadia: { configured: true, summary: s1, problem: null } },
      });
      assert.equal(wr.logsInserted, 1);
      assert.equal((await backend.logs.getLog("ingest:pc-1-99"))?.message, "ingest boom");
      assert.equal((await backend.ingest.latestHeartbeat())?.collectorId, "pc-1");

      // Retention cap: ingest_heartbeats keeps at most 100 rows
      for (let i = 1; i <= 105; i++) {
        await backend.ingest.saveHeartbeat({
          collectorId: `pc-${i}`,
          atMs: T + i * 1000,
          receivedAtMs: T + i * 1000,
          probes: [],
          systems: sysMap,
          logs: [],
        });
      }
      assert.equal(await countHeartbeats(), 100);
      assert.equal((await backend.ingest.latestHeartbeat())?.collectorId, "pc-105");
    } finally {
      await cleanup();
    }
  });
}

const prevStorage = process.env.STORAGE;
const prevMode = process.env.SENTRY_MODE;
const prevSecret = process.env.INGEST_SECRET;

try {
  await test("STORAGE=postgres selection, SSL config, pool max <= 3, no local files or timers", async () => {
    closeDb();
    process.env.STORAGE = "postgres";
    process.env.SENTRY_MODE = "web";
    const { pool } = createPgMemPool();
    setPostgresPoolForTests(pool);

    assert.equal(storageBackendName(), "postgres");
    const pg = storage();
    assert.equal(pg.kind, "postgres");
    assert.match(POSTGRES_SCHEMA, /CREATE SCHEMA IF NOT EXISTS "sentry";/);
    assert.match(POSTGRES_SCHEMA, /CREATE TABLE IF NOT EXISTS "sentry"\.schema_version/);
    assert.match(POSTGRES_SCHEMA, /CREATE TABLE IF NOT EXISTS "sentry"\.sentry_users/);
    assert.match(POSTGRES_SCHEMA, /REFERENCES "sentry"\.sentry_users \(username\)/);

    // SSL rules
    assert.equal(sslConfigForUrl("postgres://u:p@localhost:5432/db"), false);
    assert.equal(sslConfigForUrl("postgres://u:p@127.0.0.1:5432/db"), false);
    assert.equal(sslConfigForUrl("postgres://u:p@db.example.com:5432/db?sslmode=disable"), false);
    assert.deepEqual(sslConfigForUrl("postgres://u:p@ep-cool.neon.tech:5432/neondb"), { rejectUnauthorized: false });

    const testPool = createPostgresPool("postgres://u:p@ep-cool.neon.tech:5432/neondb");
    assert.ok((testPool as unknown as { options: { max: number } }).options.max <= 3);
    await testPool.end();

    // Ensure no local files created & no timers started in STORAGE=postgres
    const emptyTestDir = mkdtempSync(path.join(tmpdir(), "sentry-pg-nofiles-"));
    const prevCwd = process.cwd();
    process.chdir(emptyTestDir);
    try {
      await pg.init();
      await pg.users.loadUsers();
      await pg.sessions.listSessions();
      await pg.audit.loadAudit();
      await pg.thresholds.loadRaw();
      await pg.ingest.latestHeartbeat();

      const { register } = await load<typeof import("../../instrumentation")>("../../instrumentation.ts");
      const prevRuntime = process.env.NEXT_RUNTIME;
      process.env.NEXT_RUNTIME = "nodejs";
      await register();
      process.env.NEXT_RUNTIME = prevRuntime;

      const { startMonitor } = await load<typeof import("../monitor")>("../monitor.ts");
      const { startLogSync } = await load<typeof import("../logSync")>("../logSync.ts");
      const st = await load<typeof import("../store")>("../store.ts");
      startMonitor();
      startLogSync();
      await st.recordAction({ at: st.liveNow(), user: "ada", kind: "note", text: "pg action" });

      assert.deepEqual(readdirSync(emptyTestDir), [], "STORAGE=postgres must write zero local files");
      const g = globalThis as {
        __sentryMonitor?: { timer: unknown };
        __sentryLogSync?: { timer: unknown };
        __sentryAudit?: { timer: unknown; soon: unknown };
      };
      assert.equal(g.__sentryMonitor?.timer ?? null, null);
      assert.equal(g.__sentryLogSync?.timer ?? null, null);
      assert.equal(g.__sentryAudit?.timer ?? null, null);
      assert.equal(g.__sentryAudit?.soon ?? null, null);
    } finally {
      process.chdir(prevCwd);
      rmSync(emptyTestDir, { recursive: true, force: true });
      setPostgresPoolForTests(null);
      resetStorageForTests();
    }
  });

  await test("idempotent Postgres schema migration, schema isolation (all in sentry, none in public), and schema_version tracking", async () => {
    const { mem, pool } = createPgMemPool();
    const r1 = await migrateScript.runMigrate({ pool, log: () => undefined });
    assert.equal(r1.version, CURRENT_SCHEMA_VERSION);
    assert.equal(r1.migrated, true);
    const r2 = await applyPostgresSchema(pool);
    assert.equal(r2.version, CURRENT_SCHEMA_VERSION);
    assert.equal(r2.migrated, false);
    const verRows = await pool.query('SELECT version FROM "sentry".schema_version ORDER BY version ASC');
    assert.deepEqual(verRows.rows.map((r) => Number(r.version)), [1, 2, 3]);

    // All tables created under sentry, ZERO in public
    const publicTables = [...mem.public.listTables()].map((t) => t.name);
    assert.deepEqual(publicTables, [], "public schema must have zero Sentry tables");
    const sentrySchema = mem.getSchema("sentry");
    assert.ok(sentrySchema, "sentry schema must exist");
    const sentryTables = [...sentrySchema.listTables()].map((t) => t.name).sort();
    assert.deepEqual(sentryTables, [
      "alerts",
      "health_spans",
      "incidents",
      "ingest_heartbeats",
      "log_sources",
      "login_ips",
      "logs",
      "notifications",
      "ops_daily",
      "ops_snapshots",
      "schema_version",
      "sentry_audit_actions",
      "sentry_audit_logins",
      "sentry_sessions",
      "sentry_thresholds",
      "sentry_users",
    ]);
  });

  await test("schema validation, quoting, search_path, transaction pooler config, and revoke block", async () => {
    const prevPgSchema = process.env.SENTRY_PG_SCHEMA;
    try {
      delete process.env.SENTRY_PG_SCHEMA;
      assert.equal(resolvePgSchema(), "sentry");
      assert.equal(quotePgIdent("sentry"), '"sentry"');
      assert.equal(resolvePgSchema("_custom_1"), "_custom_1");
      assert.equal(resolvePgSchema("a" + "b".repeat(40)).length, 41);

      const invalidNames = [
        "",
        "   ",
        "Sentry",
        "1sentry",
        "sentry-app",
        "sentry.evil",
        "sentry; DROP SCHEMA public;--",
        "a".repeat(42),
        "public",
        "pg_catalog",
        "information_schema",
      ];
      for (const bad of invalidNames) {
        assert.throws(() => resolvePgSchema(bad), /Invalid SENTRY_PG_SCHEMA/, `expected rejection for "${bad}"`);
        assert.throws(() => buildPostgresSchema(bad), /Invalid SENTRY_PG_SCHEMA/);
        assert.throws(() => createPostgresPool("postgres://u:p@localhost:5432/db", bad), /Invalid SENTRY_PG_SCHEMA/);
        assert.throws(() => createPostgresStorage({ schema: bad }), /Invalid SENTRY_PG_SCHEMA/);
        await assert.rejects(() => migrateScript.runMigrate({ schema: bad, log: () => undefined }), /Invalid SENTRY_PG_SCHEMA/);
        await assert.rejects(() => importScript.importLocalToPostgres({ dryRun: true, schema: bad, log: () => undefined }), /Invalid SENTRY_PG_SCHEMA/);
      }

      process.env.SENTRY_PG_SCHEMA = "bad-schema!";
      assert.throws(() => resolvePgSchema(), /Invalid SENTRY_PG_SCHEMA/);
      process.env.SENTRY_PG_SCHEMA = "sentry_stage";
      assert.equal(resolvePgSchema(), "sentry_stage");
      delete process.env.SENTRY_PG_SCHEMA;

      // Pooled connection search_path & transaction pooler config (port 6543 / ?pgbouncer=true)
      const pooledUrl = "postgresql://sentry_app.ref:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true";
      assert.equal(isTransactionPoolerUrl(pooledUrl), true);
      assert.equal(isTransactionPoolerUrl("postgresql://postgres:pw@db.ref.supabase.co:5432/postgres"), false);

      const poolCfg = buildPgPoolConfig(pooledUrl, "sentry_stage");
      assert.equal(poolCfg.preparedStatementsDisabled, true);
      assert.equal(poolCfg.max, 3);
      assert.equal(poolCfg.options, undefined);
      assert.equal(poolCfg.schema, "sentry_stage");
      const connectQueries: string[] = [];
      assert.equal(typeof poolCfg.onConnect, "function");
      await poolCfg.onConnect!({
        query: async (sql: string) => {
          connectQueries.push(sql);
          return { rows: [], rowCount: 0 } as never;
        },
      } as never);
      assert.deepEqual(connectQueries, ['SET search_path TO "sentry_stage"']);
      assert.ok(!connectQueries.join(" ").includes("public"));

      // Spy PgPoolLike wrapping pg-mem to verify SET LOCAL search_path, REVOKE SQL, and zero named prepared statements
      const { mem, pool: rawPool } = createPgMemPool();
      const recordedSql: string[] = [];
      const spyPool: import("./postgres").PgPoolLike = {
        async query(text, values) {
          assert.equal(typeof text, "string", "must never pass QueryConfig with named prepared statement");
          recordedSql.push(text);
          if (text.includes("REVOKE ALL ON SCHEMA")) {
            // Simulate Postgres executing the DO block without error
            return { rows: [], rowCount: 0, command: "DO", oid: 0, fields: [] } as never;
          }
          return rawPool.query(text, values);
        },
        async connect() {
          const client = await rawPool.connect();
          return {
            async query(text, values) {
              assert.equal(typeof text, "string", "must never pass QueryConfig with named prepared statement");
              recordedSql.push(text);
              if (text.includes("REVOKE ALL ON SCHEMA")) {
                return { rows: [], rowCount: 0, command: "DO", oid: 0, fields: [] } as never;
              }
              return client.query(text, values);
            },
            release() {
              client.release();
            },
          };
        },
        async end() {
          await rawPool.end();
        },
      };

      const customStorage = createPostgresStorage({ pool: spyPool, schema: "sentry_stage" });
      await customStorage.init();
      const hash = await hashPassword("correct horse battery");
      await customStorage.users.updateUsers((list) => {
        list.push({ username: "ada", name: "Ada", role: "owner", passwordHash: hash });
      });
      assert.equal((await customStorage.users.loadUsers())?.length, 1);

      // Zero objects in public, all in sentry_stage
      assert.deepEqual([...mem.public.listTables()].map((t) => t.name), []);
      assert.throws(() => mem.getSchema("sentry"), /schema not found: sentry/);
      assert.ok([...mem.getSchema("sentry_stage")!.listTables()].length === 16);

      assert.ok(recordedSql.some((s) => s === 'SET LOCAL search_path TO "sentry_stage"'));
      const revokeQuery = recordedSql.find((s) => s.includes("REVOKE ALL ON SCHEMA"));
      assert.ok(revokeQuery, "migration must run REVOKE block");
      assert.match(revokeQuery!, /pg_catalog\.pg_roles/);
      assert.match(revokeQuery!, /'anon', 'authenticated'/);
      assert.match(revokeQuery!, /REVOKE ALL ON SCHEMA %I FROM PUBLIC/);
      assert.match(revokeQuery!, /REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC/);
      assert.match(buildPostgresRevokeSql("sentry"), /insufficient_privilege/);

      // Ensure insufficient_privilege (42501) during REVOKE skips silently
      const privErrPool: import("./postgres").PgPoolLike = {
        ...spyPool,
        async connect() {
          const client = await rawPool.connect();
          return {
            async query(text, values) {
              if (text.includes("REVOKE ALL ON SCHEMA")) {
                const err = new Error("permission denied for schema sentry_priv") as Error & { code: string };
                err.code = "42501";
                throw err;
              }
              return client.query(text, values);
            },
            release() {
              client.release();
            },
          };
        },
      };
      const privRes = await applyPostgresSchema(privErrPool, "sentry_priv");
      assert.equal(privRes.migrated, true);
    } finally {
      if (prevPgSchema === undefined) delete process.env.SENTRY_PG_SCHEMA;
      else process.env.SENTRY_PG_SCHEMA = prevPgSchema;
    }
  });

  await test("import-local-to-postgres.mjs supports --dry-run, preserves hashes, and never prints hashes", async () => {
    const impDir = mkdtempSync(path.join(tmpdir(), "sentry-import-test-"));
    try {
      const secretHash = await hashPassword("correct horse battery");
      writeFileSync(
        path.join(impDir, "users.local.json"),
        JSON.stringify([{ username: "ada", name: "Ada Admin", role: "owner", passwordHash: secretHash }]),
      );
      writeFileSync(path.join(impDir, "thresholds.local.json"), JSON.stringify({ stuck: { warnAt: 3, dangerAt: 9 } }));
      writeFileSync(
        path.join(impDir, "audit.local.json"),
        JSON.stringify({
          version: 1,
          actionLog: [{ at: "2026-12-16T10:00:00+05:30", user: "ada", kind: "ack", text: "Acked ALR-0001" }],
          loginLog: [{ id: "l1", user: "wrong-pw", name: null, role: null, at: "2026-12-16T10:01:00+05:30", ip: "10.0.0.1", userAgent: "UA", result: "bad_password" }],
        }),
      );

      const { mem, pool } = createPgMemPool();
      const dryLogs: string[] = [];
      const dry = await importScript.importLocalToPostgres({ dir: impDir, dryRun: true, pool, schema: "sentry_imp", log: (m) => dryLogs.push(m) });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.users, 1);
      assert.ok(!dryLogs.join("\n").includes(secretHash), "dry-run must never print password hashes");
      assert.ok(!dryLogs.join("\n").includes("scrypt$"), "dry-run must never print password hashes");

      // Nothing written during dry-run
      const tables = await pool.query("SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'sentry_users'");
      assert.equal(Number(tables.rows[0].n), 0);

      const realLogs: string[] = [];
      const real = await importScript.importLocalToPostgres({ dir: impDir, dryRun: false, pool, schema: "sentry_imp", log: (m) => realLogs.push(m) });
      assert.equal(real.dryRun, false);
      assert.ok(!realLogs.join("\n").includes(secretHash), "import must never print password hashes");
      assert.ok(!realLogs.join("\n").includes("scrypt$"), "import must never print password hashes");
      assert.deepEqual([...mem.public.listTables()].map((t) => t.name), []);
      assert.ok(mem.getSchema("sentry_imp"), "imported tables must live in target schema");

      const pgBackend = createPostgresStorage({ pool, schema: "sentry_imp" });
      const users = await pgBackend.users.loadUsers();
      assert.equal(users?.[0].passwordHash, secretHash);
      const audit = await pgBackend.audit.loadAudit();
      assert.equal(audit.snapshot?.loginLog[0].user, "(hidden)");
      const th = await pgBackend.thresholds.loadRaw();
      assert.deepEqual((th.raw as Record<string, unknown>).stuck, { warnAt: 3, dangerAt: 9 });
    } finally {
      rmSync(impDir, { recursive: true, force: true });
    }
  });

  // Run the full storage contract against BOTH SQLite/JSON and Postgres (pg-mem)
  await runStorageContractSuite("sqlite", async () => {
    const testDir = mkdtempSync(path.join(tmpdir(), "sentry-contract-sqlite-"));
    const prevCwd = process.cwd();
    closeDb();
    process.chdir(testDir);
    delete process.env.STORAGE;
    const backend = createSqliteJsonStorage();
    return {
      backend,
      countHeartbeats: async () => Number((db().prepare("SELECT count(*) AS n FROM ingest_heartbeats").get() as { n: number }).n),
      cleanup: async () => {
        await backend.close();
        process.chdir(prevCwd);
        try {
          rmSync(testDir, { recursive: true, force: true });
        } catch {
          // Windows WAL cleanup grace
        }
      },
    };
  });

  await runStorageContractSuite("pg-mem", async () => {
    const { pool } = createPgMemPool();
    const backend = createPostgresStorage({ pool });
    return {
      backend,
      countHeartbeats: async () => Number((await pool.query<{ n: string | number }>('SELECT count(*) AS n FROM "sentry".ingest_heartbeats')).rows[0].n),
      cleanup: async () => {
        await backend.close();
      },
    };
  });

  await test("end-to-end SENTRY_MODE=web + STORAGE=postgres ingest -> overview -> logs -> detection", async () => {
    const { pool } = createPgMemPool();
    process.env.STORAGE = "postgres";
    process.env.SENTRY_MODE = "web";
    process.env.INGEST_SECRET = "e2e-pg-ingest-secret-0123456789abcd";
    setPostgresPoolForTests(pool);
    resetStorageForTests();

    const ingestMod = await load<typeof import("../ingest")>("../ingest.ts");
    const route = await load<typeof import("../../app/api/ingest/heartbeat/route")>("../../app/api/ingest/heartbeat/route.ts");
    const overviewMod = await load<typeof import("../overview")>("../overview.ts");
    const logsMod = await load<typeof import("../logs")>("../logs.ts");
    const monitorMod = await load<typeof import("../monitor")>("../monitor.ts");
    const { runDetection } = await load<typeof import("../detect/engine")>("../detect/engine.ts");

    ingestMod.resetIngestSecurityState();
    monitorMod.resetMonitorState();
    const now = Date.now();
    setClockForTests(() => now);

    const payload = {
      collectorId: "office-e2e",
      atMs: now,
      probes: [{ target: "http:samvadia-api", label: "Samvadia /health", health: "ok", reason: "200 in 8 ms", systems: ["samvadia-api"], value: 8, at: now }],
      systems: { "samvadia-api": { health: "ok", reason: "200 in 8 ms", parts: [] } },
      logs: [{ id: "e2e-1", at: new Date(now).toISOString(), system: "samvadia-api", level: "error", message: "e2e error" }],
      ops: {
        samvadia: {
          configured: true,
          summary: makeSummary({
            stuck: [],
            checks: [
              { id: "db", label: "Database", ok: true, lastOkAt: new Date(now).toISOString(), lastError: null, detail: null },
              { id: "octopus", label: "Octopus", ok: true, lastOkAt: new Date(now).toISOString(), lastError: null, detail: "ok" },
            ],
          }),
          problem: null,
        },
      },
    };
    const rawBody = JSON.stringify(payload);
    const signed = ingestMod.signIngestPayload(rawBody, process.env.INGEST_SECRET, now);
    const res = await route.POST(
      new Request("https://sentry.example.com/api/ingest/heartbeat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "10.20.0.1",
          [ingestMod.INGEST_TIMESTAMP_HEADER]: signed.timestamp,
          [ingestMod.INGEST_SIGNATURE_HEADER]: signed.signature,
        },
        body: rawBody,
      }),
    );
    assert.equal(res.status, 200);

    const ov = await overviewMod.getOverview(null, "24h");
    assert.equal(ov.counts.storiesIn, 25);
    assert.equal(ov.systems.find((s) => s.id === "samvadia-api")?.health, "ok");
    const logPage = await logsMod.queryLogs(logsMod.parseLogQuery(new URLSearchParams("range=all")));
    assert.equal(logPage.total, 1);
    assert.equal(logPage.entries[0].id, "ingest:office-e2e-e2e-1");

    const det = await runDetection(await monitorMod.detectionContext(now));
    assert.equal(det.fired.length, 0);
  });

  // Keep existing sqlite default check reference intact
  await test("default storage is sqlite/json and works in cwd", async () => {
    delete process.env.STORAGE;
    setPostgresPoolForTests(null);
    resetStorageForTests();
    assert.equal(storageBackendName(), "sqlite");
    assert.equal(storage().kind, "sqlite");
    const conn = db();
    assert.ok(conn);
    assert.equal(existsSync(path.join(dir, "sentry.local.db")), true);
  });
} finally {
  setClockForTests(null);
  setPostgresPoolForTests(null);
  resetStorageForTests();
  if (prevStorage === undefined) delete process.env.STORAGE;
  else process.env.STORAGE = prevStorage;
  if (prevMode === undefined) delete process.env.SENTRY_MODE;
  else process.env.SENTRY_MODE = prevMode;
  if (prevSecret === undefined) delete process.env.INGEST_SECRET;
  else process.env.INGEST_SECRET = prevSecret;
  closeDb();
  process.chdir(tmpdir());
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows WAL cleanup grace
  }
}

console.log(`storage.test: ${passed} passed`);
