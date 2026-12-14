import type { DecideRequest, ItemResults } from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { allowedRooms, recheckRoomAccess } from '../access/access.ts';
import { audit, type AuditEntry } from '../audit/audit.ts';
import { notify, type NotifyEvent } from '../notifications/notify.ts';
import { approveInOrder, PENDING_COLUMNS } from './approvals.ts';
import type { PendingCandidate } from './arbiter.ts';
import { closeBookings, outcomeEvents, type ChangedBooking } from './engine.ts';

interface Target extends PendingCandidate {
  status: string;
}

/**
 * Approves, rejects or revokes bookings, item by item. Protocol: find the rooms → lock
 * them (id order) → lock the targets → check permissions in a statement of its own, so
 * that it sees what was committed while this waited for the locks → decide in
 * (created_at, id) order regardless of the order given → write in two statements → check
 * the permissions used once more, last. Approvals re-check physical constraints only.
 */
export async function decideBookings(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof DecideRequest>,
): Promise<ItemResults> {
  if (input.action === 'revoke' && !input.note) throw new AppError('REASON_REQUIRED');
  const ids = [...new Set(input.ids)];
  const located = await ctx.db.query<{ room_id: string }>(sql`
    select distinct room_id from bookings where id = any(${sql.param(ids)}::uuid[])`);
  const roomIds = located.map((r) => r.room_id).sort();

  return ctx.db.tx(async (tx) => {
    await tx.query(sql`
      select id from rooms where id = any(${sql.param(roomIds)}::uuid[])
      order by id for no key update`);
    const targets = await tx.query<Target>(sql`
      select ${PENDING_COLUMNS}, b.status from bookings b
      where b.id = any(${sql.param(ids)}::uuid[]) order by b.id for no key update`);
    const allowed = await allowedRooms(tx, actor.userId, roomIds, 'manage');
    const byId = new Map(targets.map((t) => [t.id, t]));
    const now = await tx.now();

    const codes = new Map<string, string | null>();
    const eligible: Target[] = [];
    for (const id of ids) {
      const b = byId.get(id);
      if (!b) codes.set(id, 'NOT_FOUND');
      else if (!allowed.has(b.room_id)) codes.set(id, 'FORBIDDEN');
      else if (input.action === 'revoke' ? b.status !== 'approved' : b.status !== 'pending') {
        codes.set(id, 'ALREADY_DECIDED');
      } else if (input.action === 'revoke' && b.starts_at.getTime() <= now.getTime()) {
        codes.set(id, 'BOOKING_STARTED');
      } else {
        eligible.push(b);
      }
    }

    let changed: ChangedBooking[];
    let events: NotifyEvent[] = [];
    let superseded: ChangedBooking[] = [];
    if (input.action === 'approve') {
      const outcome = await approveInOrder(tx, eligible, actor.userId);
      changed = outcome.approved;
      superseded = outcome.superseded;
      for (const [id, failure] of outcome.failures) codes.set(id, failure);
      // A target that lost to an earlier one in this same call was rejected as superseded.
      for (const s of superseded) if (byId.has(s.id)) codes.set(s.id, 'CONFLICT_APPROVED');
    } else {
      ({ changed, events } = await closeBookings(
        tx,
        eligible.map((b) => ({
          id: b.id,
          status: input.action === 'reject' ? 'rejected' : 'revoked',
          reason: 'manual',
          note: input.note,
        })),
        actor,
      ));
    }
    const done = new Set(changed.map((b) => b.id));
    for (const b of eligible)
      if (!codes.has(b.id)) codes.set(b.id, done.has(b.id) ? null : 'ALREADY_DECIDED');

    const entries: AuditEntry[] = [
      ...changed.map((b) => ({
        action: `booking.${input.action}`,
        targetType: 'booking',
        targetId: b.id,
        roomId: b.room_id,
        departmentId: b.department_id,
        data: {
          applicant: b.user_id,
          day: b.day,
          start: b.start_min,
          end: b.end_min,
          note: input.note,
          self: b.user_id === actor.userId,
        },
      })),
      ...superseded.map((b) => ({
        action: 'booking.superseded',
        targetType: 'booking',
        targetId: b.id,
        roomId: b.room_id,
        departmentId: b.department_id,
      })),
    ];
    await audit(tx, actor, entries);
    await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), [
      ...outcomeEvents(changed, input.note, actor.userId),
      ...outcomeEvents(superseded),
      ...events,
    ]);
    // Closing superseded requests and queueing e-mail may have waited for other locks.
    await recheckRoomAccess(
      tx,
      actor.userId,
      changed.map((b) => b.room_id),
      'manage',
    );

    const results = ids.map((id) => {
      const code = codes.get(id) ?? null;
      return { id, ok: code === null, code };
    });
    return {
      results,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
    };
  });
}
