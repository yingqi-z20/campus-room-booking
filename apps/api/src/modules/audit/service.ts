import type { AuditPage, AuditQuery } from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { beforeCursor, cursorTimestamp, encodeCursor } from '../../lib/cursor.ts';
import { managesAnyRoom } from '../access/access.ts';

interface Row {
  id: string;
  created_at: Date;
  cursor_at: string;
  actor: { id: string; name: string; username: string } | null;
  ip: string | null;
  request_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  room: { id: string; code: string; name: string; nameEn: string | null } | null;
  department: { id: string; code: string; name: string; nameEn: string | null } | null;
  data: Record<string, unknown>;
}

/**
 * The activity log, newest first. University administrators see everything; department
 * administrators the entries of their departments and their rooms; room managers the
 * entries of the rooms they manage. Entries without a room or department (people, roles,
 * settings) are for university administrators only.
 */
export async function listAudit(
  q: Queryable,
  ctx: AppContext,
  viewerId: string,
  query: z.output<typeof AuditQuery>,
): Promise<AuditPage> {
  if (!(await managesAnyRoom(q, viewerId))) throw new AppError('FORBIDDEN');
  const schoolAdmin = sql`exists (select 1 from viewer_roles where department_id is null)`;
  const departments = sql`select department_id from viewer_roles where department_id is not null`;
  const visible = sql`exists (select 1 from users where id = ${viewerId} and enabled)
    and (${schoolAdmin} or a.department_id in (${departments})
      or a.room_id in (select id from rooms where department_id in (${departments}))
      or a.room_id in (select room_id from room_grants where user_id = ${viewerId}))`;
  const where: SQL[] = [visible];
  if (query.action) {
    where.push(
      query.action.endsWith('.')
        ? sql`starts_with(a.action, ${query.action})`
        : sql`a.action = ${query.action}`,
    );
  }
  if (query.actorId) where.push(sql`a.actor_id = ${query.actorId}`);
  if (query.roomId) where.push(sql`a.room_id = ${query.roomId}`);
  if (query.departmentId) where.push(sql`a.department_id = ${query.departmentId}`);
  if (query.targetType) where.push(sql`a.target_type = ${query.targetType}`);
  if (query.targetId) where.push(sql`a.target_id = ${query.targetId}`);
  const tz = ctx.config.campusTz;
  if (query.from)
    where.push(sql`a.created_at >= (${query.from}::date)::timestamp at time zone ${tz}`);
  if (query.to) {
    where.push(sql`a.created_at < (${query.to}::date + 1)::timestamp at time zone ${tz}`);
  }
  const before = beforeCursor(
    query.cursor,
    sql`a.created_at`,
    sql`a.id`,
    sql`from audit_log a where ${visible}`,
  );

  const rows = await q.query<Row>(sql`
    with viewer_roles as (select department_id from admin_roles where user_id = ${viewerId})
    select a.id, a.created_at, ${cursorTimestamp(sql`a.created_at`)} as cursor_at,
           case when ${schoolAdmin} then host(a.ip) end as ip,
           a.request_id, a.action, a.target_type,
           a.target_id, a.data,
           case when u.id is null then null
                else json_build_object('id', u.id, 'name', u.name, 'username', u.username) end
             as actor,
           case when r.id is null then null
                else json_build_object('id', r.id, 'code', r.code, 'name', r.name,
                                       'nameEn', r.name_en) end as room,
           case when d.id is null then null
                else json_build_object('id', d.id, 'code', d.code, 'name', d.name,
                                       'nameEn', d.name_en) end as department
    from audit_log a
      left join users u on u.id = a.actor_id
      left join rooms r on r.id = a.room_id
      left join departments d on d.id = a.department_id
    where ${sql.join(where, sql` and `)} ${before}
    order by a.created_at desc, a.id desc limit ${query.limit + 1}`);
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      id: r.id,
      at: r.created_at.toISOString(),
      actor: r.actor,
      ip: r.ip,
      requestId: r.request_id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      room: r.room,
      department: r.department,
      data: r.data,
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor(last.cursor_at, last.id) : null,
  };
}
