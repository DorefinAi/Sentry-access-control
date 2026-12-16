// Tests for Phase 4 & security fixes: signed heartbeat ingest, generic 401, replay 409,
// body limits (413), per-IP rate limiting (429), timestamp validation/clamping, JSON caps &
// ops.summary validation, control-char stripping, slug/itemId validation, log id namespacing,
// SENTRY_MODE=web stale/missing snapshot override + collector-silent critical alert, and collector.
// Run: node --no-warnings --import ./scripts/test-resolve.mjs src/server/ingest.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "sentry-ingest-test-"));
process.chdir(dir);

const load = async <T>(rel: string): Promise<T> => (await import(new URL(rel, import.meta.url).href)) as T;
const ingest = await load<typeof import("./ingest")>("./ingest.ts");
const route = await load<typeof import("../app/api/ingest/heartbeat/route")>("../app/api/ingest/heartbeat/route.ts");
const monitor = await load<typeof import("./monitor")>("./monitor.ts");
const moment = await load<typeof import("./moment")>("./moment.ts");
const logs = await load<typeof import("./logs")>("./logs.ts");
const alerts = await load<typeof import("./alerts")>("./alerts.ts");
const { runDetection } = await load<typeof import("./detect/engine")>("./detect/engine.ts");
const health = await load<typeof import("./probes/health")>("./probes/health.ts");
const { storage } = await load<typeof import("./storage")>("./storage/index.ts");
const { db, closeDb } = await load<typeof import("./db")>("./db.ts");
const { setClockForTests } = await load<typeof import("./time")>("./time.ts");
const collector = (await import(new URL("../../scripts/collector.mjs", import.meta.url).href)) as {
  signHeartbeat: (rawBody: string, secret: string, tsMs?: number) => Record<string, string>;
  validateIngestUrl: (rawUrl: string) => { ok: boolean; url?: string; error?: string };
  postSnapshotWithRetry: (
    url: string,
    secret: string,
    snapshot: unknown,
    opts?: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; maxRetries?: number; baseDelayMs?: number; now?: () => number },
  ) => Promise<{ ok: boolean; status: number; error?: string }>;
};

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const SECRET = "ingest-test-secret-0123456789abcdef";
const prevSecret = process.env.INGEST_SECRET;
const prevMode = process.env.SENTRY_MODE;
const prevStaleSec = process.env.INGEST_STALE_SECONDS;

function makeSamplePayload(atMs = Date.now(), over: Record<string, unknown> = {}) {
  return {
    collectorId: "office-pc-1",
    atMs,
    probes: [
      {
        target: "http:samvadia-api",
        label: "Samvadia /health",
        health: "ok",
        reason: "answered 200 in 12 ms",
        systems: ["samvadia-api"],
        value: 12,
        at: atMs,
      },
      {
        target: "http:socia-api",
        label: "Socia /healthz",
        health: "down",
        reason: "not reachable (is it running?)",
        systems: ["socia-api"],
        value: null,
        at: atMs,
      },
    ],
    systems: {
      "samvadia-api": { health: "ok", reason: "answered 200 in 12 ms", parts: [] },
      "socia-api": { health: "down", reason: "not reachable (is it running?)", parts: [] },
    },
    logs: [
      {
        id: "samvadia-9001",
        at: new Date(atMs - 1000).toISOString(),
        system: "samvadia-api",
        level: "error",
        logger: "tasks",
        message: "FTP upload failed with Bearer supersecrettoken123456",
        slug: "story-1",
      },
    ],
    ...over,
  };
}

function makeSignedRequest(
  bodyObj: unknown,
  opts: { secret?: string; tsMs?: number; rawBody?: string; headers?: Record<string, string>; ip?: string } = {},
) {
  const rawBody = opts.rawBody ?? JSON.stringify(bodyObj);
  const tsMs = opts.tsMs ?? Date.now();
  const signed = ingest.signIngestPayload(rawBody, opts.secret ?? SECRET, tsMs);
  const headers = new Headers({
    "content-type": "application/json",
    "x-forwarded-for": opts.ip ?? "10.10.0.1",
    [ingest.INGEST_TIMESTAMP_HEADER]: signed.timestamp,
    [ingest.INGEST_SIGNATURE_HEADER]: signed.signature,
    ...opts.headers,
  });
  return new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
    method: "POST",
    headers,
    body: rawBody,
  });
}

