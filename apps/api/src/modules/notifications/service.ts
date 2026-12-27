import {
  NotificationPayload,
  NotificationType,
  type MarkReadRequest,
  type MailStatus,
  type NotificationList,
  type NotificationQuery,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import { beforeCursor, cursorTimestamp, encodeCursor } from '../../lib/cursor.ts';
import { AppError } from '../../lib/errors.ts';

interface Row {
  id: string;
  type: string;
  payload: unknown;
  read_at: Date | null;
  created_at: Date;
  cursor_at: string;
}

/** The user's notifications, newest first, with the unread count. */
export async function listNotifications(
  q: Queryable,
  userId: string,
  query: z.output<typeof NotificationQuery>,
  personal?: { id?: string },
): Promise<NotificationList> {
  const source = sql`from notifications where user_id = ${userId}`;
  const before = beforeCursor(query.cursor, sql`created_at`, sql`id`, source);
  const scope = personal ? sql`and type <> 'approval_requested'` : sql``;
  const [rows, unread] = await Promise.all([
    q.query<Row>(sql`
      select id, type, payload, read_at, created_at,
             ${cursorTimestamp(sql`created_at`)} as cursor_at
      ${source} ${scope}
        ${personal?.id ? sql`and id = ${personal.id}` : sql``}
        ${query.unread ? sql`and read_at is null` : sql``}
        ${before}
      order by created_at desc, id desc limit ${query.limit + 1}`),
    q.one<{ n: number }>(sql`
      select count(*)::int as n from notifications where user_id = ${userId} ${scope} and read_at is null`),
  ]);
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const items = page.flatMap((r) => {
    // Rows written by an older version that no longer parse are skipped, not fatal.
    const type = NotificationType.safeParse(r.type);
    const payload = NotificationPayload.safeParse(r.payload);
    if (!type.success || !payload.success) return [];
    return [
      {
        id: r.id,
        type: type.data,
        payload: payload.data,
        readAt: r.read_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
      },
    ];
  });
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeCursor(last.cursor_at, last.id) : null,
    unread: unread?.n ?? 0,
  };
}

export async function unreadCount(q: Queryable, userId: string): Promise<number> {
  const row = await q.one<{ n: number }>(sql`
    select count(*)::int as n from notifications where user_id = ${userId} and read_at is null`);
  return row?.n ?? 0;
}

/** Delivery of the digest containing this user's notification, if one was queued. */
export async function notificationMailStatus(q: Queryable, userId: string, id: string) {
  const row = await q.one<{ status: MailStatus | null }>(sql`
    select o.status from notifications n
    left join email_outbox o on o.id = n.email_id and o.user_id = n.user_id
    where n.id = ${id} and n.user_id = ${userId}`);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

/** Marks some or all notifications read; returns the remaining unread count. */
export async function markRead(
  tx: Tx,
  userId: string,
  input: z.output<typeof MarkReadRequest>,
): Promise<number> {
  // Even disjoint sets of notifications share a count. Serialize this user's read
  // updates through commit without taking the user row lock used by bookings.
  const key = `notifications:read:${userId}`;
  await tx.query(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  await tx.query(sql`
    update notifications set read_at = app_now()
    where user_id = ${userId} and read_at is null
      ${input.ids ? sql`and id = any(${sql.param(input.ids)}::uuid[])` : sql``}`);
  return unreadCount(tx, userId);
}
