// Storage layer selection and interface tests:
// - default (STORAGE unset or sqlite) uses SQLite + local JSON files
// - STORAGE=postgres selects the Postgres skeleton without touching SQLite/JSON
// Run: node --no-warnings --import ./scripts/test-resolve.mjs src/server/storage/storage.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "sentry-storage-test-"));
process.chdir(dir);

const load = async <T>(rel: string): Promise<T> => (await import(new URL(rel, import.meta.url).href)) as T;
const { storage, storageBackendName } = await load<typeof import("./index")>("./index.ts");
const { POSTGRES_SCHEMA } = await load<typeof import("./postgres")>("./postgres.ts");
const { closeDb, db } = await load<typeof import("../db")>("../db.ts");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

const prevStorage = process.env.STORAGE;
try {
  await test("default storage is sqlite/json and works in cwd", async () => {
    delete process.env.STORAGE;
    assert.equal(storageBackendName(), "sqlite");
    assert.equal(storage().kind, "sqlite");
    const conn = db();
    assert.ok(conn);
    assert.equal(existsSync(path.join(dir, "sentry.local.db")), true);
    const users = await storage().users.loadUsers();
    assert.deepEqual(users, []);
  });

  await test("STORAGE=postgres selects the Postgres skeleton without touching local files", async () => {
    closeDb();
    process.env.STORAGE = "postgres";
    assert.equal(storageBackendName(), "postgres");
    const pg = storage();
    assert.equal(pg.kind, "postgres");
    assert.match(POSTGRES_SCHEMA, /CREATE TABLE IF NOT EXISTS sentry_users/);
    assert.throws(() => pg.db.open(), /Postgres storage skeleton/);
    await assert.rejects(() => pg.users.loadUsers(), /Postgres storage skeleton/);
    await assert.rejects(() => pg.sessions.listSessions(), /Postgres storage skeleton/);
    assert.throws(() => pg.audit.loadAudit(), /Postgres storage skeleton/);
    assert.throws(() => pg.thresholds.loadRaw(), /Postgres storage skeleton/);
    assert.throws(() => pg.ingest.latestHeartbeat(), /Postgres storage skeleton/);
  });
} finally {
  if (prevStorage === undefined) delete process.env.STORAGE;
  else process.env.STORAGE = prevStorage;
  closeDb();
  process.chdir(tmpdir());
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows WAL cleanup grace
  }
}

console.log(`storage.test: ${passed} passed`);
