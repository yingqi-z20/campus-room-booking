import type {
  AttendanceRecord,
  AttendanceRequest,
  BookingOut,
  ItemResults,
  NoShowPolicy,
  Restriction,
  RestrictionQuery,
  RestrictRequest,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { safeEqual, uuidv7 } from '../../lib/ids.ts';
import {
  allowedRooms,
  loadAccess,
  recheckRoomAccess,
  recheckSchoolAdmin,
  requireSchoolAdmin,
} from '../access/access.ts';
import { audit, type AuditEntry } from '../audit/audit.ts';
import { getBooking } from '../bookings/queries.ts';
import { notify, type NotifyEvent } from '../notifications/notify.ts';
import { loadSettings } from '../settings/service.ts';

type State = 'expected' | 'checked_in' | 'no_show' | 'excused';
type TargetState = Exclude<State, 'expected'>;

/** An approved booking with check-in, locked by the caller. */
interface Target {
  id: string;
  user_id: string;
  room_id: string;
  department_id: string;
  day: string;
  start_min: number;
  end_min: number;
  status: string;
  checkin_mode: 'none' | 'app' | 'qr';
  checkin_opens_at: Date | null;
  checkin_closes_at: Date | null;
  attendance: State | null;
  qr_token: string;
  room_code: string;
  room_name: string;
  room_name_en: string | null;
}

const TARGET_COLUMNS = sql`b.id, b.user_id, b.room_id, r.department_id, b.day, b.start_min,
  b.end_min, b.status, b.checkin_mode, b.checkin_opens_at, b.checkin_closes_at, b.attendance,
  r.qr_token, r.code as room_code, r.name as room_name, r.name_en as room_name_en`;

interface Change {
  target: Target;
  to: TargetState;
  note: string | null;
}

const DAY_MS = 86_400_000;

const itemOf = (t: Target) => ({
  bookingId: t.id,
  roomId: t.room_id,
  roomCode: t.room_code,
  roomName: t.room_name,
  roomNameEn: t.room_name_en,
  day: t.day,
  start: t.start_min,
  end: t.end_min,
});

/** Locks users in id order (the first step of the lock protocol). */
async function lockUsers(tx: Tx, userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  await tx.query(sql`
    select id from users where id = any(${sql.param([...new Set(userIds)].sort())}::uuid[])
    order by id for no key update`);
}

/**
 * Writes attendance changes and their consequences: no-show strikes are recorded or
 * voided, voiding a strike lifts the automatic restriction it led to, and users reaching
 * the no-show threshold are restricted. Callers hold the user and booking locks.
 */
async function applyChanges(
  tx: Tx,
  changes: readonly Change[],
  actorId: string | null,
  now: Date,
  policy: NoShowPolicy,
): Promise<{ events: NotifyEvent[]; audits: AuditEntry[] }> {
  const events: NotifyEvent[] = [];
  const audits: AuditEntry[] = [];
  if (changes.length === 0) return { events, audits };

  const rows = changes.map((c) => ({ id: c.target.id, attendance: c.to }));
  await tx.query(sql`
    update bookings b set attendance = v.attendance,
      checked_in_at = case when v.attendance = 'checked_in' then coalesce(b.checked_in_at, ${now})
                           else null end
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as v(id uuid, attendance text)
    where b.id = v.id`);
  const logged = changes.map((c) => ({
    id: uuidv7(),
    booking_id: c.target.id,
    kind: c.to,
    note: c.note,
  }));
  await tx.query(sql`
    insert into attendance_events (id, booking_id, kind, actor_id, note)
    select v.id, v.booking_id, v.kind, ${actorId}, v.note
    from jsonb_to_recordset(${JSON.stringify(logged)}::jsonb)
      as v(id uuid, booking_id uuid, kind text, note text)`);

  // Leaf rows (strikes, restrictions) in user order.
  const voiding = changes
    .filter((c) => c.target.attendance === 'no_show' && c.to !== 'no_show')
    .map((c) => c.target.id);
  if (voiding.length > 0) {
    const strikes = await tx.query<{ id: string; restriction_id: string | null }>(sql`
      select id, restriction_id from no_show_strikes
      where booking_id = any(${sql.param(voiding)}::uuid[]) order by user_id, id for update`);
    await tx.query(sql`
      update no_show_strikes set voided = true, restriction_id = null
      where id = any(${sql.param(strikes.map((s) => s.id))}::uuid[])`);
    const linked = [
      ...new Set(strikes.flatMap((s) => (s.restriction_id ? [s.restriction_id] : []))),
    ];
    if (linked.length > 0) {
      const lifted = await tx.query<{ id: string; user_id: string }>(sql`
        update booking_restrictions set lifted_at = ${now}, lifted_by = ${actorId}
        where id = any(${sql.param(linked)}::uuid[]) and source = 'auto'
          and lifted_at is null and ends_at > ${now}
        returning id, user_id`);
      if (lifted.length > 0) {
        // The other strikes behind a lifted restriction count again.
        await tx.query(sql`
          update no_show_strikes set restriction_id = null
          where restriction_id = any(${sql.param(lifted.map((l) => l.id))}::uuid[])`);
      }
      for (const l of lifted) {
        events.push({ userId: l.user_id, type: 'restriction_lifted', reason: 'strike_voided' });
        audits.push({
          action: 'restriction.lift',
          targetType: 'restriction',
          targetId: l.id,
          data: { userId: l.user_id, reason: 'strike_voided' },
        });
      }
    }
  }

  const striking = changes.filter((c) => c.to === 'no_show' && c.target.attendance !== 'no_show');
  if (striking.length > 0) {
    const strikes = striking
      .map((c) => ({
        id: uuidv7(),
        user_id: c.target.user_id,
        booking_id: c.target.id,
        occurred_at: (c.target.checkin_closes_at ?? now).toISOString(),
      }))
      .sort((a, b) => (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0));
    await tx.query(sql`
      insert into no_show_strikes (id, user_id, booking_id, occurred_at)
      select v.id, v.user_id, v.booking_id, v.occurred_at
      from jsonb_to_recordset(${JSON.stringify(strikes)}::jsonb)
        as v(id uuid, user_id uuid, booking_id uuid, occurred_at timestamptz)
      on conflict (booking_id) do update set voided = false, restriction_id = null,
        occurred_at = excluded.occurred_at`);
    for (const userId of [...new Set(strikes.map((s) => s.user_id))]) {
      const restriction = await enforcePolicy(tx, userId, now, policy);
      if (restriction) {
        events.push({
          userId,
          type: 'restriction_applied',
          reason: 'auto',
          until: restriction.endsAt.toISOString(),
          count: restriction.strikes,
        });
        audits.push({
          action: 'restriction.auto',
          targetType: 'restriction',
          targetId: restriction.id,
          data: { userId, endsAt: restriction.endsAt.toISOString(), strikes: restriction.strikes },
        });
      }
    }
  }
  return { events, audits };
}

/**
 * Restricts a user who reached the no-show threshold. Strikes count once: those behind
 * a restriction are linked to it. A new restriction starts now and runs `restrictDays`
 * past the end of any restriction already in force.
 */
async function enforcePolicy(
  tx: Tx,
  userId: string,
  now: Date,
  policy: NoShowPolicy,
): Promise<{ id: string; endsAt: Date; strikes: number } | null> {
  const counting = await tx.query<{ id: string }>(sql`
    select id from no_show_strikes
    where user_id = ${userId} and not voided and restriction_id is null
      and occurred_at > ${new Date(now.getTime() - policy.windowDays * DAY_MS)}
    order by id for update`);
  if (counting.length < policy.threshold) return null;
  const current = await tx.one<{ until: Date | null }>(sql`
    select max(ends_at) as until from booking_restrictions
    where user_id = ${userId} and lifted_at is null and starts_at <= ${now} and ends_at > ${now}`);
  const base = current?.until && current.until > now ? current.until : now;
  const endsAt = new Date(base.getTime() + policy.restrictDays * DAY_MS);
  const id = uuidv7();
  await tx.query(sql`
    insert into booking_restrictions (id, user_id, starts_at, ends_at, source)
    values (${id}, ${userId}, ${now}, ${endsAt}, 'auto')`);
  await tx.query(sql`
    update no_show_strikes set restriction_id = ${id}
    where id = any(${sql.param(counting.map((c) => c.id))}::uuid[])`);
  return { id, endsAt, strikes: counting.length };
}

// ---------------------------------------------------------------------------
// Check-in

function assertCheckinOpen(t: Target, now: Date, token: string | null): void {
  if (t.status !== 'approved' || t.checkin_mode === 'none' || !t.checkin_opens_at) {
    throw new AppError('CHECKIN_NOT_REQUIRED');
  }
  if (t.checkin_mode === 'qr' && (token === null || !safeEqual(token, t.qr_token))) {
    throw new AppError('CHECKIN_TOKEN_INVALID');
  }
  if (t.attendance === 'checked_in') return;
  if (now < t.checkin_opens_at) {
    throw new AppError('CHECKIN_NOT_OPEN', {
      params: { opensAt: t.checkin_opens_at.toISOString() },
    });
  }
  if (t.checkin_closes_at && now >= t.checkin_closes_at) throw new AppError('CHECKIN_CLOSED');
}

async function checkInTarget(ctx: AppContext, tx: Tx, actor: Actor, t: Target, now: Date) {
  if (t.attendance === 'checked_in') return;
  const policy = (await loadSettings(tx)).noShow;
  // A no-show marked early by a manager is overturned by checking in within the window.
  const { events, audits } = await applyChanges(
    tx,
    [{ target: t, to: 'checked_in', note: null }],
    actor.userId,
    now,
    policy,
  );
  await audit(tx, actor, audits);
  await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), events);
}

