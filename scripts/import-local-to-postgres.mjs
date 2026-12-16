#!/usr/bin/env node
// Copies local Sentry JSON data (users.local.json with password hashes, thresholds.local.json,
// and audit.local.json) into PostgreSQL. Never prints password hashes or database credentials.
//
// Usage:
//   DATABASE_URL=postgresql://... node --no-warnings scripts/import-local-to-postgres.mjs [--dry-run] [--dir <path>]
import "./test-resolve.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function readJsonOptional(file) {
  try {
    const raw = await readFile(file, "utf8");
    return { exists: true, data: JSON.parse(raw.replace(/^\uFEFF/, "")) };
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") return { exists: false, data: null };
    throw new Error(`Could not read ${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function importLocalToPostgres({
  dir = process.cwd(),
  dryRun = false,
  pool: customPool = null,
  schema: customSchema = undefined,
  log = console.log,
} = {}) {
  const [shared, pgMod] = await Promise.all([
    import("../src/server/storage/shared.ts"),
    import("../src/server/storage/postgres.ts"),
  ]);
  const schema = pgMod.resolvePgSchema(customSchema);
  const qSchema = pgMod.quotePgIdent(schema);

  const usersPath = path.join(dir, "users.local.json");
  const thresholdsPath = path.join(dir, "thresholds.local.json");
  const auditPath = path.join(dir, "audit.local.json");

  const [usersFile, thresholdsFile, auditFile] = await Promise.all([
    readJsonOptional(usersPath),
    readJsonOptional(thresholdsPath),
    readJsonOptional(auditPath),
  ]);

  let users = [];
  if (usersFile.exists) {
    if (!Array.isArray(usersFile.data)) throw new Error("users.local.json must be a JSON array.");
    users = usersFile.data.filter(shared.isStoredUser);
    const bad = usersFile.data.length - users.length;
    if (bad > 0) throw new Error(`users.local.json contains ${bad} invalid user record(s); aborting.`);
  }

  let thresholds = null;
  if (thresholdsFile.exists) {
    if (!thresholdsFile.data || typeof thresholdsFile.data !== "object" || Array.isArray(thresholdsFile.data)) {
      throw new Error("thresholds.local.json must be a JSON object.");
    }
    thresholds = thresholdsFile.data;
  }

  let actions = [];
  let logins = [];
  if (auditFile.exists) {
    const v = auditFile.data;
    if (!v || typeof v !== "object" || !Array.isArray(v.actionLog) || !Array.isArray(v.loginLog)) {
      throw new Error("audit.local.json must contain actionLog and loginLog arrays.");
    }
    actions = v.actionLog.slice(-shared.MAX_AUDIT_ACTIONS);
    logins = shared
      .trimLoginLogRecords(v.loginLog, shared.MAX_AUDIT_LOGINS)
      .map((l) => (l.result === "success" ? l : { ...l, user: shared.HIDDEN_USER }));
  }

  const summary = {
    dryRun,
    users: users.length,
    thresholds: thresholds ? Object.keys(thresholds).length : 0,
    actions: actions.length,
    logins: logins.length,
  };

  log(
    `[import-local-to-postgres] ${dryRun ? "DRY RUN: " : ""}schema=${schema} users=${summary.users} (${users.map((u) => `${u.username}:${u.role}`).join(", ") || "none"}), thresholds=${thresholds ? "present" : "missing"}, auditActions=${summary.actions}, auditLogins=${summary.logins}`,
  );

  if (dryRun) return summary;

  const pool = customPool ?? pgMod.createPostgresPool(pgMod.resolveDatabaseUrl(), schema);
  try {
    await pgMod.applyPostgresSchema(pool, schema);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL search_path TO ${qSchema}`);

      for (const u of users) {
        await client.query(
          `INSERT INTO ${qSchema}.sentry_users (username, name, role, password_hash, disabled, created_at, updated_at, sessions_valid_after, prefs)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
           ON CONFLICT (username) DO UPDATE SET
             name = EXCLUDED.name,
             role = EXCLUDED.role,
             password_hash = EXCLUDED.password_hash,
             disabled = EXCLUDED.disabled,
             created_at = EXCLUDED.created_at,
             updated_at = EXCLUDED.updated_at,
             sessions_valid_after = EXCLUDED.sessions_valid_after,
             prefs = EXCLUDED.prefs`,
          [
            u.username,
            u.name,
            u.role,
            u.passwordHash,
            Boolean(u.disabled),
            u.createdAt ?? null,
            u.updatedAt ?? null,
            u.sessionsValidAfter ?? null,
            u.prefs ? JSON.stringify(u.prefs) : null,
          ],
        );
      }

      if (thresholds) {
        await client.query(
          `INSERT INTO ${qSchema}.sentry_thresholds (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          ["thresholds", JSON.stringify(thresholds)],
        );
      }

      if (auditFile.exists) {
        await client.query(`DELETE FROM ${qSchema}.sentry_audit_actions`);
        for (const a of actions) {
          await client.query(
            `INSERT INTO ${qSchema}.sentry_audit_actions (at, username, kind, text, evidence, real_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [a.at, a.user, a.kind, a.text, a.evidence ? JSON.stringify(a.evidence) : null, a.realAt ?? null],
          );
        }
        await client.query(`DELETE FROM ${qSchema}.sentry_audit_logins`);
        for (let i = 0; i < logins.length; i++) {
          const l = logins[i];
          await client.query(
            `INSERT INTO ${qSchema}.sentry_audit_logins (id, seq, username, name, role, at, ip, user_agent, result, iat, ended_at, last_seen)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              l.id,
              i + 1,
              l.user,
              l.name ?? null,
              l.role ?? null,
              l.at,
              l.ip,
              l.userAgent,
              l.result,
              l.iat ?? null,
              l.endedAt ?? null,
              l.lastSeen ?? null,
            ],
          );
        }
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    log("[import-local-to-postgres] import committed.");
    return summary;
  } finally {
    if (!customPool) await pool.end();
  }
}

function parseArgs(argv) {
  let dryRun = false;
  let dir = process.cwd();
  let schema;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--dir" && argv[i + 1]) dir = path.resolve(argv[++i]);
    else if (a === "--schema" && argv[i + 1]) schema = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log("Usage: DATABASE_URL=... [SENTRY_PG_SCHEMA=sentry] node --no-warnings scripts/import-local-to-postgres.mjs [--dry-run] [--dir <path>] [--schema <name>]");
      process.exit(0);
    }
  }
  return { dryRun, dir, schema };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  importLocalToPostgres(opts).catch((err) => {
    console.error(`[import-local-to-postgres] failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
