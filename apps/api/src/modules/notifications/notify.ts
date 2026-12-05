import { compareStrings } from '@rooms/shared';
import {
  EMAIL_CATEGORY,
  type NotificationItem,
  type NotificationPayload,
  type NotificationReason,
  type NotificationType,
} from '@rooms/shared/contracts';
import { sql, type Tx } from '../../db/client.ts';
import { uuidv7 } from '../../lib/ids.ts';

export const MAX_ITEMS = 20;
type Category = (typeof EMAIL_CATEGORY)[NotificationType];
/** Applicants hear back quickly; approvers get a calmer digest. */
const DEBOUNCE_SECONDS: Record<Category, number> = {
  decisions: 60,
  approvals: 600,
  attendance: 60,
};

export interface NotifyEvent {
  userId: string;
  type: NotificationType;
  items?: NotificationItem[];
  /** Defaults to the number of items. */
  count?: number;
  reason?: NotificationReason | null;
  note?: string | null;
  until?: string | null;
}

export interface NotifyOptions {
  /** Queue e-mail digests (MAIL_ENABLED). */
  mail: boolean;
}

interface Merged {
  userId: string;
  type: NotificationType;
  payload: NotificationPayload;
}

const byTime = (a: NotificationItem, b: NotificationItem) =>
  compareStrings(a.day, b.day) || a.start - b.start || compareStrings(a.roomCode, b.roomCode);

function merge(events: readonly NotifyEvent[]): Merged[] {
  const merged = new Map<string, Merged>();
  for (const e of events) {
    const key = `${e.userId}|${e.type}`;
    const items = e.items ?? [];
    const current = merged.get(key);
    if (current) {
      current.payload.items.push(...items);
      current.payload.count += e.count ?? items.length;
      current.payload.reason ??= e.reason ?? null;
      current.payload.note ??= e.note ?? null;
      current.payload.until ??= e.until ?? null;
    } else {
      merged.set(key, {
        userId: e.userId,
        type: e.type,
        payload: {
          count: e.count ?? items.length,
          items: [...items],
          reason: e.reason ?? null,
          note: e.note ?? null,
          until: e.until ?? null,
        },
      });
    }
  }
  const list = [...merged.values()].sort(
    (a, b) => compareStrings(a.userId, b.userId) || compareStrings(a.type, b.type),
  );
  for (const n of list) n.payload.items = n.payload.items.sort(byTime).slice(0, MAX_ITEMS);
  return list;
}

/**
 * Records in-app notifications for one operation, merged per recipient and type, and adds
 * those the recipient wants by e-mail to their single open digest. Runs as the last step
 * of the business transaction; rows are written in user-id order (the leaf of the lock
 * order). Sending happens later in the worker, outside any transaction.
 */
export async function notify(
  tx: Tx,
  options: NotifyOptions,
  opId: string,
  events: readonly NotifyEvent[],
): Promise<void> {
  const list = merge(events);
  if (list.length === 0) return;

  // E-mail categories each recipient opted into (only reachable, enabled accounts).
  const wanted = new Map<string, Set<Category>>();
  if (options.mail) {
    const prefs = await tx.query<{
      id: string;
      decisions: boolean;
      approvals: boolean;
      attendance: boolean;
    }>(sql`
      select id, email_decisions as decisions, email_approvals as approvals,
             email_attendance as attendance
      from users
      where id = any(${sql.param([...new Set(list.map((n) => n.userId))])}::uuid[])
        and enabled and email is not null`);
    for (const p of prefs) {
      const set = new Set<Category>();
      if (p.decisions) set.add('decisions');
      if (p.approvals) set.add('approvals');
      if (p.attendance) set.add('attendance');
      wanted.set(p.id, set);
    }
  }
  const emailed = (n: Merged) => wanted.get(n.userId)?.has(EMAIL_CATEGORY[n.type]) ?? false;

  const delay = new Map<string, number>();
  for (const n of list) {
    if (!emailed(n)) continue;
    const seconds = DEBOUNCE_SECONDS[EMAIL_CATEGORY[n.type]];
    delay.set(n.userId, Math.min(delay.get(n.userId) ?? seconds, seconds));
  }
  const digestOf = new Map<string, string>();
  if (delay.size > 0) {
    const rows = [...delay]
      .sort((a, b) => compareStrings(a[0], b[0]))
      .map(([userId, seconds]) => ({ id: uuidv7(), user_id: userId, delay: seconds }));
    const digests = await tx.query<{ id: string; user_id: string }>(sql`
      insert into email_outbox (id, user_id, status, send_after)
      select v.id, v.user_id, 'open', app_now() + make_interval(secs => v.delay)
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        as v(id uuid, user_id uuid, delay int)
      order by v.user_id
      on conflict (user_id) where status = 'open'
      do update set send_after = least(email_outbox.send_after, excluded.send_after)
      returning id, user_id`);
    for (const d of digests) digestOf.set(d.user_id, d.id);
  }

  const rows = list.map((n) => ({
    id: uuidv7(),
    user_id: n.userId,
    type: n.type,
    payload: n.payload,
    email_id: emailed(n) ? (digestOf.get(n.userId) ?? null) : null,
  }));
  await tx.query(sql`
    insert into notifications (id, user_id, type, op_id, payload, email_id)
    select v.id, v.user_id, v.type, ${opId}, v.payload, v.email_id
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as v(id uuid, user_id uuid, type text, payload jsonb, email_id uuid)
    order by v.user_id
    on conflict (op_id, user_id, type) do nothing`);
  if (digestOf.size > 0) await tx.query(sql`select pg_notify('rooms_outbox', '')`);
}
