import {
  type AdminRoomDetail,
  type CheckinRules,
  type CreateRoomRequest,
  type Impact,
  type RoomRules,
  type UpdateRoomRequest,
  type UpdateRulesRequest,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import type { SQL } from 'drizzle-orm';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { randomToken, uuidv7 } from '../../lib/ids.ts';
import { assertAdministers, assertRoomAccess, recheckRoomAccess } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { approveInOrder, PENDING_COLUMNS } from '../bookings/approvals.ts';
import type { PendingCandidate } from '../bookings/arbiter.ts';
import { closeBookings, outcomeEvents } from '../bookings/engine.ts';
import { notify, type NotifyEvent } from '../notifications/notify.ts';
import { loadSettings } from '../settings/service.ts';
import { getRoomDetail } from './queries.ts';

/** The campus calendar day of the transaction clock, in SQL. */
export const campusToday = (tz: string): SQL => sql`(app_now() at time zone ${tz})::date`;

/** Assignments in force today and later (the earlier ones are history). */
export const currentAssignments = (roomId: SQL | string, tz: string): SQL => sql`
  a.room_id = ${roomId} and a.effective_from >= coalesce(
    (select max(p.effective_from) from room_template_assignments p
      where p.room_id = a.room_id and p.effective_from <= ${campusToday(tz)}), '-infinity'::date)`;

export async function getAdminRoom(
  q: Queryable,
  ctx: AppContext,
  viewerId: string,
  id: string,
): Promise<AdminRoomDetail> {
  const { row: room, detail } = await getRoomDetail(q, viewerId, id);
  if (!room.can_manage) throw new AppError('FORBIDDEN');
  const tz = ctx.config.campusTz;
  const [counts, assignments, managers] = await Promise.all([
    q.one<{ pending: number; approved: number }>(sql`
      select count(*) filter (where status = 'pending') as pending,
             count(*) filter (where status = 'approved') as approved
      from bookings where room_id = ${id} and status in ('pending', 'approved')
        and starts_at > app_now()`),
    q.query<AdminRoomDetail['assignments'][number]>(sql`
      select a.effective_from as "effectiveFrom",
             json_build_object('id', t.id, 'familyId', t.family_id, 'version', t.version,
                               'name', t.name, 'nameEn', t.name_en) as template
      from room_template_assignments a join time_templates t on t.id = a.template_id
      where ${currentAssignments(id, tz)}
      order by a.effective_from`),
    q.query<AdminRoomDetail['managers'][number]>(sql`
      select u.id, u.name, u.username from room_grants g join users u on u.id = g.user_id
      where g.room_id = ${id} order by u.name, u.username`),
  ]);
  return {
    ...detail,
    scheduleVersion: room.schedule_version,
    upcoming: { pending: counts?.pending ?? 0, approved: counts?.approved ?? 0 },
    assignments,
    managers,
  };
}

async function assertTemplateFor(tx: Tx, templateId: string, departmentId: string) {
  const t = await tx.one<{ department_id: string | null; archived: boolean }>(sql`
    select department_id, archived_at is not null as archived
    from time_templates where id = ${templateId}`);
  if (!t || t.archived || (t.department_id !== null && t.department_id !== departmentId)) {
    throw new AppError('TEMPLATE_NOT_APPLICABLE');
  }
}

async function setTags(tx: Tx, roomId: string, tagIds: readonly string[]) {
  await tx.query(sql`delete from room_tags where room_id = ${roomId}`);
  const ids = [...new Set(tagIds)];
  if (ids.length > 0) {
    await tx.query(sql`
      insert into room_tags (room_id, tag_id)
      select ${roomId}, t from unnest(${sql.param(ids)}::uuid[]) as t`);
  }
}

export async function createRoom(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof CreateRoomRequest>,
): Promise<{ id: string }> {
  return ctx.db.tx(async (tx) => {
    await assertAdministers(tx, actor.userId, [input.departmentId]);
    await assertTemplateFor(tx, input.templateId, input.departmentId);
    const defaults = (await loadSettings(tx)).roomDefaults;
    const rules: RoomRules = { ...defaults.rules, ...input.rules };
    const checkin: CheckinRules = { ...defaults.checkin, ...input.checkin };
    const id = uuidv7();
    await tx.query(sql`
      insert into rooms (id, code, name, name_en, campus_id, building_id, department_id, floor,
                         capacity, description, description_en, enabled, qr_token, approval_mode,
                         max_advance_days, min_lead_minutes, max_duration_minutes,
                         max_active_bookings, department_only, checkin_mode,
                         checkin_open_before, checkin_close_after)
      values (${id}, ${input.code}, ${input.name}, ${input.nameEn}, ${input.campusId},
              ${input.buildingId}, ${input.departmentId}, ${input.floor}, ${input.capacity},
              ${input.description}, ${input.descriptionEn}, ${input.enabled}, ${randomToken(24)},
              ${rules.approvalMode}, ${rules.maxAdvanceDays}, ${rules.minLeadMinutes},
              ${rules.maxDurationMinutes}, ${rules.maxActiveBookings}, ${rules.departmentOnly},
              ${checkin.mode}, ${checkin.openBefore}, ${checkin.closeAfter})`);
    await setTags(tx, id, input.tagIds);
    await tx.query(sql`
      insert into room_template_assignments (room_id, effective_from, template_id, created_by)
      values (${id}, ${campusToday(ctx.config.campusTz)}, ${input.templateId}, ${actor.userId})`);
    await audit(tx, actor, {
      action: 'room.create',
      targetType: 'room',
      targetId: id,
      roomId: id,
      departmentId: input.departmentId,
      data: { code: input.code, name: input.name },
    });
    // The insert may have waited for someone adding a room with the same code, or for
    // someone deleting or changing the code of what the room refers to.
    await assertAdministers(tx, actor.userId, [input.departmentId]);
    return { id };
  });
}

interface LockedRoom {
  department_id: string;
  revision: number;
  enabled: boolean;
  code: string;
  name: string;
  capacity: number;
}

/**
 * Updates a room's record. Disabling it rejects its upcoming requests and, unless told to
 * keep them, revokes its upcoming approved bookings. Moving it to another department takes
 * administering both.
 */
export async function updateRoom(
  ctx: AppContext,
  actor: Actor,
  id: string,
  input: z.output<typeof UpdateRoomRequest>,
): Promise<{ room: AdminRoomDetail; impact: Impact }> {
  const impact = await ctx.db.tx(async (tx) => {
    const current = await tx.one<LockedRoom>(sql`
      select department_id, revision, enabled, code, name, capacity
      from rooms where id = ${id} for no key update`);
    if (!current) throw new AppError('NOT_FOUND');
    const departments = [current.department_id, input.departmentId];
    await assertAdministers(tx, actor.userId, departments);
    if (current.revision !== input.revision) throw new AppError('CONFLICT');
    if (input.departmentId !== current.department_id) {
      const foreign = await tx.one<{ id: string }>(sql`
        select t.id from room_template_assignments a join time_templates t on t.id = a.template_id
        where ${currentAssignments(id, ctx.config.campusTz)}
          and t.department_id is not null and t.department_id <> ${input.departmentId}
        limit 1`);
      if (foreign) throw new AppError('TEMPLATE_NOT_APPLICABLE');
    }
    await tx.query(sql`
      update rooms set code = ${input.code}, name = ${input.name}, name_en = ${input.nameEn},
        campus_id = ${input.campusId}, building_id = ${input.buildingId},
        department_id = ${input.departmentId}, floor = ${input.floor},
        capacity = ${input.capacity}, description = ${input.description},
        description_en = ${input.descriptionEn}, enabled = ${input.enabled},
        revision = revision + 1
      where id = ${id}`);
    await setTags(tx, id, input.tagIds);

    const result: Impact = { rejected: 0, revoked: 0, kept: 0 };
    const opId = uuidv7();
    if (current.enabled && !input.enabled) {
      const upcoming = await tx.query<{ id: string; status: 'pending' | 'approved' }>(sql`
        select id, status from bookings
        where room_id = ${id} and status in ('pending', 'approved') and starts_at > app_now()
        order by id`);
      const revoke = input.approvedPolicy === 'revoke';
      const { changed, events } = await closeBookings(
        tx,
        upcoming
          .filter((b) => b.status === 'pending' || revoke)
          .map((b) => ({
            id: b.id,
            status: b.status === 'pending' ? 'rejected' : 'revoked',
            reason: 'room_disabled',
            note: null,
          })),
        actor,
      );
      result.rejected = changed.filter((b) => b.status === 'rejected').length;
      result.revoked = changed.filter((b) => b.status === 'revoked').length;
      result.kept = revoke ? 0 : upcoming.filter((b) => b.status === 'approved').length;
      await notify(tx, { mail: ctx.config.mail.enabled }, opId, [
        ...outcomeEvents(changed),
        ...events,
      ]);
    }
    const changedFields = (
      [
        ['code', current.code !== input.code],
        ['name', current.name !== input.name],
        ['department', current.department_id !== input.departmentId],
        ['capacity', current.capacity !== input.capacity],
      ] as const
    )
      .filter(([, changed]) => changed)
      .map(([field]) => field);
    await audit(tx, actor, {
      action:
        current.enabled === input.enabled
          ? 'room.update'
          : input.enabled
            ? 'room.enable'
            : 'room.disable',
      targetType: 'room',
      targetId: id,
      roomId: id,
      departmentId: input.departmentId,
      data: { code: input.code, name: input.name, changed: changedFields, ...result },
    });
    // Closing the upcoming bookings and queueing e-mail may have waited for other locks.
    await assertAdministers(tx, actor.userId, departments);
    return result;
  });
  return { room: await getAdminRoom(ctx.db, ctx, actor.userId, id), impact };
}

const RULE_COLUMNS: Record<keyof RoomRules, string> = {
  approvalMode: 'approval_mode',
  maxAdvanceDays: 'max_advance_days',
  minLeadMinutes: 'min_lead_minutes',
  maxDurationMinutes: 'max_duration_minutes',
  maxActiveBookings: 'max_active_bookings',
  departmentOnly: 'department_only',
};
const CHECKIN_COLUMNS: Record<keyof CheckinRules, string> = {
  mode: 'checkin_mode',
  openBefore: 'checkin_open_before',
  closeAfter: 'checkin_close_after',
};

/**
 * Changes booking and check-in rules of up to 300 rooms at once. Rooms switching to
 * automatic approval settle their waiting requests in submission order; check-in changes
 * apply to upcoming approved bookings whose check-in window has not opened yet.
 */
export async function updateRules(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof UpdateRulesRequest>,
): Promise<{ updated: number; approved: number; rejected: number }> {
  const ids = [...new Set(input.roomIds)].sort();
  const sets: SQL[] = [];
  for (const [key, column] of Object.entries(RULE_COLUMNS) as [keyof RoomRules, string][]) {
    if (input.rules[key] !== undefined) sets.push(sql`${sql.raw(column)} = ${input.rules[key]}`);
  }
  for (const [key, column] of Object.entries(CHECKIN_COLUMNS) as [keyof CheckinRules, string][]) {
    if (input.checkin[key] !== undefined) {
      sets.push(sql`${sql.raw(column)} = ${input.checkin[key]}`);
    }
  }
  if (sets.length === 0) return { updated: 0, approved: 0, rejected: 0 };

  return ctx.db.tx(
    async (tx) => {
      const rooms = await tx.query<{
        id: string;
        approval_mode: string;
        department_id: string;
      }>(sql`
        select id, approval_mode, department_id
        from rooms where id = any(${sql.param(ids)}::uuid[])
        order by id for no key update`);
      if (rooms.length < ids.length) throw new AppError('NOT_FOUND');
      await assertRoomAccess(tx, actor.userId, ids, 'edit');
      await tx.query(sql`
        update rooms set ${sql.join(sets, sql`, `)}, revision = revision + 1
        where id = any(${sql.param(ids)}::uuid[])`);

      if (Object.keys(input.checkin).length > 0) {
        // Re-arm check-in for upcoming approved bookings whose window has not opened.
        await tx.query(sql`
          update bookings b set
            checkin_mode = r.checkin_mode,
            checkin_opens_at = case when r.checkin_mode = 'none' then null
                                    else b.starts_at - make_interval(mins => r.checkin_open_before) end,
            checkin_closes_at = case when r.checkin_mode = 'none' then null
                                     else b.starts_at + make_interval(mins => r.checkin_close_after) end,
            attendance = case when r.checkin_mode = 'none' then null else 'expected' end
          from rooms r
          where r.id = b.room_id and b.room_id = any(${sql.param(ids)}::uuid[])
            and b.status = 'approved'
            and (b.checkin_opens_at is null or b.checkin_opens_at > app_now())
            and b.starts_at - make_interval(mins => r.checkin_open_before) > app_now()`);
      }

      const switched =
        input.rules.approvalMode === 'auto'
          ? rooms.filter((r) => r.approval_mode === 'manual').map((r) => r.id)
          : [];
      let approved = 0;
      let rejected = 0;
      const events: NotifyEvent[] = [];
      if (switched.length > 0) {
        const pending = await tx.query<PendingCandidate>(sql`
          select ${PENDING_COLUMNS} from bookings b
          where b.room_id = any(${sql.param(switched)}::uuid[]) and b.status = 'pending'
            and b.starts_at > app_now()`);
        const outcome = await approveInOrder(tx, pending, actor.userId, { supersedeAll: true });
        approved = outcome.approved.length;
        rejected = outcome.superseded.length;
        events.push(...outcomeEvents([...outcome.approved, ...outcome.superseded]));
      }
      await audit(
        tx,
        actor,
        rooms.map((r) => ({
          action: 'room.rules',
          targetType: 'room',
          targetId: r.id,
          roomId: r.id,
          departmentId: r.department_id,
          data: { rules: input.rules, checkin: input.checkin },
        })),
      );
      await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), events);
      // Re-arming check-in, settling requests and queueing e-mail may have waited for locks.
      await recheckRoomAccess(tx, actor.userId, ids, 'edit');
      return { updated: rooms.length, approved, rejected };
    },
    { lockTimeoutMs: 10_000 },
  );
}

/** Issues a new check-in QR token; printed codes stop working. */
export async function rotateQrToken(ctx: AppContext, actor: Actor, id: string): Promise<void> {
  await ctx.db.tx(async (tx) => {
    const room = await tx.one<{ department_id: string }>(sql`
      select department_id from rooms where id = ${id} for no key update`);
    if (!room) throw new AppError('NOT_FOUND');
    await assertRoomAccess(tx, actor.userId, [id], 'edit');
    await tx.query(sql`update rooms set qr_token = ${randomToken(24)} where id = ${id}`);
    await audit(tx, actor, {
      action: 'room.qr_rotate',
      targetType: 'room',
      targetId: id,
      roomId: id,
      departmentId: room.department_id,
    });
    // A new token is a new unique value, which waits for anyone still saving a row that
    // refers to the room (a review, say).
    await recheckRoomAccess(tx, actor.userId, [id], 'edit');
  });
}
