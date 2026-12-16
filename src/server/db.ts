// Sentry's own database facade: delegates to the configured StorageBackend
// (SQLite sentry.local.db by default, or Postgres skeleton when STORAGE=postgres).
import { storage, type DatabaseConnection, type DatabaseStatement } from "./storage";

export type Statement = DatabaseStatement;
export type Database = DatabaseConnection;

export const dbFile = () => storage().db.filePath();

/** One connection per process and file (tests change the working folder, so the file is part of the key). */
export function db(): Database {
  return storage().db.open();
}

/** Runs fn inside one transaction; rolls back if it throws. */
export function transaction<T>(fn: (d: Database) => T): T {
  return storage().db.transaction(fn);
}

/** Closes the connection (tests, before deleting their temp folder). */
export function closeDb(): void {
  storage().db.close();
}
