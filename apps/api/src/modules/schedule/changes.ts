import {
  aligned,
  cleanSlots,
  compareStrings,
  ScheduleError,
  weekday,
  type Slot,
  type WeeklySlots,
} from '@rooms/shared';
import type {
  AffectedBooking,
  Impact,
  ScheduleApplyRequest,
  ScheduleChangeRequest,
  SchedulePlan,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex, uuidv7 } from '../../lib/ids.ts';
import { assertRoomAccess, recheckRoomAccess } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { closeBookings, outcomeEvents, type Closing } from '../bookings/engine.ts';
import { notify } from '../notifications/notify.ts';
import { campusDay, loadScheduleBook } from './book.ts';

type ChangeInput = z.output<typeof ScheduleChangeRequest>;

export const MAX_ROOM_DAYS = 10_000;
const LISTED = 200;

interface PlanRoom {
  id: string;
  code: string;
  name: string;
  department_id: string;
  schedule_version: number;
}

interface ActiveBooking {
  id: string;
  user_id: string;
  room_id: string;
  day: string;
  start_min: number;
  end_min: number;
  status: 'pending' | 'approved';
  name: string;
  username: string;
}

interface Computed {
  plan: SchedulePlan;
  rooms: PlanRoom[];
  days: string[];
  slots: Slot[];
  affected: ActiveBooking[];
}

function slotsOrFail(slots: readonly Slot[]): Slot[] {
  try {
    return cleanSlots(slots);
  } catch (err) {
    if (err instanceof ScheduleError) {
      throw new AppError('VALIDATION_FAILED', { issues: [{ path: 'op.slots', code: err.code }] });
    }
    throw err;
  }
}

/**
 * Works out a schedule change: which upcoming bookings no longer fit the new opening
 * hours. Preview and confirmation run this same code; with `lock` the rooms are locked
 * first (confirmation). The token covers the change, the rooms' schedule versions and the
 * affected approved bookings, so new requests arriving in between do not invalidate it.
 */
