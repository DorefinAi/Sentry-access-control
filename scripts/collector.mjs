#!/usr/bin/env node
// Office collector: runs Sentry's local probes every 30 s, gathers recent log lines and ops
// state, signs the snapshot with HMAC-SHA256 (INGEST_SECRET), and POSTs it to SENTRY_INGEST_URL.
// Retries with exponential backoff and never crashes on transient or configuration failures.
//
// Usage:
//   SENTRY_INGEST_URL=https://sentry.example.com/api/ingest/heartbeat INGEST_SECRET=... node scripts/collector.mjs
//   node scripts/collector.mjs --once
// Required at runtime when invoked via `node scripts/collector.mjs` so `@/*` and extensionless `.ts` imports in `src/server/*` resolve.
import "./test-resolve.mjs";
import { createHmac } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_INTERVAL_MS = 30_000;
const POST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_BACKOFF_MS = 300_000;
const RECENT_LOGS_LIMIT = 200;

export function signHeartbeat(rawBody, secret, timestampMs = Date.now()) {
  const timestamp = String(Math.floor(timestampMs));
  const signature = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return {
    "x-sentry-timestamp": timestamp,
    "x-sentry-signature": signature,
  };
}

export function computeBackoffMs(attempt, baseMs = BASE_RETRY_DELAY_MS, maxMs = MAX_BACKOFF_MS) {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.floor(Math.random() * Math.min(500, Math.max(50, exp * 0.2)));
  return Math.min(maxMs, exp + jitter);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRecentLogsSafe(dbMod) {
  try {
    const conn = dbMod.db();
    const rows = conn
      .prepare(
        "SELECT source, src_id, at, system, level, logger, message, slug, item_id, fields FROM logs ORDER BY at_ms DESC, seq DESC LIMIT ?",
      )
      .all(RECENT_LOGS_LIMIT);
    return rows.map((r) => {
      let fields;
      try {
        fields = r.fields ? JSON.parse(r.fields) : undefined;
      } catch {
        fields = undefined;
      }
      return {
        id: `${r.source}-${r.src_id}`,
        at: r.at,
        system: r.system,
        level: r.level,
        ...(r.logger ? { logger: r.logger } : {}),
        message: r.message,
        ...(r.slug ? { slug: r.slug } : {}),
        ...(r.item_id ? { itemId: r.item_id } : {}),
        ...(fields ? { fields } : {}),
      };
    });
  } catch {
    return [];
  }
}

export async function buildSnapshot(now = Date.now()) {
  const [probesMod, monitorMod, pullMod, logSyncMod, dbMod, timeMod, catalogMod] = await Promise.all([
    import("../src/server/probes/probes.ts"),
    import("../src/server/monitor.ts"),
    import("../src/server/ops/pull.ts"),
    import("../src/server/logSync.ts"),
    import("../src/server/db.ts"),
    import("../src/server/time.ts"),
    import("../src/server/catalog.ts"),
  ]);

  const ts = now ?? timeMod.nowMs();

  try {
    await pullMod.pullAllOps();
  } catch (err) {
    console.error(`[collector] pullAllOps failed: ${err instanceof Error ? err.message : err}`);
  }

  try {
    await logSyncMod.syncAll();
  } catch (err) {
    console.error(`[collector] syncAll failed: ${err instanceof Error ? err.message : err}`);
  }

  const deps = await probesMod.defaultProbeDeps(ts);
  let probes = [];
  try {
    probes = await probesMod.runProbes(deps);
  } catch (err) {
    console.error(`[collector] runProbes failed: ${err instanceof Error ? err.message : err}`);
  }

  const noDataReasons = new Map();
  await Promise.all(
    catalogMod.SYSTEM_IDS.map(async (id) => {
      noDataReasons.set(id, await monitorMod.noDataReason(id, ts));
    }),
  );
  const systems = probesMod.composeSystems(probes, (id) => noDataReasons.get(id) ?? "Not measured yet");
  const logs = readRecentLogsSafe(dbMod);
  const collectorId = (process.env.SENTRY_COLLECTOR_ID?.trim() || os.hostname() || "office").slice(0, 64);

  return {
    collectorId,
    atMs: ts,
    probes,
    systems,
    logs,
    ops: deps.ops,
  };
}

export function validateIngestUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return { ok: true, url: parsed.href };
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      const isLoopback =
        host === "localhost" ||
        host === "::1" ||
        host === "[::1]" ||
        /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
      if (isLoopback) return { ok: true, url: parsed.href };
      return { ok: false, error: "SENTRY_INGEST_URL must use https:// unless targeting localhost or loopback." };
    }
    return { ok: false, error: "SENTRY_INGEST_URL must use https:// (or http:// for localhost/loopback)." };
  } catch {
    return { ok: false, error: "SENTRY_INGEST_URL is not a valid URL." };
  }
}

