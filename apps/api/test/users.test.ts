import type {
  AdminRoomDetail,
  AdminUser,
  GrantPlan,
  UpdateUserResponse,
  UserPage,
} from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import type { Actor } from '../src/http/request.ts';
import { AppError } from '../src/lib/errors.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import { setRoles } from '../src/modules/users/service.ts';
import { API, errorCode, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { seedRoom } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  NOW,
  statusOf,
  type World,
} from './support/world.ts';

let t: TestApp;
let w: World;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
});
afterEach(async () => {
  await t.tdb.setClock(NOW);
});
afterAll(async () => {
  await t.close();
});

const actorOf = (who: SignedIn): Actor => ({
  userId: who.userId,
  ip: '127.0.0.1',
  requestId: 'test',
  locale: 'zh-CN',
});

async function otherDepartment(): Promise<string> {
  const id = uuidv7();
  await t.ctx.db.query(sql`
    insert into departments (id, code, name) values (${id}, ${`d-${id.slice(-8)}`}, '理学院')`);
  return id;
}

async function auditActions(targetId: string): Promise<string[]> {
  const rows = await t.ctx.db.query<{ action: string }>(sql`
    select action from audit_log where target_id = ${targetId} and action like 'user.%'
    order by id`);
  return rows.map((r) => r.action);
}