async function computePlan(
  tx: Tx,
  ctx: AppContext,
  actor: Actor,
  input: ChangeInput,
  lock: boolean,
): Promise<Computed> {
  const ids = [...new Set(input.roomIds)].sort();
  const rooms = await tx.query<PlanRoom>(sql`
    select r.id, r.code, r.name, r.department_id, r.schedule_version
    from rooms r where r.id = any(${sql.param(ids)}::uuid[])
    order by r.id ${lock ? sql`for no key update of r` : sql``}`);
  if (rooms.length < ids.length) throw new AppError('NOT_FOUND');
  // After the locks, so that it sees a role taken away while this waited for them.
  await assertRoomAccess(tx, actor.userId, ids, 'edit');
  const now = await tx.now();
  const today = campusDay(now, ctx.config.campusTz);
  const op = input.op;

  let days: string[] = [];
  let slots: Slot[] = [];
  /** New opening hours of an affected room-day (null = unaffected). */
  let newSlots: (roomId: string, day: string) => Slot[] | null;
  let bookings: ActiveBooking[];
  const activeColumns = sql`b.id, b.user_id, b.room_id, b.day, b.start_min, b.end_min,
    b.status, u.name, u.username`;

  if (op.kind === 'template') {
    if (op.effectiveFrom < today) throw new AppError('DAY_IN_PAST');
    const template = await tx.one<{
      department_id: string | null;
      archived: boolean;
      weekly: WeeklySlots;
    }>(sql`
      select department_id, archived_at is not null as archived, weekly
      from time_templates where id = ${op.templateId}`);
    if (
      !template ||
      template.archived ||
      (template.department_id !== null &&
        rooms.some((r) => r.department_id !== template.department_id))
    ) {
      throw new AppError('TEMPLATE_NOT_APPLICABLE');
    }
    const [later, exceptions] = await Promise.all([
      tx.query<{ room_id: string; next: string }>(sql`
        select room_id, min(effective_from) as next from room_template_assignments
        where room_id = any(${sql.param(ids)}::uuid[]) and effective_from > ${op.effectiveFrom}
        group by room_id`),
      tx.query<{ room_id: string; day: string }>(sql`
        select room_id, day from room_day_exceptions
        where room_id = any(${sql.param(ids)}::uuid[]) and day >= ${op.effectiveFrom}`),
    ]);
    const next = new Map(later.map((l) => [l.room_id, l.next]));
    const overridden = new Set(exceptions.map((e) => `${e.room_id}|${e.day}`));
    newSlots = (roomId, day) => {
      const stop = next.get(roomId);
      if (day < op.effectiveFrom || (stop !== undefined && day >= stop)) return null;
      if (overridden.has(`${roomId}|${day}`)) return null; // the exception still decides
      return template.weekly[weekday(day) - 1] ?? [];
    };
    bookings = await tx.query<ActiveBooking>(sql`
      select ${activeColumns} from bookings b join users u on u.id = b.user_id
      where b.room_id = any(${sql.param(ids)}::uuid[]) and b.status in ('pending', 'approved')
        and b.starts_at > app_now() and b.day >= ${op.effectiveFrom}`);
  } else {
    days = [...new Set(op.days)].sort();
    if ((days[0] ?? today) < today) throw new AppError('DAY_IN_PAST');
    if (days.length * rooms.length > MAX_ROOM_DAYS) {
      throw new AppError('TOO_MANY_ITEMS', { params: { max: MAX_ROOM_DAYS } });
    }
    const dayset = new Set(days);
    if (op.kind === 'exception') {
      slots = slotsOrFail(op.slots);
      newSlots = (_roomId, day) => (dayset.has(day) ? slots : null);
    } else {
      const book = await loadScheduleBook(tx, ids, days[0] ?? today, days.at(-1) ?? today);
      newSlots = (roomId, day) =>
        dayset.has(day) && book.hasException(roomId, day) ? book.regular(roomId, day) : null;
    }
    bookings = await tx.query<ActiveBooking>(sql`
      select ${activeColumns} from bookings b join users u on u.id = b.user_id
      where b.room_id = any(${sql.param(ids)}::uuid[]) and b.status in ('pending', 'approved')
        and b.starts_at > app_now() and b.day = any(${sql.param(days)}::date[])`);
  }

  const affected = bookings
    .filter((b) => {
      const s = newSlots(b.room_id, b.day);
      return s !== null && !aligned(s, b.start_min, b.end_min);
    })
    .sort(
      (a, b) =>
        compareStrings(a.day, b.day) ||
        a.start_min - b.start_min ||
        compareStrings(a.room_id, b.room_id) ||
        compareStrings(a.id, b.id),
    );
  const approvedIds = affected
    .filter((b) => b.status === 'approved')
    .map((b) => b.id)
    .sort();
  const token = sha256Hex(
    JSON.stringify([
      'schedule-v1',
      op.kind === 'template' ? op : { kind: op.kind, days, slots },
      input.approvedPolicy,
      input.note,
      rooms.map((r) => [r.id, r.schedule_version]),
      approvedIds,
    ]),
  ).slice(0, 32);
  const toAffected = (b: ActiveBooking): AffectedBooking => ({
    id: b.id,
    roomId: b.room_id,
    day: b.day,
    start: b.start_min,
    end: b.end_min,
    status: b.status,
    applicant: { id: b.user_id, name: b.name, username: b.username },
  });
  const pending = affected.filter((b) => b.status === 'pending');
  const approved = affected.filter((b) => b.status === 'approved');
  return {
    plan: {
      token,
      roomDays: op.kind === 'template' ? rooms.length : rooms.length * days.length,
      pendingCount: pending.length,
      approvedCount: approved.length,
      pending: pending.slice(0, LISTED).map(toAffected),
      approved: approved.slice(0, LISTED).map(toAffected),
    },
    rooms,
    days,
    slots,
    affected,
  };
}

