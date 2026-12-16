// Signed-in sessions, backed by the configured StorageBackend
// (sessions.local.json by default, or Postgres skeleton when STORAGE=postgres).
import path from "node:path";
import { authConfig, verifySession, type Session } from "./auth";
import { storage, type StoredSessionRecord } from "./storage";
import { findUser, type StoredUser } from "./users";

export type StoredSession = StoredSessionRecord;

export const SESSIONS_FILE = path.join(process.cwd(), "sessions.local.json");

export function addSession(s: StoredSession): Promise<void> {
  return storage().sessions.addSession(s);
}

export function endSession(sid: string): Promise<void> {
  return storage().sessions.endSession(sid);
}

export function endSessionsOf(username: string, keepSid?: string): Promise<number> {
  return storage().sessions.endSessionsOf(username, keepSid);
}

export function touchSession(sid: string, iat: number): Promise<void> {
  return storage().sessions.touchSession(sid, iat);
}

export function listSessions(username?: string): Promise<StoredSession[]> {
  return storage().sessions.listSessions(username);
}

export interface Checked {
  session: Session; // r is the account's current role, not the one in the cookie
  user: StoredUser;
}

// The whole check, shared by the proxy and every route: a good signature, a session id that is
// still listed for this user, and an account that exists, is enabled and has not had its sessions
// cut off since this cookie was issued (sessionsValidAfter).
export async function checkToken(token: string | null | undefined): Promise<Checked | null> {
  const cfg = authConfig();
  if (!cfg) return null;
  const session = await verifySession(token, cfg.secret);
  if (!session?.sid) return null;
  const [sessions, user] = await Promise.all([listSessions(session.u), findUser(session.u)]);
  if (!sessions.some((s) => s.sid === session.sid)) return null;
  if (!user || user.disabled || session.iat < (user.sessionsValidAfter ?? 0)) return null;
  return { session: { ...session, r: user.role }, user };
}
