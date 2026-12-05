import type { Candidate } from '@rooms/shared';
import type { RoomRules } from '@rooms/shared/contracts';
import { sql, type Queryable } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { roomPredicate } from '../access/access.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import { spanKey } from './arbiter.ts';
import type { ActiveBooking, EvalContext, EvalRoom } from './evaluate.ts';

interface RoomRow {
  id: string;
  enabled: boolean;
  capacity: number;
  department_id: string;
  approval_mode: RoomRules['approvalMode'];
  max_advance_days: number | null;
  min_lead_minutes: number | null;
  max_duration_minutes: number | null;
  max_active_bookings: number | null;
  department_only: boolean;
  can_manage: boolean;
}

/**
 * Everything the evaluator needs for `rows` (normalized) of one applicant, read with the
 * caller's connection: inside a submission transaction this runs after the locks.
 */
export async function loadEvalContext(
  q: Queryable,
  tz: string,
  userId: string,
  rows: readonly Candidate[],
  attendees: number,
  now: Date,
): Promise<EvalContext> {
  const roomIds = [...new Set(rows.map((r) => r.roomId))];
  const pairs = new Map<string, Candidate>();
  for (const r of rows) pairs.set(spanKey(r.roomId, r.day), r);
  const keys = [...pairs.values()];
  const days = keys.map((k) => k.day).sort();
  const first = days[0] ?? '1970-01-01';
  const last = days.at(-1) ?? first;

  const [user, rooms, book, active, counts] = await Promise.all([
    q.one<{ department_id: string | null; enabled: boolean; restricted_until: Date | null }>(sql`
      select u.department_id, u.enabled,
             (select max(r.ends_at) from booking_restrictions r
               where r.user_id = u.id and r.lifted_at is null
                 and r.starts_at <= ${now} and r.ends_at > ${now}) as restricted_until
      from users u where u.id = ${userId}`),
    q.query<RoomRow>(sql`
      select r.id, r.enabled, r.capacity, r.department_id, r.approval_mode, r.max_advance_days,
             r.min_lead_minutes, r.max_duration_minutes, r.max_active_bookings,
             r.department_only, ${roomPredicate(userId, 'manage')} as can_manage
      from rooms r where r.id = any(${sql.param(roomIds)}::uuid[])`),
    loadScheduleBook(q, roomIds, first, last),
    q.query<{
      id: string;
      user_id: string;
      room_id: string;
      day: string;
      status: 'pending' | 'approved';
      start_min: number;
      end_min: number;
    }>(sql`
      select b.id, b.user_id, b.room_id, b.day, b.status, b.start_min, b.end_min
      from bookings b
      join unnest(${sql.param(keys.map((k) => k.roomId))}::uuid[],
                  ${sql.param(keys.map((k) => k.day))}::date[]) as k(room_id, day)
        on b.room_id = k.room_id and b.day = k.day
      where b.status in ('pending', 'approved')`),
    q.query<{ room_id: string; n: number }>(sql`
      select room_id, count(*) as n from bookings
      where user_id = ${userId} and room_id = any(${sql.param(roomIds)}::uuid[])
        and status in ('pending', 'approved') and ends_at > ${now}
      group by room_id`),
  ]);
  if (!user?.enabled) throw new AppError('ACCOUNT_DISABLED');

  const activeMap = new Map<string, ActiveBooking[]>();
  for (const b of active) {
    const key = spanKey(b.room_id, b.day);
    const list = activeMap.get(key) ?? [];
    list.push({
      id: b.id,
      userId: b.user_id,
      status: b.status,
      start: b.start_min,
      end: b.end_min,
    });
    activeMap.set(key, list);
  }
  const roomMap = new Map<string, EvalRoom>(
    rooms.map((r) => [
      r.id,
      {
        id: r.id,
        enabled: r.enabled,
        capacity: r.capacity,
        departmentId: r.department_id,
        canManage: r.can_manage,
        rules: {
          approvalMode: r.approval_mode,
          maxAdvanceDays: r.max_advance_days,
          minLeadMinutes: r.min_lead_minutes,
          maxDurationMinutes: r.max_duration_minutes,
          maxActiveBookings: r.max_active_bookings,
          departmentOnly: r.department_only,
        },
      },
    ]),
  );
  return {
    user: { id: userId, departmentId: user.department_id, restrictedUntil: user.restricted_until },
    rooms: roomMap,
    slots: (roomId, day) => book.day(roomId, day).slots,
    active: activeMap,
    activeCounts: new Map(counts.map((c) => [c.room_id, c.n])),
    now,
    tz,
    attendees,
  };
}