export async function planScheduleChange(
  ctx: AppContext,
  actor: Actor,
  input: ChangeInput,
): Promise<SchedulePlan> {
  return ctx.db.tx(async (tx) => (await computePlan(tx, ctx, actor, input, false)).plan, {
    readOnly: true,
  });
}

/**
 * Applies a previewed change if it still matches its token: writes the new schedule,
 * rejects affected requests and revokes or keeps affected approved bookings.
 */
export async function applyScheduleChange(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof ScheduleApplyRequest>,
): Promise<Impact> {
  return ctx.db.tx(
    async (tx) => {
      const { plan, rooms, days, slots, affected } = await computePlan(tx, ctx, actor, input, true);
      if (plan.token !== input.token) throw new AppError('STALE_PLAN');
      const ids = rooms.map((r) => r.id);
      const op = input.op;
      if (op.kind === 'template') {
        await tx.query(sql`
          insert into room_template_assignments (room_id, effective_from, template_id, created_by)
          select r, ${op.effectiveFrom}, ${op.templateId}, ${actor.userId}
          from unnest(${sql.param(ids)}::uuid[]) as r
          on conflict (room_id, effective_from) do update
            set template_id = excluded.template_id, created_by = excluded.created_by,
                created_at = app_now()`);
      } else if (op.kind === 'exception') {
        await tx.query(sql`
          insert into room_day_exceptions (room_id, day, slots, note, created_by)
          select r, d, ${JSON.stringify(slots)}::jsonb, ${input.note ?? ''}, ${actor.userId}
          from unnest(${sql.param(ids)}::uuid[]) as r cross join unnest(${sql.param(days)}::date[]) as d
          on conflict (room_id, day) do update
            set slots = excluded.slots, note = excluded.note, created_by = excluded.created_by,
                created_at = app_now()`);
      } else {
        await tx.query(sql`
          delete from room_day_exceptions
          where room_id = any(${sql.param(ids)}::uuid[]) and day = any(${sql.param(days)}::date[])`);
      }
      await tx.query(sql`
        update rooms set schedule_version = schedule_version + 1, revision = revision + 1
        where id = any(${sql.param(ids)}::uuid[])`);

      const revoke = input.approvedPolicy === 'revoke';
      const closings: Closing[] = affected
        .filter((b) => b.status === 'pending' || revoke)
        .map((b) => ({
          id: b.id,
          status: b.status === 'pending' ? 'rejected' : 'revoked',
          reason: 'schedule_changed',
          note: input.note,
        }));
      const { changed, events } = await closeBookings(tx, closings, actor);
      const impact: Impact = {
        rejected: changed.filter((b) => b.status === 'rejected').length,
        revoked: changed.filter((b) => b.status === 'revoked').length,
        kept: revoke ? 0 : affected.filter((b) => b.status === 'approved').length,
      };
      await audit(
        tx,
        actor,
        rooms.map((r) => {
          const mine = changed.filter((b) => b.room_id === r.id);
          return {
            action: 'schedule.change',
            targetType: 'room',
            targetId: r.id,
            roomId: r.id,
            departmentId: r.department_id,
            data: {
              kind: op.kind,
              ...(op.kind === 'template'
                ? { templateId: op.templateId, effectiveFrom: op.effectiveFrom }
                : { first: days[0], last: days.at(-1), days: days.length }),
              note: input.note,
              rejected: mine.filter((b) => b.status === 'rejected').length,
              revoked: mine.filter((b) => b.status === 'revoked').length,
            },
          };
        }),
      );
      await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), [
        ...outcomeEvents(changed, input.note),
        ...events,
      ]);
      // Closing the affected bookings and queueing e-mail may have waited for other locks.
      await recheckRoomAccess(tx, actor.userId, ids, 'edit');
      return impact;
    },
    { lockTimeoutMs: 10_000 },
  );
}
