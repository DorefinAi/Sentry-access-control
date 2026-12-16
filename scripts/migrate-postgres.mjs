#!/usr/bin/env node
// Applies Sentry's PostgreSQL schema idempotently to DATABASE_URL.
// Usage:
//   DATABASE_URL=postgresql://... node --no-warnings scripts/migrate-postgres.mjs
import "./test-resolve.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function runMigrate({ pool: customPool, schema: customSchema, log = console.log } = {}) {
  const { applyPostgresSchema, createPostgresPool, resolveDatabaseUrl, resolvePgSchema } = await import("../src/server/storage/postgres.ts");
  const schema = resolvePgSchema(customSchema);
  const pool = customPool ?? createPostgresPool(resolveDatabaseUrl(), schema);
  try {
    const res = await applyPostgresSchema(pool, schema);
    log(`[migrate-postgres] schema=${schema} schema_version=${res.version} (${res.migrated ? "migrated" : "already up to date"})`);
    return res;
  } finally {
    if (!customPool) await pool.end();
  }
}

function parseArgs(argv) {
  let schema;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--schema" && argv[i + 1]) schema = argv[++i];
  }
  return { schema };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("Usage: DATABASE_URL=... [SENTRY_PG_SCHEMA=sentry] node --no-warnings scripts/migrate-postgres.mjs [--schema <name>]");
    process.exit(0);
  }
  runMigrate(parseArgs(process.argv.slice(2))).catch((err) => {
    console.error(`[migrate-postgres] failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
