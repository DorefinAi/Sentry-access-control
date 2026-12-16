// Team accounts for the console, backed by the configured StorageBackend
// (users.local.json by default, or Postgres skeleton when STORAGE=postgres).
import path from "node:path";
import type { RoleId } from "./auth";
import { DUMMY_HASH, verifyPassword } from "./password.mjs";
import { storage, type StoredUserRecord } from "./storage";

export type StoredUser = StoredUserRecord;

export const ROLE_LABEL: Record<RoleId, string> = { owner: "Owner", admin: "Admin", operator: "Operator", viewer: "Viewer" };
export const ROLES = Object.keys(ROLE_LABEL) as RoleId[];
export const USERNAME_RE = /^[a-z0-9._-]{2,40}$/;

export const USERS_FILE = path.join(process.cwd(), "users.local.json");

export function loadUsers(): Promise<StoredUser[] | null> {
  return storage().users.loadUsers();
}

export function updateUsers<T>(change: (users: StoredUser[]) => T | Promise<T>): Promise<T> {
  return storage().users.updateUsers(change);
}

// A disabled account fails exactly like a wrong password, after the same scrypt work.
export async function checkLogin(username: string, password: string): Promise<{ user: StoredUser | null; known: boolean; disabled: boolean }> {
  const users = (await loadUsers()) ?? [];
  const user = users.find((u) => u.username === username.toLowerCase()) ?? null;
  const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  const disabled = !!user?.disabled;
  return { user: ok && !disabled ? user : null, known: !!user, disabled };
}

export async function findUser(username: string): Promise<StoredUser | null> {
  return ((await loadUsers()) ?? []).find((u) => u.username === username) ?? null;
}