describe('people', () => {
  it('lists people for administrators, with filters', async () => {
    const dept = w.catalog.departmentId;
    const other = await otherDepartment();
    const deptAdmin = await signIn(t, { adminOf: [dept], name: '院系管理员' });
    const inside = await signIn(t, {
      name: '院内同学',
      departmentId: dept,
      email: 'in@example.edu',
    });
    const outside = await signIn(t, {
      name: '院外同学',
      departmentId: other,
      email: 'out@example.edu',
    });
    const room = await w.room();
    const manager = await signIn(t, { name: '房间管理员', grants: [room] });

    expect(errorCode(await inside.client.get(`${API}/admin/users`))).toBe('FORBIDDEN');

    const search = await deptAdmin.client.get(`${API}/admin/users?q=${encodeURIComponent('同学')}`);
    expect(search.statusCode, search.body).toBe(200);
    const page = search.json<UserPage>();
    expect(page.total).toBe(2);
    // E-mail addresses only for members of the departments one administers.
    expect(page.items.map((u) => [u.id, u.email])).toEqual(
      expect.arrayContaining([
        [inside.userId, 'in@example.edu'],
        [outside.userId, null],
      ]),
    );
    const all = (await w.school.client.get(`${API}/admin/users?q=out%40example`)).json<UserPage>();
    expect(all.items.map((u) => u.email)).toEqual(['out@example.edu']);

    const ids = async (query: string) =>
      (await w.school.client.get(`${API}/admin/users?pageSize=100&${query}`))
        .json<UserPage>()
        .items.map((u) => u.id);
    expect(await ids('role=school')).toContain(w.school.userId);
    expect(await ids('role=school')).not.toContain(deptAdmin.userId);
    expect(await ids('role=department')).toEqual([deptAdmin.userId]);
    expect(await ids('role=manager')).toEqual([manager.userId]);
    const none = await ids('role=none');
    expect(none).toContain(inside.userId);
    expect(none).not.toContain(manager.userId);
    expect(await ids(`departmentId=${other}`)).toEqual([outside.userId]);
    expect(await ids('enabled=false')).toEqual([]);

    const detail = (
      await deptAdmin.client.get(`${API}/admin/users/${manager.userId}`)
    ).json<AdminUser>();
    expect(detail).toMatchObject({
      name: '房间管理员',
      enabled: true,
      source: 'local',
      sso: false,
      hasPassword: true,
      roles: { schoolAdmin: false, departments: [], grantedRooms: 1 },
      restrictedUntil: null,
    });
    expect(detail.lastLoginAt).not.toBeNull();
  });

  it('creates people ahead of their first sign-in and edits them', async () => {
    const dept = w.catalog.departmentId;
    const res = await w.school.client.post(`${API}/admin/users`, {
      username: ' Zhang.San ',
      name: '张三',
      email: 'zhangsan@example.edu',
      departmentId: dept,
    });
    expect(res.statusCode, res.body).toBe(201);
    const user = res.json<AdminUser>();
    expect(user).toMatchObject({
      username: 'zhang.san',
      name: '张三',
      email: 'zhangsan@example.edu',
      department: { id: dept, name: '工程学院' },
      source: 'admin',
      sso: false,
      hasPassword: false,
      lastLoginAt: null,
    });

    const again = await w.school.client.post(`${API}/admin/users`, {
      username: 'ZHANG.SAN',
      name: '另一个张三',
    });
    expect(errorCode(again)).toBe('DUPLICATE');
    expect(
      errorCode(
        await w.school.client.post(`${API}/admin/users`, {
          username: 'bad name',
          name: '空格',
        }),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      errorCode(
        await w.school.client.post(`${API}/admin/users`, {
          username: 'mail',
          name: '邮箱',
          email: 'not-an-address',
        }),
      ),
    ).toBe('VALIDATION_FAILED');
    const deptAdmin = await signIn(t, { adminOf: [dept] });
    expect(
      errorCode(
        await deptAdmin.client.post(`${API}/admin/users`, { username: 'li.si', name: '李四' }),
      ),
    ).toBe('FORBIDDEN');

    const put = await w.school.client.put(`${API}/admin/users/${user.id}`, {
      name: '张三丰',
      email: null,
      departmentId: null,
      enabled: true,
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json<UpdateUserResponse>()).toMatchObject({
      user: { name: '张三丰', email: null, department: null },
      withdrawn: 0,
    });
    const missing = await w.school.client.put(`${API}/admin/users/${uuidv7()}`, {
      name: '无此人',
      email: null,
      departmentId: null,
      enabled: true,
    });
    expect(errorCode(missing)).toBe('NOT_FOUND');
    expect(await auditActions(user.id)).toEqual(['user.create', 'user.update']);
    const change = await t.ctx.db.one<{ data: { changed: string[] } }>(sql`
      select data from audit_log where target_id = ${user.id} and action = 'user.update'`);
    expect(change?.data.changed).toEqual(['name', 'email', 'department']);
  });

  it('keeps contact numbers, set by administrators or by people themselves', async () => {
    const dept = w.catalog.departmentId;
    const res = await w.school.client.post(`${API}/admin/users`, {
      username: 'phone.owner',
      name: '王电话',
      phone: '+86 (10) 1234-5678',
      departmentId: dept,
    });
    expect(res.statusCode, res.body).toBe(201);
    const user = res.json<AdminUser>();
    expect(user.phone).toBe('+86 (10) 1234-5678');
    for (const phone of ['not a number', '12', '010-1234 5678 转 x', '1'.repeat(41)]) {
      const bad = await w.school.client.post(`${API}/admin/users`, {
        username: `bad.phone.${phone.length}`,
        name: '号码错',
        phone,
      });
      expect(errorCode(bad), phone).toBe('VALIDATION_FAILED');
    }

    // Like e-mail addresses: department administrators see their own members' numbers only.
    const own = await signIn(t, { adminOf: [dept] });
    const foreign = await signIn(t, { adminOf: [await otherDepartment()] });
    const seenBy = async (who: SignedIn) =>
      (await who.client.get(`${API}/admin/users/${user.id}`)).json<AdminUser>().phone;
    expect(await seenBy(own)).toBe('+86 (10) 1234-5678');
    expect(await seenBy(foreign)).toBeNull();

    const put = await w.school.client.put(`${API}/admin/users/${user.id}`, {
      name: user.name,
      email: null,
      phone: '62781234 ext. 12',
      departmentId: dept,
      enabled: true,
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json<UpdateUserResponse>().user.phone).toBe('62781234 ext. 12');
    const change = await t.ctx.db.one<{ data: { changed: string[] } }>(sql`
      select data from audit_log where target_id = ${user.id} and action = 'user.update'`);
    expect(change?.data.changed).toEqual(['phone']);

    // People keep their own number in their settings.
    const me = await signIn(t);
    const set = await me.client.patch(`${API}/me`, { phone: '138 0000 0000' });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json<{ phone: string | null }>().phone).toBe('138 0000 0000');
    const session = await me.client.get(`${API}/auth/session`);
    expect(session.json<{ user: { phone: string | null } }>().user.phone).toBe('138 0000 0000');
    expect(errorCode(await me.client.patch(`${API}/me`, { phone: 'call me' }))).toBe(
      'VALIDATION_FAILED',
    );
    // Other preferences leave it alone; null or "" clears it.
    await me.client.patch(`${API}/me`, { locale: 'en' });
    expect(
      (await me.client.get(`${API}/auth/session`)).json<{ user: { phone: string | null } }>().user
        .phone,
    ).toBe('138 0000 0000');
    const cleared = await me.client.patch(`${API}/me`, { phone: '' });
    expect(cleared.json<{ phone: string | null }>().phone).toBeNull();
    const own2 = await t.ctx.db.query<{ data: { changed: string[]; self: boolean } }>(sql`
      select data from audit_log where target_id = ${me.userId} and action = 'user.update'
      order by id`);
    expect(own2.map((r) => r.data)).toMatchObject([
      { changed: ['phone'], self: true },
      { changed: ['phone'], self: true },
    ]);
  });

  it('withdraws upcoming bookings and signs people out when disabling them', async () => {
    const room = await w.room({ rules: { approvalMode: 'manual' } });
    const user = await signIn(t, { name: '将停用' });
    const past = await book(user.client, [
      { roomId: room, day: '2026-12-07', start: 840, end: 930 },
    ]);
    const batch = await book(user.client, [
      { roomId: room, day: '2026-12-08', start: 480, end: 570 },
      { roomId: room, day: '2026-12-09', start: 480, end: 570 },
    ]);
    await decide(w.school.client, 'approve', [
      past.bookingIds[0] as string,
      batch.bookingIds[0] as string,
    ]);
    await t.tdb.setClock('2026-12-07T07:00:00Z'); // The first booking is under way.

    expect(
      errorCode(
        await w.school.client.put(`${API}/admin/users/${w.school.userId}`, {
          name: '校管理员',
          email: null,
          departmentId: null,
          enabled: false,
        }),
      ),
    ).toBe('SELF_LOCKOUT');

    const res = await w.school.client.put(`${API}/admin/users/${user.userId}`, {
      name: '将停用',
      email: null,
      departmentId: null,
      enabled: false,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<UpdateUserResponse>()).toMatchObject({
      user: { enabled: false },
      withdrawn: 2,
    });
    for (const id of batch.bookingIds) {
      expect(await statusOf(t, id)).toEqual({
        status: 'cancelled',
        reason: 'account_disabled',
        note: null,
      });
    }
    expect((await statusOf(t, past.bookingIds[0] as string))?.status).toBe('approved');
    expect((await user.client.get(`${API}/bookings/mine`)).statusCode).toBe(401);
    await expect(user.client.login(user.username, 'test password 2026')).rejects.toThrow(/403/);
    const withdrawn = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from audit_log where action = 'booking.withdrawn'
        and target_id = any(${sql.param(batch.bookingIds)}::text[])`);
    expect(withdrawn?.n).toBe(2);

    const back = await w.school.client.put(`${API}/admin/users/${user.userId}`, {
      name: '将停用',
      email: null,
      departmentId: null,
      enabled: true,
    });
    expect(back.json<UpdateUserResponse>()).toMatchObject({
      user: { enabled: true },
      withdrawn: 0,
    });
    expect(await auditActions(user.userId)).toEqual(['user.disable', 'user.enable']);
    await user.client.login(user.username, 'test password 2026');
    expect((await user.client.get(`${API}/bookings/mine`)).statusCode).toBe(200);
  });
});

describe('roles', () => {
  it('sets administrator roles and keeps one university administrator', async () => {
    const dept = w.catalog.departmentId;
    const other = await otherDepartment();
    const person = await signIn(t, { name: '新任管理员' });

    const res = await w.school.client.put(`${API}/admin/users/${person.userId}/roles`, {
      schoolAdmin: false,
      departmentIds: [dept, other, dept],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(
      res
        .json<AdminUser>()
        .roles.departments.map((d) => d.id)
        .sort(),
    ).toEqual([dept, other].sort());
    // The person's next request already carries the new role.
    expect((await person.client.get(`${API}/admin/users`)).statusCode).toBe(200);
    expect(
      errorCode(
        await person.client.put(`${API}/admin/users/${person.userId}/roles`, {
          schoolAdmin: true,
          departmentIds: [],
        }),
      ),
    ).toBe('FORBIDDEN');

    const promoted = await w.school.client.put(`${API}/admin/users/${person.userId}/roles`, {
      schoolAdmin: true,
      departmentIds: [other],
    });
    expect(promoted.json<AdminUser>().roles).toMatchObject({
      schoolAdmin: true,
      departments: [{ id: other }],
    });
    expect(
      errorCode(
        await person.client.put(`${API}/admin/users/${person.userId}/roles`, {
          schoolAdmin: false,
          departmentIds: [],
        }),
      ),
    ).toBe('SELF_LOCKOUT');
    expect(
      errorCode(
        await w.school.client.put(`${API}/admin/users/${person.userId}/roles`, {
          schoolAdmin: false,
          departmentIds: [uuidv7()],
        }),
      ),
    ).toBe('INVALID_REFERENCE');

    // A university administrator disabled while one of their requests is still under way
    // can no longer act, so cannot take the last enabled one with them.
    const off = await w.school.client.put(`${API}/admin/users/${person.userId}`, {
      name: '新任管理员',
      email: null,
      departmentId: null,
      enabled: false,
    });
    expect(off.statusCode, off.body).toBe(200);
    const error = await setRoles(t.ctx, actorOf(person), w.school.userId, {
      schoolAdmin: false,
      departmentIds: [],
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('FORBIDDEN');
    expect(
      (await w.school.client.get(`${API}/admin/users/${w.school.userId}`)).json<AdminUser>().roles
        .schoolAdmin,
    ).toBe(true);
    await w.school.client.put(`${API}/admin/users/${person.userId}`, {
      name: '新任管理员',
      email: null,
      departmentId: null,
      enabled: true,
    });

    const audit = await t.ctx.db.query<{ data: { after: { schoolAdmin: boolean } } }>(sql`
      select data from audit_log where action = 'user.roles' and target_id = ${person.userId}
      order by id`);
    expect(audit.map((a) => a.data.after.schoolAdmin)).toEqual([false, true]);
  });

  it('lets two administrators demote each other at once without losing both', async () => {
    const a = await signIn(t, { schoolAdmin: true, name: '甲管理员' });
    const b = await signIn(t, { schoolAdmin: true, name: '乙管理员' });
    // Everyone else steps down, so a and b are the only university administrators.
    const others = await t.ctx.db.query<{ id: string }>(sql`
      select user_id as id from admin_roles
      where department_id is null and user_id <> all(${sql.param([a.userId, b.userId])}::uuid[])`);
    await t.ctx.db.query(sql`
      delete from admin_roles where department_id is null
        and user_id = any(${sql.param(others.map((o) => o.id))}::uuid[])`);
    try {
      const body = { schoolAdmin: false, departmentIds: [] };
      const [ra, rb] = await Promise.all([
        a.client.put(`${API}/admin/users/${b.userId}/roles`, body),
        b.client.put(`${API}/admin/users/${a.userId}/roles`, body),
      ]);
      const codes = [ra, rb].map((r) => (r.statusCode === 200 ? 'OK' : errorCode(r))).sort();
      expect(codes).toEqual(['FORBIDDEN', 'OK']);
      const left = await t.ctx.db.query<{ user_id: string }>(sql`
        select user_id from admin_roles where department_id is null`);
      expect(left).toHaveLength(1);
    } finally {
      await t.ctx.db.query(sql`
        insert into admin_roles (id, user_id)
        select gen_random_uuid(), x from unnest(${sql.param(others.map((o) => o.id))}::uuid[]) x
        on conflict do nothing`);
    }
  });
});

describe('room grants', () => {
  it('previews and applies grants for whole sets of rooms and people', async () => {
    const dept = w.catalog.departmentId;
    const deptAdmin = await signIn(t, { adminOf: [dept] });
    const [r1, r2] = [await w.room(), await w.room()];
    const x = await signIn(t, { name: '管理员甲', grants: [r1] });
    const y = await signIn(t, { name: '管理员乙' });
    const body = { action: 'grant', roomIds: [r1, r2, r2], userIds: [x.userId, y.userId] };

    const res = await deptAdmin.client.post(`${API}/admin/grants/plan`, body);
    expect(res.statusCode, res.body).toBe(200);
    const plan = res.json<GrantPlan>();
    expect(plan.rows).toHaveLength(4);
    expect(plan.changes).toBe(3);
    expect(plan.rows.find((r) => r.room.id === r1 && r.user.id === x.userId)).toMatchObject({
      exists: true,
      changes: false,
    });

    const stale = await deptAdmin.client.post(`${API}/admin/grants/apply`, {
      ...body,
      token: 'x'.repeat(64),
    });
    expect(errorCode(stale)).toBe('STALE_PLAN');
    const applied = await deptAdmin.client.post(`${API}/admin/grants/apply`, {
      ...body,
      token: plan.token,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toEqual({ changed: 3 });
    expect(
      errorCode(
        await deptAdmin.client.post(`${API}/admin/grants/apply`, { ...body, token: plan.token }),
      ),
    ).toBe('STALE_PLAN');
    const detail = (await deptAdmin.client.get(`${API}/admin/rooms/${r2}`)).json<AdminRoomDetail>();
    expect(detail.managers.map((m) => m.id).sort()).toEqual([x.userId, y.userId].sort());
    // The new manager can now decide bookings in the room.
    expect((await y.client.get(`${API}/admin/approvals?roomId=${r2}`)).statusCode).toBe(200);
    const added = await t.ctx.db.query<{ room_id: string }>(sql`
      select room_id from audit_log where action = 'grant.add' and target_id = ${y.userId}`);
    expect(added.map((a) => a.room_id).sort()).toEqual([r1, r2].sort());

    const revoke = { action: 'revoke', roomIds: [r1, r2], userIds: [x.userId] };
    const revokePlan = (
      await deptAdmin.client.post(`${API}/admin/grants/plan`, revoke)
    ).json<GrantPlan>();
    expect(revokePlan.changes).toBe(2);
    const removed = await deptAdmin.client.post(`${API}/admin/grants/apply`, {
      ...revoke,
      token: revokePlan.token,
    });
    expect(removed.json()).toEqual({ changed: 2 });
    expect(
      (await w.school.client.get(`${API}/admin/users/${x.userId}`)).json<AdminUser>().roles
        .grantedRooms,
    ).toBe(0);
  });

  it('checks rooms, people and the size of a change', async () => {
    const dept = w.catalog.departmentId;
    const deptAdmin = await signIn(t, { adminOf: [dept] });
    const mine = await w.room();
    const foreign = await seedRoom(t.ctx.db, {
      ...w.catalog,
      departmentId: await otherDepartment(),
    });
    const person = await signIn(t);
    const manager = await signIn(t, { grants: [mine] });
    const plan = (room: string, userIds: string[], who = deptAdmin, action = 'grant') =>
      who.client.post(`${API}/admin/grants/plan`, { action, roomIds: [room], userIds });

    expect(errorCode(await plan(foreign, [person.userId]))).toBe('FORBIDDEN');
    expect(errorCode(await plan(mine, [person.userId], manager))).toBe('FORBIDDEN');
    expect(errorCode(await plan(uuidv7(), [person.userId]))).toBe('INVALID_REFERENCE');
    expect(errorCode(await plan(mine, [uuidv7()]))).toBe('INVALID_REFERENCE');
    expect((await plan(foreign, [person.userId], w.school)).statusCode).toBe(200);

    await t.ctx.db.query(sql`update users set enabled = false where id = ${manager.userId}`);
    expect(errorCode(await plan(mine, [manager.userId]))).toBe('INVALID_REFERENCE');
    // Disabled people can still be removed from rooms.
    const cleanup = (await plan(mine, [manager.userId], deptAdmin, 'revoke')).json<GrantPlan>();
    expect(cleanup.changes).toBe(1);

    const many = await deptAdmin.client.post(`${API}/admin/grants/plan`, {
      action: 'grant',
      roomIds: Array.from({ length: 16 }, () => uuidv7()),
      userIds: Array.from({ length: 20 }, () => uuidv7()),
    });
    expect(errorCode(many)).toBe('VALIDATION_FAILED');
  });
});