/** The applicant checks in to one booking (QR rooms need the room's token). */
export async function checkIn(
  ctx: AppContext,
  actor: Actor,
  bookingId: string,
  token: string | null,
): Promise<BookingOut> {
  await ctx.db.tx(async (tx) => {
    await lockUsers(tx, [actor.userId]);
    const t = await tx.one<Target>(sql`
      select ${TARGET_COLUMNS} from bookings b join rooms r on r.id = b.room_id
      where b.id = ${bookingId} and b.user_id = ${actor.userId} for no key update of b`);
    if (!t) throw new AppError('NOT_FOUND');
    const now = await tx.now();
    assertCheckinOpen(t, now, token);
    await checkInTarget(ctx, tx, actor, t, now);
  });
  return getBooking(ctx.db, actor.userId, bookingId);
}

/** Check-in from the room's QR code: the applicant's booking whose window is open. */
export async function checkInAtRoom(
  ctx: AppContext,
  actor: Actor,
  roomId: string,
  token: string,
): Promise<BookingOut> {
  const bookingId = await ctx.db.tx(async (tx) => {
    await lockUsers(tx, [actor.userId]);
    const room = await tx.one<{ qr_token: string }>(
      sql`select qr_token from rooms where id = ${roomId}`,
    );
    if (!room || !safeEqual(token, room.qr_token)) throw new AppError('CHECKIN_TOKEN_INVALID');
    const now = await tx.now();
    const open = await tx.query<Target>(sql`
      select ${TARGET_COLUMNS} from bookings b join rooms r on r.id = b.room_id
      where b.user_id = ${actor.userId} and b.room_id = ${roomId} and b.status = 'approved'
        and b.checkin_mode <> 'none' and b.checkin_opens_at <= ${now}
        and b.checkin_closes_at > ${now}
      order by b.starts_at, b.id for no key update of b`);
    const t = open.find((b) => b.attendance !== 'checked_in') ?? open[0];
    if (!t) throw new AppError('CHECKIN_NO_BOOKING');
    await checkInTarget(ctx, tx, actor, t, now);
    return t.id;
  });
  return getBooking(ctx.db, actor.userId, bookingId);
}

