import type { NotificationPayload, NotificationType } from '../contracts/notifications.ts';
import { catalogs, formatInstant, formatSession, interpolate, type Locale } from './index.ts';

export interface RenderedNotification {
  title: string;
  body: string;
  /** Why it happened, in words (null when there is no reason to show). */
  reason: string | null;
  /** A person's note (a manager's reason for revoking, …), as written. */
  note: string | null;
  /** "2026年12月8日（周二） 08:00–09:40 · JX-205 研讨教室 205" per listed session. */
  sessions: string[];
  /** Sessions concerned but not listed. */
  more: number;
}

/** The words for a notification, shared by the web client and e-mails. */
export function renderNotification(
  type: NotificationType,
  payload: NotificationPayload,
  locale: Locale,
  tz: string,
): RenderedNotification {
  const m = catalogs[locale];
  const until = payload.until ? formatInstant(Date.parse(payload.until), tz, locale) : '';
  const text = m.notifications[type];
  const reasonKey = payload.reason;
  let reason: string | null = null;
  if (reasonKey) {
    const tables = [m.outcomes, m.attendance, m.restrictionReasons] as Record<string, string>[];
    reason = tables.find((t) => Object.hasOwn(t, reasonKey))?.[reasonKey] ?? null;
  }
  // Applicants learn the decision itself from the title and body; these reasons add nothing.
  if (
    (reasonKey === 'manual' && type.startsWith('booking_')) ||
    (reasonKey === 'expired' && type === 'booking_expired')
  ) {
    reason = null;
  }
  const sessions = payload.items.map((item) => {
    const room = locale === 'en' ? (item.roomNameEn ?? item.roomName) : item.roomName;
    return `${formatSession(item, locale)} · ${item.roomCode} ${room}`;
  });
  return {
    title: text.title,
    body: interpolate(text.body, { count: payload.count, until }),
    reason,
    note: payload.note,
    sessions,
    more: Math.max(0, payload.count - payload.items.length),
  };
}
