// Storage selector: returns SQLite + local JSON by default, or PostgreSQL
// when env STORAGE=postgres.
import { createPostgresStorage, type PgPoolLike } from "./postgres";
import { createSqliteJsonStorage } from "./sqliteJson";
import type { StorageBackend, StorageKind } from "./types";

export * from "./types";

const g = globalThis as typeof globalThis & {
  __sentryStorage?: { kind: StorageKind; poolKey: unknown; backend: StorageBackend };
  __sentryTestPgPool?: PgPoolLike | null;
};

export function storageBackendName(): StorageKind {
  return process.env.STORAGE?.trim().toLowerCase() === "postgres" ? "postgres" : "sqlite";
}

/** Test-only hook: inject an in-process pg-mem Pool when STORAGE=postgres. */
export function setPostgresPoolForTests(pool: PgPoolLike | null): void {
  g.__sentryTestPgPool = pool;
  if (g.__sentryStorage?.kind === "postgres") {
    g.__sentryStorage = undefined;
  }
}

export function resetStorageForTests(): void {
  g.__sentryStorage = undefined;
}

export function storage(): StorageBackend {
  const kind = storageBackendName();
  const pool = kind === "postgres" ? (g.__sentryTestPgPool ?? null) : null;
  if (g.__sentryStorage?.kind === kind && g.__sentryStorage.poolKey === pool) {
    return g.__sentryStorage.backend;
  }
  const backend = kind === "postgres" ? createPostgresStorage(pool ? { pool } : undefined) : createSqliteJsonStorage();
  g.__sentryStorage = { kind, poolKey: pool, backend };
  return backend;
}