// ---------------------------------------------------------------------------
// Corrections by room managers

/** Room managers correct attendance item by item, with a reason shown to the applicant. */
export async function correctAttendance(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof AttendanceRequest>,
): Promise<ItemResults> {
  const ids = [...new Set(input.ids)];
  return ctx.db.tx(
    async (tx) => {
      const bookings = await tx.query<Pick<Target, 'id' | 'user_id' | 'room_id'>>(sql`
        select id, user_id, room_id from bookings where id = any(${sql.param(ids)}::uuid[])`);
      await lockUsers(
        tx,
        bookings.map((b) => b.user_id),
      );
      // Hold the rooms' departments stable through the audit, taking rooms before bookings.
      const roomIds = [...new Set(bookings.map((b) => b.room_id))];
      await tx.query(sql`
        select id from rooms where id = any(${sql.param(roomIds)}::uuid[]) order by id for share`);
      const targets = await tx.query<Target>(sql`
        select ${TARGET_COLUMNS}
        from bookings b join rooms r on r.id = b.room_id
        where b.id = any(${sql.param(bookings.map((b) => b.id))}::uuid[])
        order by b.id for no key update of b`);
      const allowed = await allowedRooms(tx, actor.userId, roomIds, 'manage');
      const byId = new Map(targets.map((t) => [t.id, t]));
      const now = await tx.now();
      const codes = new Map<string, string | null>();
      const changes: Change[] = [];
      for (const id of ids) {
        const t = byId.get(id);
        if (!t) codes.set(id, 'NOT_FOUND');
        else if (!allowed.has(t.room_id)) codes.set(id, 'FORBIDDEN');
        else if (t.status !== 'approved' || t.attendance === null || !t.checkin_opens_at) {
          codes.set(id, 'CHECKIN_NOT_REQUIRED');
        } else if (now < t.checkin_opens_at) codes.set(id, 'CHECKIN_NOT_OPEN');
        else {
          codes.set(id, null);
          if (t.attendance !== input.attendance) {
            changes.push({ target: t, to: input.attendance, note: input.note });
          }
        }
      }
      const policy = (await loadSettings(tx)).noShow;
      const { events, audits } = await applyChanges(tx, changes, actor.userId, now, policy);
      await audit(tx, actor, [
        ...changes.map((c) => ({
          action: 'attendance.correct',
          targetType: 'booking',
          targetId: c.target.id,
          roomId: c.target.room_id,
          departmentId: c.target.department_id,
          data: {
            applicant: c.target.user_id,
            from: c.target.attendance,
            to: c.to,
            note: c.note,
          },
        })),
        ...audits,
      ]);
      await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), [
        ...changes
          .filter((c) => c.target.user_id !== actor.userId)
          .map((c) => ({
            userId: c.target.user_id,
            type: 'attendance_corrected' as const,
            items: [itemOf(c.target)],
            reason: c.to,
            note: c.note,
          })),
        ...events,
      ]);
      // Voiding strikes and queueing e-mail may have waited for other locks.
      await recheckRoomAccess(
        tx,
        actor.userId,
        changes.map((c) => c.target.room_id),
        'manage',
      );
      const results = ids.map((id) => {
        const code = codes.get(id) ?? null;
        return { id, ok: code === null, code };
      });
      const succeeded = results.filter((r) => r.ok).length;
      return { results, succeeded, failed: results.length - succeeded };
    },
    { lockTimeoutMs: 10_000 },
  );
}

