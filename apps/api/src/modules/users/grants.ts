import type { GrantApplyRequest, GrantChangeRequest, GrantPlan } from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex } from '../../lib/ids.ts';
import { loadAccess, requireAdministrator, roomPredicate } from '../access/access.ts';
import { audit } from '../audit/audit.ts';

type Change = z.output<typeof GrantChangeRequest>;

interface PlanRoom {
  id: string;
  code: string;
  name: string;
  name_en: string | null;
  department_id: string;
  editable: boolean;
}

interface PlanUser {
  id: string;
  name: string;
  username: string;
  enabled: boolean;
}

interface Planned {
  plan: GrantPlan;
  rooms: PlanRoom[];
}

/**
 * Room × person pairs for a grant change, with what applying it would change. Only
 * administrators of a room's department (or the whole university) may change its managers;
 * new managers must have an enabled account.
 */
async function buildPlan(q: Queryable, viewerId: string, input: Change): Promise<Planned> {
  requireAdministrator(await loadAccess(q, viewerId));
  const roomIds = [...new Set(input.roomIds)];
  const userIds = [...new Set(input.userIds)];
  const rooms = await q.query<PlanRoom>(sql`
    select r.id, r.code, r.name, r.name_en, r.department_id,
           ${roomPredicate(viewerId, 'edit')} as editable
    from rooms r where r.id = any(${sql.param(roomIds)}::uuid[]) order by r.code, r.id`);
  if (rooms.length !== roomIds.length) {
    throw new AppError('INVALID_REFERENCE', { params: { field: 'roomIds' } });
  }
  if (rooms.some((r) => !r.editable)) throw new AppError('FORBIDDEN');
  const users = await q.query<PlanUser>(sql`
    select id, name, username, enabled from users
    where id = any(${sql.param(userIds)}::uuid[]) order by username`);
  if (
    users.length !== userIds.length ||
    (input.action === 'grant' && users.some((u) => !u.enabled))
  ) {
    throw new AppError('INVALID_REFERENCE', { params: { field: 'userIds' } });
  }
  const existing = await q.query<{ room_id: string; user_id: string }>(sql`
    select room_id, user_id from room_grants
    where room_id = any(${sql.param(roomIds)}::uuid[]) and user_id = any(${sql.param(userIds)}::uuid[])`);
  const granted = new Set(existing.map((g) => `${g.room_id}|${g.user_id}`));
  const rows = rooms.flatMap((room) =>
    users.map((user) => {
      const exists = granted.has(`${room.id}|${user.id}`);
      return {
        room: { id: room.id, code: room.code, name: room.name, nameEn: room.name_en },
        user: { id: user.id, name: user.name, username: user.username },
        exists,
        changes: input.action === 'grant' ? !exists : exists,
      };
    }),
  );
  const token = sha256Hex(
    JSON.stringify([input.action, rows.map((r) => [r.room.id, r.user.id, r.exists])]),
  );
  return { plan: { token, rows, changes: rows.filter((r) => r.changes).length }, rooms };
}

export async function planGrants(
  q: Queryable,
  viewerId: string,
  input: Change,
): Promise<GrantPlan> {
  return (await buildPlan(q, viewerId, input)).plan;
}

async function lockRooms(tx: Tx, ids: readonly string[]): Promise<void> {
  await tx.query(sql`
    select id from rooms where id = any(${sql.param([...new Set(ids)])}::uuid[])
    order by id for no key update`);
}

/** Applies a previewed grant change; the token must still describe the current state. */
export async function applyGrants(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof GrantApplyRequest>,
): Promise<{ changed: number }> {
  return ctx.db.tx(async (tx) => {
    await lockRooms(tx, input.roomIds);
    const { plan, rooms } = await buildPlan(tx, actor.userId, input);
    if (plan.token !== input.token) throw new AppError('STALE_PLAN');
    const pairs = plan.rows.filter((r) => r.changes);
    if (pairs.length === 0) return { changed: 0 };
    const values = pairs.map((p) => ({ room_id: p.room.id, user_id: p.user.id }));
    if (input.action === 'grant') {
      await tx.query(sql`
        insert into room_grants (room_id, user_id, created_by)
        select v.room_id, v.user_id, ${actor.userId}
        from jsonb_to_recordset(${JSON.stringify(values)}::jsonb) as v(room_id uuid, user_id uuid)
        on conflict do nothing`);
    } else {
      await tx.query(sql`
        delete from room_grants g
        using jsonb_to_recordset(${JSON.stringify(values)}::jsonb) as v(room_id uuid, user_id uuid)
        where g.room_id = v.room_id and g.user_id = v.user_id`);
    }
    const departmentOf = new Map(rooms.map((r) => [r.id, r.department_id]));
    await audit(
      tx,
      actor,
      pairs.map((p) => ({
        action: input.action === 'grant' ? 'grant.add' : 'grant.remove',
        targetType: 'user',
        targetId: p.user.id,
        roomId: p.room.id,
        departmentId: departmentOf.get(p.room.id) ?? null,
        data: { room: p.room.code, username: p.user.username },
      })),
    );
    return { changed: pairs.length };
  });
}
