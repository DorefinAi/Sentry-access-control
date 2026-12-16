// Notifications (the bell), backed by StorageBackend (SQLite or Postgres). They are written
// by real events only: alerts firing and clearing (detect/engine.ts, alerts.ts), incidents opening
// and closing, and team or settings changes. Read state is per person.
import type { Notification, NotificationKind, NotificationList, NotificationPatch } from "@/types/control";
import { badRequest } from "./http";
import { storage } from "./storage";
import { isRecord } from "./validate";

const KEEP = 5000; // newest kept; older ones are dropped
const LIST_MAX = 500;

export function addNotification(n: Omit<Notification, "id" | "read">): Promise<string> {
  return storage().notifications.addNotification(n);
}

// kinds: what this user chose to see in the bell (null = everything).
export async function listNotifications(user: string, kinds: NotificationKind[] | null = null): Promise<NotificationList> {
  const rows = await storage().notifications.listNotifications(LIST_MAX);
  const items = rows
    .filter((n) => !kinds || kinds.includes(n.kind))
    .map(({ readBy, ...rest }): Notification => ({ ...rest, read: readBy.includes(user) }));
  return { unread: items.filter((n) => !n.read).length, items };
}

export async function parseNotificationPatch(body: unknown): Promise<NotificationPatch> {
  if (!isRecord(body)) throw badRequest('Send {"ids": ["ntf-0001"]} or {"all": true}.');
  const patch: NotificationPatch = {};
  if (body.all !== undefined) {
    if (typeof body.all !== "boolean") throw badRequest("all must be true or false.");
    patch.all = body.all;
  }
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || body.ids.length > 500 || body.ids.some((id) => typeof id !== "string")) {
      throw badRequest("ids must be a list of notification ids (at most 500).");
    }
    const ids = body.ids as string[];
    const known = await storage().notifications.knownNotificationIds(ids);
    const bad = ids.filter((id) => !known.has(id));
    if (bad.length) throw badRequest(`Unknown notification: ${bad.slice(0, 5).join(", ")}.`);
    patch.ids = ids;
  }
  if (!patch.all && !patch.ids?.length) throw badRequest('Nothing to mark. Send {"ids": [...]} or {"all": true}.');
  return patch;
}

// Marks read for this user only; teammates keep their own unread counts.
export async function markNotifications(patch: NotificationPatch, user: string, kinds: NotificationKind[] | null = null): Promise<NotificationList> {
  await storage().notifications.markNotificationsRead({ all: patch.all, ids: patch.ids, keepLimit: KEEP }, user);
  return listNotifications(user, kinds);
}