export async function postSnapshotWithRetry(
  url,
  secret,
  snapshot,
  {
    fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
    maxRetries = MAX_RETRIES,
    baseDelayMs = BASE_RETRY_DELAY_MS,
    now = () => Date.now(),
  } = {},
) {
  const checkedUrl = validateIngestUrl(url);
  if (!checkedUrl.ok) {
    return { ok: false, status: 0, error: checkedUrl.error };
  }
  const rawBody = JSON.stringify(snapshot);
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const signHeaders = signHeartbeat(rawBody, secret, now());
    try {
      const res = await fetchImpl(checkedUrl.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signHeaders,
        },
        body: rawBody,
        redirect: "error",
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: true, status: res.status };
      }
      const errText = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === maxRetries) {
        return { ok: false, status: res.status, error: errText.slice(0, 200) || `HTTP ${res.status}` };
      }
      const retryAfterSec = Number(res.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(MAX_BACKOFF_MS, retryAfterSec * 1000)
          : computeBackoffMs(attempt, baseDelayMs);
      await sleep(delayMs);
    } catch (err) {
      if (attempt === maxRetries) {
        return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
      }
      await sleep(computeBackoffMs(attempt, baseDelayMs));
    }
  }
  return { ok: false, status: 0, error: "Exhausted retries" };
}

function validateConfig() {
  const rawUrl = process.env.SENTRY_INGEST_URL?.trim() ?? "";
  const secret = process.env.INGEST_SECRET?.trim() ?? "";
  if (!rawUrl || !secret) {
    return { ok: false, error: "SENTRY_INGEST_URL and INGEST_SECRET must be set." };
  }
  const checked = validateIngestUrl(rawUrl);
  if (!checked.ok) return checked;
  return { ok: true, url: checked.url, secret };
}

export async function collectAndSendOnce(opts = {}) {
  const cfg = validateConfig();
  if (!cfg.ok) {
    console.error(`[collector] ${cfg.error}`);
    return { ok: false, error: cfg.error };
  }
  try {
    const snapshot = await buildSnapshot();
    const res = await postSnapshotWithRetry(cfg.url, cfg.secret, snapshot, opts);
    if (res.ok) {
      console.log(
        `[collector] sent heartbeat (${snapshot.probes.length} probes, ${snapshot.logs.length} logs) -> HTTP ${res.status}`,
      );
    } else {
      console.error(`[collector] ingest failed (HTTP ${res.status}): ${res.error}`);
    }
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[collector] round error: ${msg}`);
    return { ok: false, status: 0, error: msg };
  }
}

export async function runCollectorLoop() {
  const intervalRaw = Number(process.env.SENTRY_COLLECTOR_INTERVAL_MS);
  const intervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 1000 ? intervalRaw : DEFAULT_INTERVAL_MS;
  const once = process.argv.includes("--once");

  let stopping = false;
  let timer = null;
  const stop = () => {
    stopping = true;
    if (timer) clearTimeout(timer);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("uncaughtException", (err) => {
    console.error(`[collector] uncaughtException (continuing): ${err instanceof Error ? err.message : err}`);
  });
  process.on("unhandledRejection", (err) => {
    console.error(`[collector] unhandledRejection (continuing): ${err instanceof Error ? err.message : err}`);
  });

  if (once) {
    await collectAndSendOnce();
    return;
  }

  let consecutiveFailures = 0;
  const tick = async () => {
    if (stopping) return;
    const res = await collectAndSendOnce();
    if (res.ok) consecutiveFailures = 0;
    else consecutiveFailures = Math.min(consecutiveFailures + 1, 6);

    if (stopping) return;
    const extraBackoff = consecutiveFailures > 0 ? computeBackoffMs(consecutiveFailures - 1, 5_000, MAX_BACKOFF_MS) : 0;
    const waitMs = Math.max(intervalMs, extraBackoff);
    timer = setTimeout(() => {
      void tick();
    }, waitMs);
  };

  await tick();
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  void runCollectorLoop();
}