try {
  await test("SENTRY_MODE=web before any heartbeat shows unknown with 'No heartbeat received yet'", async () => {
    monitor.resetMonitorState();
    process.env.SENTRY_MODE = "web";
    const t0 = Date.now();

    const latest = await monitor.latestProbes(t0);
    assert.equal(latest.at, null);
    assert.deepEqual(latest.probes, []);
    assert.equal(latest.systems?.["samvadia-api"].health, "unknown");
    assert.equal(latest.systems?.["samvadia-api"].reason, "No heartbeat received yet");

    const round = await monitor.probeRound();
    assert.equal(round["socia-api"].health, "unknown");
    assert.equal(round["socia-api"].reason, "No heartbeat received yet");

    const ctx = await monitor.detectionContext(t0);
    assert.equal(ctx.systems["samvadia-api"].health, "unknown");
    assert.equal(ctx.systems["samvadia-api"].reason, "No heartbeat received yet");
    assert.equal(ctx.ops.samvadia.problem, "No heartbeat received yet");

    const m = await moment.liveMoment(t0);
    assert.equal(m.systems["samvadia-api"].health, "unknown");
    assert.equal(m.systems["samvadia-api"].reason, "No heartbeat received yet");

    delete process.env.SENTRY_MODE;
    monitor.resetMonitorState();
  });

  await test("unsigned, invalid, and out-of-window requests all return one generic 401 body", async () => {
    ingest.resetIngestSecurityState();
    delete process.env.INGEST_SECRET;
    const noSecretRes = await route.POST(makeSignedRequest(makeSamplePayload(), { ip: "10.1.0.1" }));
    assert.equal(noSecretRes.status, 503);

    process.env.INGEST_SECRET = SECRET;
    const rawBody = JSON.stringify(makeSamplePayload());

    const unsigned = await route.POST(
      new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.1.0.2" },
        body: rawBody,
      }),
    );
    const noSig = await route.POST(
      new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.1.0.3", "x-sentry-timestamp": String(Date.now()) },
        body: rawBody,
      }),
    );
    const badTs = await route.POST(
      new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "10.1.0.4",
          "x-sentry-timestamp": "not-a-timestamp",
          "x-sentry-signature": "0".repeat(64),
        },
        body: rawBody,
      }),
    );
    const badSig = await route.POST(makeSignedRequest(makeSamplePayload(), { secret: "wrong-secret", ip: "10.1.0.5" }));
    const now = Date.now();
    const oldRes = await route.POST(makeSignedRequest(makeSamplePayload(now), { tsMs: now - 301_000, ip: "10.1.0.6" }));
    const futureRes = await route.POST(makeSignedRequest(makeSamplePayload(now), { tsMs: now + 301_000, ip: "10.1.0.7" }));

    const bodies = await Promise.all(
      [unsigned, noSig, badTs, badSig, oldRes, futureRes].map(async (r) => {
        assert.equal(r.status, 401);
        return (await r.json()) as { error: string; message: string };
      }),
    );
    for (const b of bodies) {
      assert.deepEqual(b, { error: "unauthorized", message: "Unauthorized." });
    }

    // Tampered body & tampered timestamp
    const signed = ingest.signIngestPayload(rawBody, SECRET, now);
    const tamperedBody = await route.POST(
      new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "10.1.0.8",
          "x-sentry-timestamp": signed.timestamp,
          "x-sentry-signature": signed.signature,
        },
        body: rawBody.replace("office-pc-1", "evil-pc"),
      }),
    );
    assert.equal(tamperedBody.status, 401);
    assert.deepEqual(await tamperedBody.json(), { error: "unauthorized", message: "Unauthorized." });
  });

  await test("oversize body (> 1 MB) rejected with 413 via Content-Length and stream cap without reading oversized body", async () => {
    ingest.resetIngestSecurityState();
    process.env.INGEST_SECRET = SECRET;
    const now = Date.now();

    // 1. Oversize Content-Length header -> 413 BEFORE stream is read
    const unreadStream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
    });
    const clReq = new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(ingest.MAX_INGEST_BODY_BYTES + 1),
        "x-forwarded-for": "10.2.0.1",
        "x-sentry-timestamp": String(now),
        "x-sentry-signature": "a".repeat(64),
      },
      body: unreadStream,
      duplex: "half",
    } as RequestInit);
    let clReaderCalled = false;
    assert.ok(clReq.body);
    const origClGetReader = clReq.body.getReader.bind(clReq.body);
    (clReq.body as ReadableStream<Uint8Array>).getReader = ((...args: unknown[]) => {
      clReaderCalled = true;
      return origClGetReader(...(args as []));
    }) as ReadableStream<Uint8Array>["getReader"];
    const clRes = await route.POST(clReq);
    assert.equal(clRes.status, 413);
    assert.equal(clReaderCalled, false, "stream must not be read when Content-Length exceeds 1 MB");

    // 2. Missing signature headers -> 401 BEFORE stream is read
    const unauthStream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
    });
    const noAuthReq = new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "10.2.0.2" },
      body: unauthStream,
      duplex: "half",
    } as RequestInit);
    let unauthReaderCalled = false;
    assert.ok(noAuthReq.body);
    const origUnauthGetReader = noAuthReq.body.getReader.bind(noAuthReq.body);
    (noAuthReq.body as ReadableStream<Uint8Array>).getReader = ((...args: unknown[]) => {
      unauthReaderCalled = true;
      return origUnauthGetReader(...(args as []));
    }) as ReadableStream<Uint8Array>["getReader"];
    const noAuthRes = await route.POST(noAuthReq);
    assert.equal(noAuthRes.status, 401);
    assert.equal(unauthReaderCalled, false, "stream must not be read when signature headers are missing");

    // 3. Absent/lying Content-Length with > 1 MB streamed body -> 413 during stream read
    const hugeBody = "x".repeat(ingest.MAX_INGEST_BODY_BYTES + 256);
    const signedHuge = ingest.signIngestPayload(hugeBody, SECRET, now);
    const streamRes = await route.POST(
      new Request("http://127.0.0.1:3005/api/ingest/heartbeat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "100", // lying header
          "x-forwarded-for": "10.2.0.3",
          [ingest.INGEST_TIMESTAMP_HEADER]: signedHuge.timestamp,
          [ingest.INGEST_SIGNATURE_HEADER]: signedHuge.signature,
        },
        body: hugeBody,
      }),
    );
    assert.equal(streamRes.status, 413);
  });

  await test("replay protection: duplicate signature and non-monotonic collector time return 409", async () => {
    ingest.resetIngestSecurityState();
    process.env.INGEST_SECRET = SECRET;
    const now = Date.now();
    const req1 = makeSignedRequest(makeSamplePayload(now - 5000, { collectorId: "replay-pc" }), { tsMs: now - 5000, ip: "10.3.0.1" });
    const req1Clone = req1.clone();

    assert.equal((await route.POST(req1)).status, 200);
    // Exact duplicate signature within 5-minute window -> 409
    const dupRes = await route.POST(req1Clone);
    assert.equal(dupRes.status, 409);

    // Older or equal timestamp for same collectorId with a different signature -> 409
    const olderRes = await route.POST(
      makeSignedRequest(makeSamplePayload(now - 6000, { collectorId: "replay-pc" }), { tsMs: now - 4000, ip: "10.3.0.1" }),
    );
    assert.equal(olderRes.status, 409);

    const olderHeaderRes = await route.POST(
      makeSignedRequest(makeSamplePayload(now - 3000, { collectorId: "replay-pc" }), { tsMs: now - 6000, ip: "10.3.0.1" }),
    );
    assert.equal(olderHeaderRes.status, 409);

    // Strictly newer timestamp for same collectorId -> 200
    const newerRes = await route.POST(
      makeSignedRequest(makeSamplePayload(now - 1000, { collectorId: "replay-pc" }), { tsMs: now - 1000, ip: "10.3.0.1" }),
    );
    assert.equal(newerRes.status, 200);
  });

  await test("per-IP rate limit rejects with 429 and failed signatures count harder", async () => {
    ingest.resetIngestSecurityState();
    process.env.INGEST_SECRET = SECRET;
    const ip = "10.4.0.99";

    // 5 failed signatures (5 * 12 = 60 weight) should lock the IP
    for (let i = 0; i < 5; i++) {
      const bad = await route.POST(makeSignedRequest(makeSamplePayload(), { secret: "wrong", ip }));
      assert.equal(bad.status, 401);
    }

    // Next request (even with a valid signature!) is rejected with 429 + Retry-After
    const locked = await route.POST(makeSignedRequest(makeSamplePayload(), { ip }));
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get("retry-after")) >= 1);

    // Different IP is unaffected
    const otherOk = await route.POST(makeSignedRequest(makeSamplePayload(), { ip: "10.4.0.100" }));
    assert.equal(otherOk.status, 200);
  });

  await test("body atMs > 5m rejected (400), probe/log times clamped, server clock stored, and future health_spans cannot lock history", async () => {
    ingest.resetIngestSecurityState();
    process.env.INGEST_SECRET = SECRET;
    const now = Date.now();
    setClockForTests(() => now);

    try {
      const futureAtMsRes = await route.POST(
        makeSignedRequest(makeSamplePayload(now + 301_000, { collectorId: "clock-pc" }), { tsMs: now, ip: "10.5.0.1" }),
      );
      assert.equal(futureAtMsRes.status, 400);

      const pastAtMsRes = await route.POST(
        makeSignedRequest(makeSamplePayload(now - 301_000, { collectorId: "clock-pc" }), { tsMs: now + 100, ip: "10.5.0.1" }),
      );
      assert.equal(pastAtMsRes.status, 400);

      // Poison health_spans with a bogus future timestamp row for samvadia-api
      db()
        .prepare("INSERT INTO health_spans (target, health, reason, from_ms, to_ms) VALUES ('samvadia-api', 'down', 'future poison', ?, ?)")
        .run(now + 3_600_000, now + 3_600_000);

      // Send payload with slightly skewed body atMs (-10 s) and out-of-range probe.at (+1 day) and log.at (-1 day)
      const payload = makeSamplePayload(now - 10_000, {
        collectorId: "clock-pc",
        probes: [
          {
            target: "http:samvadia-api",
            label: "Samvadia /health",
            health: "ok",
            reason: "ok",
            systems: ["samvadia-api"],
            at: now + 86_400_000,
          },
        ],
        logs: [
          {
            id: "l1",
            at: new Date(now - 86_400_000).toISOString(),
            system: "samvadia-api",
            level: "info",
            message: "old log time",
          },
        ],
      });
      const okRes = await route.POST(makeSignedRequest(payload, { tsMs: now + 200, ip: "10.5.0.1" }));
      assert.equal(okRes.status, 200);

      const latest = (await storage().ingest.latestHeartbeat())!;
      // Stored times use server clock `now`
      assert.equal(latest.atMs, now);
      assert.equal(latest.receivedAtMs, now);
      // probe.at and log.at clamped to within 5 minutes of now
      assert.equal(latest.probes[0].at, now + ingest.REPLAY_WINDOW_MS);
      assert.equal(Date.parse(latest.logs[0].at), now - ingest.REPLAY_WINDOW_MS);
      // Real sample at `now` was NOT locked out by the future poison span
      assert.equal((await health.healthAt("samvadia-api", now))?.health, "ok");
    } finally {
      setClockForTests(null);
    }
  });

  await test("JSON caps, malformed ops.summary rejection, control-char stripping, slug/itemId validation, and log id namespacing", async () => {
    ingest.resetIngestSecurityState();
    process.env.INGEST_SECRET = SECRET;
    const now = Date.now();

    // Seed a local samvadia log row with src_id = '9001' to prove no collision with forged ingest log id 'samvadia-9001'
    db()
      .prepare(
        "INSERT OR IGNORE INTO logs (source, src_id, at_ms, at, system, level, logger, message, slug, item_id, fields) VALUES ('samvadia', '9001', ?, ?, 'samvadia-api', 'info', 'local', 'local original row', NULL, NULL, NULL)",
      )
      .run(now - 5000, new Date(now - 5000).toISOString());

    // Malformed ops.summary (missing required arrays / wrong shape) -> 400
    const badOps = makeSamplePayload(now, {
      collectorId: "val-pc",
      ops: { samvadia: { configured: true, summary: { bad: true, nested: { a: 1 } }, problem: null } },
    });
    assert.equal((await route.POST(makeSignedRequest(badOps, { tsMs: now, ip: "10.6.0.1" }))).status, 400);

    // Deeply nested ops.summary -> 400
    const deepOps = makeSamplePayload(now, {
      collectorId: "val-pc",
      ops: {
        samvadia: {
          configured: true,
          summary: {
            generatedAt: new Date(now).toISOString(),
            date: "2026-12-16",
            phase: 1,
            processes: [],
            checks: [],
            stages: [],
            flow: { storiesIn: 1 },
            extra: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } },
          },
        },
      },
    });
    assert.equal((await route.POST(makeSignedRequest(deepOps, { tsMs: now + 1, ip: "10.6.0.1" }))).status, 400);

    // Valid ops.summary + 250 probes (capped to 200) + control chars + invalid slug/itemId + forged 'samvadia-9001' id
    const manyProbes = Array.from({ length: 250 }, (_, i) => ({
      target: `http:p-${i}`,
      label: `Probe\x00\x1b[31m ${i}`,
      health: "ok",
      reason: `ok\x07`,
      systems: ["samvadia-api"],
      at: now,
    }));
    const goodPayload = makeSamplePayload(now, {
      collectorId: "ns-pc-1",
      probes: manyProbes,
      systems: {
        "samvadia-api": { health: "ok", reason: "ok\x00\x07", parts: manyProbes.slice(0, 40) },
      },
      logs: [
        {
          id: "samvadia-9001",
          at: new Date(now - 1000).toISOString(),
          system: "samvadia-api",
          level: "error",
          logger: "jobs\x00\n",
          message: "FTP failed\x07 with Bearer supersecrettoken123456",
          slug: "bad/slug<script>",
          itemId: "good-item_1.2",
          fields: { "k\x00": "v\x1b" },
        },
        {
          id: "valid-slug-log",
          at: new Date(now - 500).toISOString(),
          system: "samvadia-api",
          level: "info",
          message: "valid slug",
          slug: "271026_JPR_RAIN-1.0",
          itemId: "bad item id!",
        },
      ],
      ops: {
        samvadia: {
          configured: true,
          summary: {
            generatedAt: new Date(now).toISOString(),
            date: "2026-12-16",
            phase: 1,
            processes: [],
            checks: [{ id: "db", label: "DB\x00", ok: true, lastOkAt: new Date(now).toISOString(), lastError: null, detail: "ok\x07" }],
            stages: [],
            flow: { storiesIn: 10 },
            hourly: [],
            stuck: [
              { slug: "bad/stuck", headline: "x", stage: "ftp", since: new Date(now).toISOString(), minutes: 5 },
              { slug: "good_stuck-1", headline: "hi\x00", stage: "ftp", since: new Date(now).toISOString(), minutes: 5 },
            ],
            failures: [],
            queues: [],
          },
          problem: null,
        },
      },
    });
    const okRes = await route.POST(makeSignedRequest(goodPayload, { tsMs: now + 2, ip: "10.6.0.1" }));
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { probesCount: number };
    assert.equal(body.probesCount, 200, "probes must be capped at 200");

    const latest = (await storage().ingest.latestHeartbeat())!;
    assert.equal(latest.systems["samvadia-api"].parts.length, 20, "system parts capped at 20");
    assert.equal(latest.probes[0].label, "Probe[31m 0");
    assert.equal(latest.systems["samvadia-api"].reason, "ok");
    assert.equal(latest.ops?.samvadia?.summary?.checks[0].label, "DB");
    assert.deepEqual(
      latest.ops?.samvadia?.summary?.stuck.map((s) => s.slug),
      ["good_stuck-1"],
    );

    // Local samvadia-9001 is untouched; ingested row is namespaced under ingest:ns-pc-1
    assert.equal((await logs.getLog("samvadia-9001")).message, "local original row");
    const ingestedLog = await logs.getLog("ingest:ns-pc-1-samvadia-9001");
    assert.equal(ingestedLog.slug, null, "invalid slug must be dropped");
    assert.equal(ingestedLog.itemId, "good-item_1.2");
    assert.equal(ingestedLog.logger, "jobs");
    assert.deepEqual(ingestedLog.fields, { k: "v" });
    assert.doesNotMatch(ingestedLog.message, /supersecrettoken123456/);
    assert.equal((await logs.getLog("ingest:ns-pc-1-valid-slug-log")).slug, "271026_JPR_RAIN-1.0");
    assert.equal((await logs.getLog("ingest:ns-pc-1-valid-slug-log")).itemId, null, "invalid itemId must be dropped");
  });

  await test("SENTRY_MODE=web stale snapshot overrides systems to unknown and triggers/resolves collector-silent critical alert", async () => {
    ingest.resetIngestSecurityState();
    monitor.resetMonitorState();
    process.env.INGEST_SECRET = SECRET;
    process.env.SENTRY_MODE = "web";
    process.env.INGEST_STALE_SECONDS = "90";

    const t0 = Date.now() + 10_000;
    setClockForTests(() => t0);

    // Ingest fresh heartbeat at t0 (with forged old collector atMs = t0 - 200_000 — server receivedAtMs is t0!)
    const freshRes = await route.POST(
      makeSignedRequest(makeSamplePayload(t0 - 200_000, { collectorId: "stale-test-pc" }), { tsMs: t0, ip: "10.7.0.1" }),
    );
    assert.equal(freshRes.status, 200);

    // At t0 + 30s: fresh because receivedAtMs is t0 (ignoring old collector atMs)
    const tFresh = t0 + 30_000;
    assert.equal((await monitor.latestProbes(tFresh)).systems?.["samvadia-api"].health, "ok");
    assert.equal((await monitor.probeRound({ ...(await monitor.detectionContext(tFresh)), now: tFresh } as unknown as Parameters<typeof monitor.probeRound>[0]))["samvadia-api"].health, "ok");
    assert.equal((await moment.liveMoment(tFresh)).systems["samvadia-api"].health, "ok");

    // At t0 + 120s (> 90s): all 4 paths override every system to unknown with "Office collector silent for 120 s"
    const tStale = t0 + 120_000;
    const lp = await monitor.latestProbes(tStale);
    assert.equal(lp.systems?.["samvadia-api"].health, "unknown");
    assert.equal(lp.systems?.["samvadia-api"].reason, "Office collector silent for 120 s");
    assert.equal(lp.systems?.["socia-api"].health, "unknown");
    assert.equal(lp.systems?.["socia-api"].reason, "Office collector silent for 120 s");
    assert.deepEqual(lp.probes, []);

    const roundStale = await monitor.probeRound({ ...(await monitor.detectionContext(tStale)), now: tStale } as unknown as Parameters<typeof monitor.probeRound>[0]);
    assert.equal(roundStale["samvadia-api"].health, "unknown");
    assert.equal(roundStale["samvadia-api"].reason, "Office collector silent for 120 s");

    const ctxStale = await monitor.detectionContext(tStale);
    assert.equal(ctxStale.systems["samvadia-api"].health, "unknown");
    assert.equal(ctxStale.systems["samvadia-api"].reason, "Office collector silent for 120 s");

    const mStale = await moment.liveMoment(tStale);
    assert.equal(mStale.systems["samvadia-api"].health, "unknown");
    assert.equal(mStale.systems["samvadia-api"].reason, "Office collector silent for 120 s");

    // Detection raises critical alert for silent collector
    const fired = (await runDetection(ctxStale)).fired;
    assert.equal(fired.length, 1);
    const silentAlert = await alerts.getAlert(fired[0]);
    assert.equal(silentAlert.ruleId, "collector-silent");
    assert.equal(silentAlert.severity, "critical");
    assert.match(silentAlert.title, /Office collector silent for 120 s/);

    // Heartbeats resume at t0 + 130s -> detection resolves the alert after CLEAR_ROUNDS
    const tResume = t0 + 130_000;
    setClockForTests(() => tResume);
    const resumeRes = await route.POST(
      makeSignedRequest(makeSamplePayload(tResume, { collectorId: "stale-test-pc" }), { tsMs: tResume, ip: "10.7.0.1" }),
    );
    assert.equal(resumeRes.status, 200);
    assert.equal((await monitor.latestProbes(tResume)).systems?.["samvadia-api"].health, "ok");

    await runDetection(await monitor.detectionContext(tResume));
    await runDetection(await monitor.detectionContext(tResume + 60_000));
    // Still within 90s of tResume at +60s; send another or check at +80s for 3rd clear round
    const det3 = await runDetection(await monitor.detectionContext(tResume + 80_000));
    assert.ok(det3.resolved.includes(silentAlert.id), "collector-silent alert must auto-resolve when heartbeats resume");
    assert.equal((await alerts.getAlert(silentAlert.id)).state, "resolved");
  });

  await test("collector enforces https (except localhost/loopback), redirect: error, and retry behavior", async () => {
    process.env.INGEST_SECRET = SECRET;
    assert.equal(collector.validateIngestUrl("https://sentry.example.com/api/ingest/heartbeat").ok, true);
    assert.equal(collector.validateIngestUrl("http://127.0.0.1:3005/api/ingest/heartbeat").ok, true);
    assert.equal(collector.validateIngestUrl("http://localhost:3005/api/ingest/heartbeat").ok, true);
    assert.equal(collector.validateIngestUrl("http://sentry.example.com/api/ingest/heartbeat").ok, false);

    const snap = makeSamplePayload(Date.now());
    const rejectedHttp = await collector.postSnapshotWithRetry("http://sentry.example.com/api/ingest/heartbeat", SECRET, snap);
    assert.equal(rejectedHttp.ok, false);
    assert.match(rejectedHttp.error ?? "", /https/i);

    let seenRedirect: RequestRedirect | undefined;
    let calls = 0;
    const okResult = await collector.postSnapshotWithRetry("http://127.0.0.1:3005/api/ingest/heartbeat", SECRET, snap, {
      sleep: async () => undefined,
      baseDelayMs: 1,
      maxRetries: 2,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        calls++;
        seenRedirect = init?.redirect;
        if (calls === 1) return new Response("unavailable", { status: 503 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(okResult.ok, true);
    assert.equal(seenRedirect, "error");
    assert.equal(calls, 2);
  });
} finally {
  setClockForTests(null);
  ingest.resetIngestSecurityState();
  if (prevSecret === undefined) delete process.env.INGEST_SECRET;
  else process.env.INGEST_SECRET = prevSecret;
  if (prevMode === undefined) delete process.env.SENTRY_MODE;
  else process.env.SENTRY_MODE = prevMode;
  if (prevStaleSec === undefined) delete process.env.INGEST_STALE_SECONDS;
  else process.env.INGEST_STALE_SECONDS = prevStaleSec;
  monitor.resetMonitorState();
  closeDb();
  process.chdir(tmpdir());
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows WAL cleanup grace
  }
}

console.log(`ingest.test: ${passed} passed`);
