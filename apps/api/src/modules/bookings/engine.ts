import type { OutcomeReason } from '@rooms/shared';
import type { NotificationItem, NotificationType } from '@rooms/shared/contracts';
import { sql, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { voidStrikes } from '../attendance/strikes.ts';
import { audit } from '../audit/audit.ts';
import type { NotifyEvent } from '../notifications/notify.ts';

/** A booking row as returned by status changes, with what notifications need. */
export interface ChangedBooking {
  id: string;
  user_id: string;
  room_id: string;
  department_id: string;
  day: string;
  start_min: number;
  end_min: number;
  status: string;
  reason: OutcomeReason | null;
  room_code: string;
  room_name: string;
  room_name_en: string | null;
}

export type FinalStatus = 'rejected' | 'revoked' | 'cancelled' | 'expired';

export interface Closing {
  id: string;
  status: FinalStatus;
  reason: OutcomeReason;
  note: string | null;
}

const RETURNING = sql`
  returning b.id, b.user_id, b.room_id, r.department_id, b.day, b.start_min, b.end_min, b.status,
            b.outcome_reason as reason, r.code as room_code, r.name as room_name,
            r.name_en as room_name_en`;

/** Row locks in id order, so that concurrent multi-row updates cannot deadlock. */
export async function lockBookings(tx: Tx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.query(sql`
    select id from bookings where id = any(${sql.param([...ids])}::uuid[])
    order by id for no key update`);
}

/**
 * Approves pending bookings in one statement and arms check-in from the room's current
 * settings. Rows that are no longer pending are skipped; the changed rows are returned.
 * Callers hold the room locks.
 */
export async function approveBookings(
  tx: Tx,
  ids: readonly string[],
  decidedBy: string | null,
): Promise<ChangedBooking[]> {
  if (ids.length === 0) return [];
  await lockBookings(tx, ids);
  return tx.query<ChangedBooking>(sql`
    update bookings b set
      status = 'approved', decided_at = app_now(), decided_by = ${decidedBy},
      outcome_reason = null, outcome_note = null,
      checkin_mode = r.checkin_mode,
      checkin_opens_at = case when r.checkin_mode = 'none' then null
                              else b.starts_at - make_interval(mins => r.checkin_open_before) end,
      checkin_closes_at = case when r.checkin_mode = 'none' then null
                               else b.starts_at + make_interval(mins => r.checkin_close_after) end,
      attendance = case when r.checkin_mode = 'none' then null else 'expected' end
    from rooms r
    where r.id = b.room_id and b.id = any(${sql.param([...ids])}::uuid[]) and b.status = 'pending'
    ${RETURNING}`);
}

/**
 * Moves bookings to a final status in one statement: rejected / expired from pending,
 * revoked from approved, cancelled from either. Rows already elsewhere are skipped.
 */
async function closeRows(
  tx: Tx,
  closings: readonly Closing[],
  decidedBy: string | null,
): Promise<ClosedBooking[]> {
  if (closings.length === 0) return [];
  await lockBookings(
    tx,
    closings.map((c) => c.id),
  );
  const rows = closings.map((c) => ({
    id: c.id,
    status: c.status,
    reason: c.reason,
    note: c.note,
  }));
  return tx.query<ClosedBooking>(sql`
    update bookings b set
      status = v.status, outcome_reason = v.reason, outcome_note = v.note,
      decided_at = app_now(), decided_by = ${decidedBy},
      checkin_mode = 'none', checkin_opens_at = null, checkin_closes_at = null,
      attendance = null, checked_in_at = null
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
           as v(id uuid, status text, reason text, note text),
         rooms r
    where b.id = v.id and r.id = b.room_id
      -- Bulk changes selected candidates before waiting for the booking locks.
      and (v.reason not in ('room_disabled', 'schedule_changed', 'account_disabled')
           or b.starts_at > app_now())
      and b.status = any(case v.status when 'revoked' then array['approved']
                                       when 'cancelled' then array['pending', 'approved']
                                       else array['pending'] end)
    ${RETURNING}, old.attendance = 'no_show' as was_no_show`);
}

interface ClosedBooking extends ChangedBooking {
  was_no_show: boolean | null;
}

/** Expiration and displacement never touch approved bookings or attendance. */
export function closePending(
  tx: Tx,
  closings: readonly (Closing & { status: 'expired' | 'rejected' })[],
  decidedBy: string | null,
): Promise<ChangedBooking[]> {
  return closeRows(tx, closings, decidedBy);
}

/** Withdrawals also void early no-shows. The caller merges notices with the other outcomes. */
export async function closeBookings(
  tx: Tx,
  closings: readonly Closing[],
  actor: Actor,
): Promise<{ changed: ChangedBooking[]; events: NotifyEvent[] }> {
  const changed = await closeRows(tx, closings, actor.userId);
  const missed = changed.filter((b) => b.was_no_show);
  if (!missed.length) return { changed, events: [] };

  // A room-wide revocation discovers affected users only after locking the bookings.
  // Never wait in reverse lock order: a busy applicant rolls the whole operation back.
  const users = [...new Set(missed.map((b) => b.user_id))];
  await tx.query(sql`
    select id from users where id = any(${sql.param(users)}::uuid[])
    order by id for no key update nowait`);
  const { events, audits } = await voidStrikes(
    tx,
    missed.map((b) => b.id),
    actor.userId,
    await tx.now(),
  );
  await audit(tx, actor, audits);
  return { changed, events };
}

export function itemOf(b: ChangedBooking): NotificationItem {
  return {
    bookingId: b.id,
    roomId: b.room_id,
    roomCode: b.room_code,
    roomName: b.room_name,
    roomNameEn: b.room_name_en,
    day: b.day,
    start: b.start_min,
    end: b.end_min,
  };
}

const TYPE_OF: Partial<Record<string, NotificationType>> = {
  approved: 'booking_approved',
  rejected: 'booking_rejected',
  revoked: 'booking_revoked',
  expired: 'booking_expired',
};

/**
 * Tells applicants what happened to their bookings (cancellations by the applicant
 * themselves are not announced). `skipUser` suppresses notes to the acting user.
 */
export function outcomeEvents(
  changed: readonly ChangedBooking[],
  note: string | null = null,
  skipUser: string | null = null,
): NotifyEvent[] {
  const events: NotifyEvent[] = [];
  for (const b of changed) {
    const type = TYPE_OF[b.status];
    if (!type || b.user_id === skipUser) continue;
    events.push({ userId: b.user_id, type, items: [itemOf(b)], reason: b.reason, note });
  }
  return events;
}

/**
 * Who reviews requests for each room, nearest first: its room managers (grants), the
 * department's administrators, the school administrators. Disabled accounts are left out,
 * so a tier can be empty.
 */
async function approverTiers(tx: Tx, roomIds: readonly string[]): Promise<Map<string, string[][]>> {
  if (roomIds.length === 0) return new Map();
  const rows = await tx.query<{
    room_id: string;
    managers: string[];
    department: string[];
    school: string[];
  }>(sql`
    select r.id as room_id,
      coalesce((select array_agg(g.user_id order by g.user_id) from room_grants g
         join users u on u.id = g.user_id and u.enabled
         where g.room_id = r.id), '{}'::uuid[]) as managers,
      coalesce((select array_agg(ar.user_id order by ar.user_id) from admin_roles ar
         join users u on u.id = ar.user_id and u.enabled
         where ar.department_id = r.department_id), '{}'::uuid[]) as department,
      coalesce((select array_agg(ar.user_id order by ar.user_id) from admin_roles ar
         join users u on u.id = ar.user_id and u.enabled
         where ar.department_id is null), '{}'::uuid[]) as school
    from rooms r where r.id = any(${sql.param([...new Set(roomIds)])}::uuid[])`);
  return new Map(rows.map((r) => [r.room_id, [r.managers, r.department, r.school]]));
}

/**
 * "New requests to review", for the nearest tier of approvers that has someone other than
 * the applicant: a request from a room's only manager goes to the department's
 * administrators instead of to nobody.
 */
export async function approvalRequestEvents(
  tx: Tx,
  pending: readonly ChangedBooking[],
): Promise<NotifyEvent[]> {
  if (pending.length === 0) return [];
  const tiers = await approverTiers(
    tx,
    pending.map((b) => b.room_id),
  );
  const events: NotifyEvent[] = [];
  for (const b of pending) {
    const reviewers = (tiers.get(b.room_id) ?? [])
      .map((tier) => tier.filter((userId) => userId !== b.user_id))
      .find((tier) => tier.length > 0);
    for (const userId of reviewers ?? []) {
      events.push({ userId, type: 'approval_requested', items: [itemOf(b)] });
    }
  }
  return events;
}
