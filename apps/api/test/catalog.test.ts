import type { CatalogResponse, CatalogUsage } from '@rooms/shared/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { seedRoom } from './support/fixtures.ts';
import {
  API,
  createTestApp,
  errorCode,
  signIn,
  type SignedIn,
  type TestApp,
} from './support/app.ts';

let t: TestApp;
let admin: SignedIn;

beforeAll(async () => {
  t = await createTestApp();
  admin = await signIn(t, { schoolAdmin: true });
});
afterAll(async () => {
  await t.close();
});

async function create(kind: string, body: Record<string, unknown>): Promise<string> {
  const res = await admin.client.post(`${API}/admin/catalog/${kind}`, body);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ id: string }>().id;
}

describe('catalog', () => {
  it('lets school administrators maintain campuses, buildings, departments and tags', async () => {
    const campusId = await create('campuses', { code: 'north', name: '北校区', nameEn: 'North' });
    await create('campuses', { code: 'south', name: '南校区', sort: -1 });
    const buildingId = await create('buildings', { code: 'zx', name: '知新楼', campusId });
    await create('departments', { code: '计算机系', name: '计算机系', nameEn: 'CS' });
    await create('tags', { code: 'projector', name: '投影仪' });

    const user = await signIn(t);
    const res = await user.client.get(`${API}/catalog`);
    expect(res.statusCode).toBe(200);
    const catalog = res.json<CatalogResponse>();
    // Sorted by `sort`, then code.
    expect(catalog.campuses.map((c) => c.code)).toEqual(['south', 'north']);
    expect(catalog.campuses[1]).toEqual({
      id: campusId,
      code: 'north',
      name: '北校区',
      nameEn: 'North',
      sort: 0,
    });
    expect(catalog.buildings).toEqual([
      { id: buildingId, code: 'zx', name: '知新楼', nameEn: null, sort: 0, campusId },
    ]);
    expect(catalog.departments[0]?.nameEn).toBe('CS');
    expect(catalog.tags[0]?.code).toBe('projector');

    const entries = await t.ctx.db.query<{ action: string }>(
      sql`select action from audit_log where action like 'catalog.%'`,
    );
    expect(entries).toHaveLength(5);
  });

  it('requires a campus for buildings and rejects duplicate codes', async () => {
    const missing = await admin.client.post(`${API}/admin/catalog/buildings`, {
      code: 'nocampus',
      name: '无校区',
    });
    expect(errorCode(missing)).toBe('VALIDATION_FAILED');
    const unknown = await admin.client.post(`${API}/admin/catalog/buildings`, {
      code: 'ghost',
      name: '幽灵楼',
      campusId: '01900000-0000-7000-8000-000000000000',
    });
    expect(errorCode(unknown)).toBe('INVALID_REFERENCE');
    await create('tags', { code: 'whiteboard', name: '白板' });
    const dup = await admin.client.post(`${API}/admin/catalog/tags`, {
      code: 'whiteboard',
      name: '另一个白板',
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ error: { code: 'DUPLICATE', params: { field: 'code' } } });
    const badCode = await admin.client.post(`${API}/admin/catalog/tags`, {
      code: 'has space',
      name: 'x',
    });
    expect(errorCode(badCode)).toBe('VALIDATION_FAILED');
  });

  it('updates entries and refuses to delete ones still in use', async () => {
    const campusId = await create('campuses', { code: 'east', name: '东校区' });
    const otherCampus = await create('campuses', { code: 'west', name: '西校区' });
    const buildingId = await create('buildings', { code: 'east-1', name: '东一楼', campusId });
    const departmentId = await create('departments', { code: 'math', name: '数学系' });

    const renamed = await admin.client.put(`${API}/admin/catalog/departments/${departmentId}`, {
      code: 'math',
      name: '数学科学系',
      nameEn: 'Mathematics',
    });
    expect(renamed.statusCode).toBe(200);

    await seedRoom(t.ctx.db, { campusId, buildingId, departmentId });
    // A building in use keeps its campus (rooms reference both).
    const moved = await admin.client.put(`${API}/admin/catalog/buildings/${buildingId}`, {
      code: 'east-1',
      name: '东一楼',
      campusId: otherCampus,
    });
    expect(errorCode(moved)).toBe('IN_USE');
    for (const [kind, id] of [
      ['campuses', campusId],
      ['buildings', buildingId],
      ['departments', departmentId],
    ] as const) {
      expect(errorCode(await admin.client.del(`${API}/admin/catalog/${kind}/${id}`))).toBe(
        'IN_USE',
      );
    }

    // Departments with members or administrators are kept too.
    const deptWithMember = await create('departments', { code: 'physics', name: '物理系' });
    await signIn(t, { departmentId: deptWithMember });
    expect(
      errorCode(await admin.client.del(`${API}/admin/catalog/departments/${deptWithMember}`)),
    ).toBe('IN_USE');

    const unused = await create('tags', { code: 'unused', name: '未使用' });
    expect((await admin.client.del(`${API}/admin/catalog/tags/${unused}`)).statusCode).toBe(200);
    expect(errorCode(await admin.client.del(`${API}/admin/catalog/tags/${unused}`))).toBe(
      'NOT_FOUND',
    );
  });

  it('reports where each entry is used', async () => {
    const campusId = await create('campuses', { code: 'usage-c', name: '用量校区' });
    const buildingId = await create('buildings', { code: 'usage-b', name: '用量楼', campusId });
    await create('buildings', { code: 'usage-b2', name: '空楼', campusId });
    const departmentId = await create('departments', { code: 'usage-d', name: '用量系' });
    const tagId = await create('tags', { code: 'usage-t', name: '用量标签' });
    const unusedTag = await create('tags', { code: 'usage-none', name: '闲置标签' });
    const roomId = await seedRoom(t.ctx.db, { campusId, buildingId, departmentId });
    await seedRoom(t.ctx.db, { campusId, buildingId, departmentId });
    await t.ctx.db.query(sql`insert into room_tags (room_id, tag_id) values (${roomId}, ${tagId})`);
    await signIn(t, { departmentId });
    const deptAdmin = await signIn(t, { adminOf: [departmentId], departmentId });

    const res = await admin.client.get(`${API}/admin/catalog/usage`);
    expect(res.statusCode, res.body).toBe(200);
    const usage = res.json<CatalogUsage>();
    expect(usage.campuses[campusId]).toEqual({ buildings: 2, rooms: 2 });
    expect(usage.buildings[buildingId]).toEqual({ rooms: 2 });
    expect(usage.departments[departmentId]).toEqual({
      rooms: 2,
      users: 2,
      templates: 0,
      admins: 1,
    });
    expect(usage.tags[tagId]).toEqual({ rooms: 1 });
    expect(usage.tags[unusedTag]).toEqual({ rooms: 0 });

    expect(errorCode(await deptAdmin.client.get(`${API}/admin/catalog/usage`))).toBe('FORBIDDEN');
  });

  it('maintains terms', async () => {
    const res = await admin.client.post(`${API}/admin/terms`, {
      name: '2026–2027 学年秋季学期',
      nameEn: 'Autumn 2026',
      firstDay: '2026-09-07',
      lastDay: '2027-01-17',
    });
    expect(res.statusCode).toBe(200);
    const { id } = res.json<{ id: string }>();
    const backwards = await admin.client.put(`${API}/admin/terms/${id}`, {
      name: 'x',
      firstDay: '2027-01-17',
      lastDay: '2026-09-07',
    });
    expect(errorCode(backwards)).toBe('VALIDATION_FAILED');
    const catalog = (await admin.client.get(`${API}/catalog`)).json<CatalogResponse>();
    expect(catalog.terms).toContainEqual({
      id,
      name: '2026–2027 学年秋季学期',
      nameEn: 'Autumn 2026',
      firstDay: '2026-09-07',
      lastDay: '2027-01-17',
    });
    expect((await admin.client.del(`${API}/admin/terms/${id}`)).statusCode).toBe(200);
  });

  it('is read-only for everyone else', async () => {
    const deptAdmin = await signIn(t, { adminOf: [] });
    const res = await deptAdmin.client.post(`${API}/admin/catalog/tags`, {
      code: 'sneaky',
      name: 'x',
    });
    expect(errorCode(res)).toBe('FORBIDDEN');
    expect(errorCode(await t.client().get(`${API}/catalog`))).toBe('UNAUTHENTICATED');
  });
});
