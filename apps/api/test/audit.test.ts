import { AuditQuery, type AuditPage } from '@rooms/shared/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import { listAudit } from '../src/modules/audit/service.ts';
import { API, errorCode, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { createBookingApp, createWorld, TODAY, type World } from './support/world.ts';

let t: TestApp;
let w: World;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
});
afterAll(async () => {
  await t.close();
});

async function page(who: SignedIn, query = ''): Promise<AuditPage> {
  const res = await who.client.get(`${API}/admin/audit?${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<AuditPage>();
}

describe('activity log', () => {
  it('shows each administrator the entries of what they look after', async () => {
    const other = uuidv7();
    await t.ctx.db.query(sql`
      insert into departments (id, code, name) values (${other}, 'law', '法学院')`);
    const [r1, r2] = [await w.room(), await w.room()];
    const r3 = await w.room({ departmentId: other });
    const created = await w.school.client.post(`${API}/admin/users`, {
      username: 'audited',
      name: '被记录者',
    });
    expect(created.statusCode, created.body).toBe(201);
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const manager = await signIn(t, { grants: [r1] });

    // University administrators: everything, with addresses; filters and cursor pages.
    const first = await page(w.school, 'action=room.create&limit=2');
    expect(first.items.map((e) => e.room?.id)).toEqual([r3, r2]);
    expect(first.items[0]).toMatchObject({
      action: 'room.create',
      actor: { id: w.school.userId, name: '校管理员' },
      ip: w.school.client.ip,
      department: { id: other, name: '法学院' },
      targetType: 'room',
      targetId: r3,
    });
    expect(first.nextCursor).not.toBeNull();
    const second = await page(
      w.school,
      `action=room.create&limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
    );
    expect(second.items.map((e) => e.room?.id)).toEqual([r1]);
    expect(second.nextCursor).toBeNull();
    expect((await page(w.school, 'action=user.')).items.map((e) => e.action)).toEqual([
      'user.create',
    ]);
    expect((await page(w.school, `roomId=${r2}`)).items.map((e) => e.action)).toEqual([
      'room.create',
    ]);
    expect(
      (await page(w.school, `actorId=${deptAdmin.userId}`)).items.map((e) => e.action),
    ).toEqual(['auth.login']);
    expect((await page(w.school, `from=${TODAY}&to=${TODAY}&action=room.`)).items).toHaveLength(3);
    expect((await page(w.school, `from=2026-12-08&action=room.`)).items).toHaveLength(0);
    expect(errorCode(await w.school.client.get(`${API}/admin/audit?cursor=nonsense`))).toBe(
      'BAD_REQUEST',
    );

    // Department administrators: their department's rooms, no people, no addresses.
    const dept = await page(deptAdmin, 'action=room.');
    expect(dept.items.map((e) => e.room?.id)).toEqual([r2, r1]);
    expect(dept.items.every((e) => e.ip === null)).toBe(true);
    expect((await page(deptAdmin, 'action=user.')).items).toEqual([]);
    expect((await page(deptAdmin, `roomId=${r3}`)).items).toEqual([]);

    // Room managers: the rooms they manage.
    expect((await page(manager)).items.map((e) => e.room?.id)).toEqual([r1]);

    const user = await signIn(t);
    expect(errorCode(await user.client.get(`${API}/admin/audit`))).toBe('FORBIDDEN');
  });

  it('denies a room manager disabled after session authentication', async () => {
    const manager = await signIn(t, { grants: [await w.room()] });
    await t.ctx.db.query(sql`update users set enabled = false where id = ${manager.userId}`);
    await expect(
      listAudit(t.ctx.db, t.ctx, manager.userId, AuditQuery.parse({})),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
