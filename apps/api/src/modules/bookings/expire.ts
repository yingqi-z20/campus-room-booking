import type { AppContext } from '../../context.ts';
import { sql } from '../../db/client.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { audit } from '../audit/audit.ts';
import { notify } from '../notifications/notify.ts';
import { closeBookings, outcomeEvents } from './engine.ts';

/**
 * Requests still pending when their session starts can no longer be approved (approval
 * refuses them from that instant on); they expire and the applicants are told. Each pass
 * locks the rooms concerned (id order), then the bookings, like approvals do.
 */
export async function expirePending(
  ctx: AppContext,
  options: { batch?: number } = {},
): Promise<{ expired: number }> {
  const batch = options.batch ?? 500;
  let expired = 0;
  for (;;) {
    const due = await ctx.db.query<{ id: string; room_id: string }>(sql`
      select id, room_id from bookings
      where status = 'pending' and starts_at <= app_now()
      order by starts_at, id limit ${batch}`);
    if (due.length === 0) break;
    const changed = await ctx.db.tx(
      async (tx) => {
        const roomIds = [...new Set(due.map((d) => d.room_id))];
        await tx.query(sql`
          select id from rooms where id = any(${sql.param(roomIds)}::uuid[])
          order by id for no key update`);
        const now = await tx.now();
        const live = await tx.query<{ id: string }>(sql`
          select id from bookings
          where id = any(${sql.param(due.map((d) => d.id))}::uuid[])
            and status = 'pending' and starts_at <= ${now}`);
        const closed = await closeBookings(
          tx,
          live.map((b) => ({ id: b.id, status: 'expired', reason: 'expired', note: null })),
          null,
        );
        await audit(
          tx,
          null,
          closed.map((b) => ({
            action: 'booking.expired',
            targetType: 'booking',
            targetId: b.id,
            roomId: b.room_id,
            departmentId: b.department_id,
            data: { applicant: b.user_id, day: b.day, start: b.start_min, end: b.end_min },
          })),
        );
        await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), outcomeEvents(closed));
        return closed.length;
      },
      { lockTimeoutMs: 10_000 },
    );
    expired += changed;
    if (due.length < batch || changed === 0) break;
  }
  return { expired };
}