// ---------------------------------------------------------------------------
// No-show scan (worker)

/**
 * Marks approved bookings whose check-in window closed without a check-in as no-shows,
 * one transaction per user, and applies the no-show policy.
 */
export async function scanNoShows(
  ctx: AppContext,
  options: { maxUsers?: number } = {},
): Promise<{ users: number; noShows: number; restricted: number }> {
  const due = await ctx.db.query<{ user_id: string }>(sql`
    select distinct user_id from bookings
    where status = 'approved' and attendance = 'expected' and checkin_closes_at <= app_now()
    limit ${options.maxUsers ?? 200}`);
  let noShows = 0;
  let restricted = 0;
  for (const { user_id: userId } of due.sort((a, b) => (a.user_id < b.user_id ? -1 : 1))) {
    await ctx.db.tx(async (tx) => {
      await lockUsers(tx, [userId]);
      const now = await tx.now();
      const targets = await tx.query<Target>(sql`
        select ${TARGET_COLUMNS} from bookings b join rooms r on r.id = b.room_id
        where b.user_id = ${userId} and b.status = 'approved' and b.attendance = 'expected'
          and b.checkin_closes_at <= ${now}
        order by b.id for no key update of b`);
      if (targets.length === 0) return;
      const policy = (await loadSettings(tx)).noShow;
      const { events, audits } = await applyChanges(
        tx,
        targets.map((t) => ({ target: t, to: 'no_show', note: null })),
        null,
        now,
        policy,
      );
      await audit(tx, null, audits);
      await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), [
        { userId, type: 'no_show_recorded', items: targets.map(itemOf) },
        ...events,
      ]);
      noShows += targets.length;
      restricted += events.filter((e) => e.type === 'restriction_applied').length;
    });
  }
  return { users: due.length, noShows, restricted };
}

