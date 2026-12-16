// Sentry's SQLite database facade (used directly by the local office collector and SQLite tests).
// Application modules use the async StorageBackend in ./storage instead so STORAGE=postgres works.
import { HttpError } from "./http";
import { storage, storageBackendName, type DatabaseConnection, type DatabaseStatement } from "./storage";
import { sqliteDbStore } from "./storage/sqliteJson";

export type Statement = DatabaseStatement;
export type Database = DatabaseConnection;

export const dbFile = () => (storageBackendName() === "postgres" ? "postgres://configured-via-DATABASE_URL" : sqliteDbStore.filePath());

function requireSqlite(): typeof sqliteDbStore {
  if (storageBackendName() === "postgres") {
    throw new HttpError(500, "sqlite_not_active", "Synchronous SQLite db() is not available when STORAGE=postgres.");
  }
  return sqliteDbStore;
}

/** One connection per process and file (tests change the working folder, so the file is part of the key). */
export function db(): Database {
  return requireSqlite().open();
}

/** Runs fn inside one transaction; rolls back if it throws. */
export function transaction<T>(fn: (d: Database) => T): T {
  return requireSqlite().transaction(fn);
}

/** Closes the active storage connection (SQLite connection or Postgres pool). */
export function closeDb(): void {
  if (storageBackendName() === "postgres") {
    void storage().close();
    return;
  }
  sqliteDbStore.close();
}
