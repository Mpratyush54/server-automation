/**
 * Per-user e-mail notification preferences (Profile -> Notifications).
 *
 *   deployFailedMine      failed deploys I started                     default on
 *   deployFailedProjects  failed deploys in projects I'm a member of   default off
 *   deploySucceeded       finished deploys in my projects              default off
 *   alerts                alert e-mails sent to project members        default on
 *
 * Invites and test e-mails are not optional. Explicit addresses on an alert channel are
 * chosen by an admin and are not filtered by these preferences.
 */
import { In } from 'typeorm';
import { UserNotificationPrefs } from '../entities/UserNotificationPrefs';

export const NOTIFICATION_TYPES = ['deployFailedMine', 'deployFailedProjects', 'deploySucceeded', 'alerts'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export type NotificationPrefs = Record<NotificationType, boolean>;

export const DEFAULT_PREFS: NotificationPrefs = {
  deployFailedMine: true,
  deployFailedProjects: false,
  deploySucceeded: false,
  alerts: true,
};

export class PrefsInputError extends Error {}

export function withDefaults(stored: Record<string, unknown> | null | undefined): NotificationPrefs {
  const out = { ...DEFAULT_PREFS };
  for (const k of NOTIFICATION_TYPES) {
    if (stored && typeof stored[k] === 'boolean') out[k] = stored[k] as boolean;
  }
  return out;
}

/** Validate a PUT body: only known keys, booleans only. Partial updates are allowed. */
export function parsePrefsInput(body: unknown): Partial<NotificationPrefs> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PrefsInputError('body must be an object');
  const out: Partial<NotificationPrefs> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (!(NOTIFICATION_TYPES as readonly string[]).includes(k)) throw new PrefsInputError(`unknown preference ${k}`);
    if (typeof v !== 'boolean') throw new PrefsInputError(`${k} must be true or false`);
    out[k as NotificationType] = v;
  }
  return out;
}

async function repo() {
  const { getDb } = await import('../config/database');
  return (await getDb()).getRepository(UserNotificationPrefs);
}

export async function getPrefs(userId: string): Promise<NotificationPrefs> {
  const row = await (await repo()).findOne({ where: { userId } });
  return withDefaults(row?.prefs);
}

export async function setPrefs(userId: string, patch: Partial<NotificationPrefs>): Promise<NotificationPrefs> {
  const r = await repo();
  const row = await r.findOne({ where: { userId } });
  const next = { ...withDefaults(row?.prefs), ...patch };
  if (row) await r.update({ userId }, { prefs: next });
  else await r.save(r.create({ userId, prefs: next }));
  return next;
}

/** The subset of `userIds` whose preference `type` is on (defaults apply to users without a row). */
export async function usersOptedIn(userIds: string[], type: NotificationType): Promise<string[]> {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return [];
  const rows = await (await repo()).find({ where: { userId: In(ids) } });
  return ids.filter((id) => withDefaults(rows.find((r) => r.userId === id)?.prefs)[type]);
}