// ---------------------------------------------------------------------------
// Restrictions

interface RestrictionRow {
  id: string;
  user: Restriction['user'];
  source: Restriction['source'];
  starts_at: Date;
  ends_at: Date;
  note: string | null;
  created_by: Restriction['createdBy'];
  created_at: Date;
  lifted_at: Date | null;
  lifted_by: Restriction['createdBy'];
  lift_note: string | null;
  active: boolean;
  total: number;
}

const person = (alias: string, column: string) =>
  sql.raw(`
  (select json_build_object('id', ${alias}.id, 'name', ${alias}.name, 'username', ${alias}.username)
     from users ${alias} where ${alias}.id = r.${column})`);

const RESTRICTION_SELECT = sql`
  select r.id, ${person('ru', 'user_id')} as user, r.source, r.starts_at, r.ends_at, r.note,
         ${person('rc', 'created_by')} as created_by, r.created_at, r.lifted_at,
         ${person('rl', 'lifted_by')} as lifted_by, r.lift_note,
         (r.lifted_at is null and r.starts_at <= app_now() and r.ends_at > app_now()) as active,
         count(*) over () as total
  from booking_restrictions r`;

function toRestriction(r: RestrictionRow): Restriction {
  return {
    id: r.id,
    user: r.user,
    source: r.source,
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(),
    note: r.note,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    lifted: r.lifted_at
      ? { at: r.lifted_at.toISOString(), by: r.lifted_by, note: r.lift_note }
      : null,
    active: r.active,
  };
}

async function restrictionById(q: Queryable, id: string): Promise<Restriction> {
  const row = await q.one<RestrictionRow>(sql`${RESTRICTION_SELECT} where r.id = ${id}`);
  if (!row) throw new AppError('NOT_FOUND');
  return toRestriction(row);
}

export async function listRestrictions(
  q: Queryable,
  viewerId: string,
  query: z.output<typeof RestrictionQuery>,
) {
  requireSchoolAdmin(await loadAccess(q, viewerId));
  const where: SQL[] = [sql`true`];
  if (query.userId) where.push(sql`r.user_id = ${query.userId}`);
  if (query.active === true) {
    where.push(sql`r.lifted_at is null and r.starts_at <= app_now() and r.ends_at > app_now()`);
  } else if (query.active === false) {
    where.push(
      sql`not (r.lifted_at is null and r.starts_at <= app_now() and r.ends_at > app_now())`,
    );
  }
  const rows = await q.query<RestrictionRow>(sql`
    ${RESTRICTION_SELECT} where ${sql.join(where, sql` and `)}
    order by r.created_at desc, r.id desc
    limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}`);
  return {
    items: rows.map(toRestriction),
    total: rows[0]?.total ?? 0,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** A manual restriction from now on (school administrators). */
export async function restrictUser(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof RestrictRequest>,
): Promise<Restriction> {
  const id = await ctx.db.tx(async (tx) => {
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const user = await tx.one<{ id: string }>(
      sql`select id from users where id = ${input.userId} for no key update`,
    );
    if (!user) throw new AppError('NOT_FOUND');
    const now = await tx.now();
    const endsAt = new Date(now.getTime() + input.days * DAY_MS);
    const restrictionId = uuidv7();
    await tx.query(sql`
      insert into booking_restrictions (id, user_id, starts_at, ends_at, source, note, created_by)
      values (${restrictionId}, ${input.userId}, ${now}, ${endsAt}, 'manual', ${input.note},
              ${actor.userId})`);
    await audit(tx, actor, {
      action: 'restriction.create',
      targetType: 'restriction',
      targetId: restrictionId,
      data: { userId: input.userId, days: input.days, note: input.note },
    });
    await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), [
      {
        userId: input.userId,
        type: 'restriction_applied',
        reason: 'manual',
        note: input.note,
        until: endsAt.toISOString(),
      },
    ]);
    // Locking the person and queueing e-mail may have waited for other changes.
    await recheckSchoolAdmin(tx, actor.userId);
    return restrictionId;
  });
  return restrictionById(ctx.db, id);
}

