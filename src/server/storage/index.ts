// Storage selector: returns SQLite + local JSON by default, or the Postgres skeleton
// when env STORAGE=postgres.
import { createPostgresStorage } from "./postgres";
import { createSqliteJsonStorage } from "./sqliteJson";
import type { StorageBackend, StorageKind } from "./types";

export * from "./types";

const g = globalThis as typeof globalThis & { __sentryStorage?: { kind: StorageKind; backend: StorageBackend } };

export function storageBackendName(): StorageKind {
  return process.env.STORAGE?.trim().toLowerCase() === "postgres" ? "postgres" : "sqlite";
}

export function storage(): StorageBackend {
  const kind = storageBackendName();
  if (g.__sentryStorage?.kind === kind) return g.__sentryStorage.backend;
  const backend = kind === "postgres" ? createPostgresStorage() : createSqliteJsonStorage();
  g.__sentryStorage = { kind, backend };
  return backend;
}