/** Lifts a restriction in force (school administrators). */
export async function liftRestriction(
  ctx: AppContext,
  actor: Actor,
  id: string,
  note: string,
): Promise<Restriction> {
  await ctx.db.tx(async (tx) => {
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const owner = await tx.one<{ user_id: string }>(
      sql`select user_id from booking_restrictions where id = ${id}`,
    );
    if (!owner) throw new AppError('NOT_FOUND');
    await lockUsers(tx, [owner.user_id]);
    const now = await tx.now();
    const lifted = await tx.one<{ id: string }>(sql`
      update booking_restrictions set lifted_at = ${now}, lifted_by = ${actor.userId},
        lift_note = ${note}
      where id = ${id} and lifted_at is null and ends_at > ${now}
      returning id`);
    if (!lifted) throw new AppError('CONFLICT');
    await audit(tx, actor, {
      action: 'restriction.lift',
      targetType: 'restriction',
      targetId: id,
      data: { userId: owner.user_id, note },
    });
    await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), [
      { userId: owner.user_id, type: 'restriction_lifted', reason: 'manual', note },
    ]);
    // Locking the person and queueing e-mail may have waited for other changes.
    await recheckSchoolAdmin(tx, actor.userId);
  });
  return restrictionById(ctx.db, id);
}

/** Attendance standing of one person (themselves, or for school administrators). */
export async function attendanceRecord(
  q: Queryable,
  viewerId: string,
  userId: string,
): Promise<AttendanceRecord> {
  if (viewerId !== userId) requireSchoolAdmin(await loadAccess(q, viewerId));
  const settings = await loadSettings(q);
  const policy = settings.noShow;
  const [user, counts, restrictions, strikes] = await Promise.all([
    q.one<{ restricted_until: Date | null }>(sql`
      select (select max(ends_at) from booking_restrictions
              where user_id = u.id and lifted_at is null and starts_at <= app_now()
                and ends_at > app_now()) as restricted_until
      from users u where u.id = ${userId}`),
    q.one<{ counting: number; no_shows: number; voided: number }>(sql`
      select count(*) filter (where not voided and restriction_id is null
               and occurred_at > app_now() - make_interval(days => ${policy.windowDays})) as counting,
             count(*) filter (where not voided) as no_shows,
             count(*) filter (where voided) as voided
      from no_show_strikes where user_id = ${userId}`),
    q.query<RestrictionRow>(sql`
      ${RESTRICTION_SELECT} where r.user_id = ${userId}
      order by r.created_at desc, r.id desc limit 50`),
    q.query<{
      booking_id: string;
      room_id: string;
      code: string;
      name: string;
      name_en: string | null;
      day: string;
      start_min: number;
      end_min: number;
      occurred_at: Date;
      voided: boolean;
      counted: boolean;
    }>(sql`
      select s.booking_id, r.id as room_id, r.code, r.name, r.name_en, b.day, b.start_min,
             b.end_min, s.occurred_at, s.voided, s.restriction_id is not null as counted
      from no_show_strikes s join bookings b on b.id = s.booking_id join rooms r on r.id = b.room_id
      where s.user_id = ${userId} order by s.occurred_at desc, s.id desc limit 50`),
  ]);
  if (!user) throw new AppError('NOT_FOUND');
  return {
    policy,
    restrictedUntil: user.restricted_until?.toISOString() ?? null,
    counting: counts?.counting ?? 0,
    allTime: {
      restrictions: restrictions[0]?.total ?? 0,
      noShows: counts?.no_shows ?? 0,
      voidedNoShows: counts?.voided ?? 0,
    },
    restrictions: restrictions.map(toRestriction),
    strikes: strikes.map((s) => ({
      bookingId: s.booking_id,
      room: { id: s.room_id, code: s.code, name: s.name, nameEn: s.name_en },
      day: s.day,
      start: s.start_min,
      end: s.end_min,
      occurredAt: s.occurred_at.toISOString(),
      voided: s.voided,
      counted: s.counted,
    })),
  };
}
