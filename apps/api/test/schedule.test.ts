import type {
  AdminRoomDetail,
  CalendarResponse,
  SchedulePlan,
  TemplateFamily,
} from '@rooms/shared/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API, errorCode, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { seedCatalog } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  notificationsOf,
  preview,
  SLOTS,
  statusOf,
  TODAY,
  WEEKDAYS,
  type World,
} from './support/world.ts';

let t: TestApp;
let w: World;
let user: SignedIn;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
  user = await signIn(t, { name: '王五' });
});
afterAll(async () => {
  await t.close();
});

const MORNING = [{ start: 480, end: 600, label: '上午' }];
const oneDay = (slots: unknown[]) => [slots, [], [], [], [], [], []];

async function templates(client = w.school.client, query = '') {
  const res = await client.get(`${API}/admin/templates${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<TemplateFamily[]>();
}

async function plan(body: Record<string, unknown>, client = w.school.client) {
  const res = await client.post(`${API}/admin/schedule/plan`, body);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<SchedulePlan>();
}

async function apply(body: Record<string, unknown>, token: string, client = w.school.client) {
  return client.post(`${API}/admin/schedule/apply`, { ...body, token });
}

async function calendar(roomId: string, from: string, days = 7) {
  const res = await user.client.get(`${API}/rooms/${roomId}/calendar?from=${from}&days=${days}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<CalendarResponse>().days;
}

describe('time templates', () => {
  it('scopes templates to departments and keeps versions', async () => {
    const other = await seedCatalog(t.ctx.db);
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const otherAdmin = await signIn(t, { adminOf: [other.departmentId] });

    const own = await deptAdmin.client.post(`${API}/admin/templates`, {
      name: '本院作息',
      nameEn: 'Our hours',
      departmentId: w.catalog.departmentId,
      weekly: oneDay(MORNING),
    });
    expect(own.statusCode, own.body).toBe(200);
    const familyId = own.json<{ id: string }>().id;
    const publicByDept = await deptAdmin.client.post(`${API}/admin/templates`, {
      name: '公共',
      weekly: WEEKDAYS,
    });
    expect(errorCode(publicByDept)).toBe('FORBIDDEN');
    const foreignByDept = await deptAdmin.client.post(`${API}/admin/templates`, {
      name: '外院',
      departmentId: other.departmentId,
      weekly: WEEKDAYS,
    });
    expect(errorCode(foreignByDept)).toBe('FORBIDDEN');
    const foreign = await otherAdmin.client.post(`${API}/admin/templates`, {
      name: '外院作息',
      departmentId: other.departmentId,
      weekly: WEEKDAYS,
    });
    expect(foreign.statusCode, foreign.body).toBe(200);

    const seen = await templates(deptAdmin.client);
    expect(seen.map((f) => [f.familyId, f.canEdit])).toEqual([
      [w.templateId, false],
      [familyId, true],
    ]);
    expect(seen[1]).toMatchObject({
      department: { id: w.catalog.departmentId },
      latest: {
        version: 1,
        name: '本院作息',
        nameEn: 'Our hours',
        departmentId: w.catalog.departmentId,
      },
      rooms: 0,
      archived: false,
    });
    expect(seen[1]?.latest.weekly[0]).toEqual(MORNING);
    expect((await templates()).map((f) => f.familyId)).toEqual(
      expect.arrayContaining([w.templateId, familyId, foreign.json<{ id: string }>().id]),
    );
    expect(
      (await templates(w.school.client, `?departmentId=${other.departmentId}`)).map(
        (f) => f.familyId,
      ),
    ).toEqual([foreign.json<{ id: string }>().id]);
    expect(errorCode(await user.client.get(`${API}/admin/templates`))).toBe('FORBIDDEN');

    // New versions; rooms keep the version they were given.
    await w.room({ templateId: familyId });
    const v2 = await deptAdmin.client.post(`${API}/admin/templates/${familyId}/versions`, {
      name: '本院作息（冬季）',
      weekly: oneDay([{ start: 510, end: 600 }]),
    });
    expect(v2.statusCode, v2.body).toBe(200);
    const family = (await templates(deptAdmin.client)).find((f) => f.familyId === familyId);
    expect(family?.latest).toMatchObject({ id: v2.json<{ id: string }>().id, version: 2 });
    expect(family?.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(family?.rooms).toBe(1);
    expect(
      errorCode(
        await otherAdmin.client.post(`${API}/admin/templates/${familyId}/versions`, {
          name: 'x',
          weekly: WEEKDAYS,
        }),
      ),
    ).toBe('FORBIDDEN');
    expect(
      errorCode(
        await w.school.client.post(
          `${API}/admin/templates/00000000-0000-7000-8000-00000000dead/versions`,
          { name: 'x', weekly: WEEKDAYS },
        ),
      ),
    ).toBe('NOT_FOUND');

    // Archived families leave the pickers and cannot be given to rooms.
    const archive = await deptAdmin.client.post(`${API}/admin/templates/${familyId}/archive`, {
      archived: true,
    });
    expect(archive.statusCode, archive.body).toBe(200);
    expect((await templates(deptAdmin.client)).map((f) => f.familyId)).toEqual([w.templateId]);
    expect((await templates(deptAdmin.client, '?archived=true')).map((f) => f.familyId)).toEqual([
      familyId,
    ]);
    const blocked = await w.school.client.post(`${API}/admin/rooms`, {
      code: 'ARCH-1',
      name: '归档测试',
      campusId: w.catalog.campusId,
      buildingId: w.catalog.buildingId,
      departmentId: w.catalog.departmentId,
      capacity: 10,
      templateId: v2.json<{ id: string }>().id,
    });
    expect(errorCode(blocked)).toBe('TEMPLATE_NOT_APPLICABLE');
    // A version added to an archived family stays archived.
    await deptAdmin.client.post(`${API}/admin/templates/${familyId}/versions`, {
      name: '第三版',
      weekly: WEEKDAYS,
    });
    expect((await templates(deptAdmin.client, '?archived=true'))[0]?.latest.version).toBe(3);
    await deptAdmin.client.post(`${API}/admin/templates/${familyId}/archive`, { archived: false });
    expect((await templates(deptAdmin.client)).map((f) => f.familyId)).toContain(familyId);
  });

  it('validates weekly slots', async () => {
    const empty = await w.school.client.post(`${API}/admin/templates`, {
      name: '空',
      weekly: [[], [], [], [], [], [], []],
    });
    expect(errorCode(empty)).toBe('TEMPLATE_EMPTY');
    const overlapping = await w.school.client.post(`${API}/admin/templates`, {
      name: '重叠',
      weekly: oneDay([
        { start: 480, end: 600 },
        { start: 540, end: 660 },
      ]),
    });
    expect(errorCode(overlapping)).toBe('VALIDATION_FAILED');
    expect(
      overlapping.json<{ error: { issues: { path: string }[] } }>().error.issues[0]?.path,
    ).toMatch(/^weekly/);
    const short = await w.school.client.post(`${API}/admin/templates`, {
      name: '六天',
      weekly: [[], [], [], [], [], []],
    });
    expect(errorCode(short)).toBe('VALIDATION_FAILED');
  });
});

describe('schedule changes', () => {
  it('closes days after a preview, rejecting requests and revoking bookings', async () => {
    const [a, b] = [await w.room(), await w.room()];
    const [u1, u2, u3, u4] = [await signIn(t), await signIn(t), await signIn(t), await signIn(t)];
    const r1 = await book(u1.client, [{ roomId: a, day: '2026-12-08', start: 480, end: 570 }]);
    const r2 = await book(u2.client, [{ roomId: a, day: '2026-12-08', start: 840, end: 930 }]);
    const r3 = await book(u3.client, [{ roomId: b, day: '2026-12-09', start: 480, end: 570 }]);
    const later = await book(u1.client, [{ roomId: a, day: '2026-12-10', start: 480, end: 570 }]);
    await decide(w.school.client, 'approve', [...r2.bookingIds, ...r3.bookingIds]);

    const body = {
      roomIds: [a, b],
      op: { kind: 'exception', days: ['2026-12-09', '2026-12-08'], slots: [] },
      approvedPolicy: 'revoke',
      note: '设备检修',
    };
    const p = await plan(body);
    expect(p).toMatchObject({ roomDays: 4, pendingCount: 1, approvedCount: 2 });
    expect(p.pending.map((x) => x.id)).toEqual(r1.bookingIds);
    expect(p.approved.map((x) => [x.id, x.day, x.start, x.applicant.id])).toEqual([
      [r2.bookingIds[0], '2026-12-08', 840, u2.userId],
      [r3.bookingIds[0], '2026-12-09', 480, u3.userId],
    ]);

    // Room managers cannot change schedules; a wrong token is refused.
    const manager = await signIn(t, { grants: [a, b] });
    const denied = await manager.client.post(`${API}/admin/schedule/plan`, body);
    expect(errorCode(denied)).toBe('FORBIDDEN');
    const wrong = await apply(body, 'x'.repeat(32));
    expect(wrong.statusCode).toBe(409);
    expect(errorCode(wrong)).toBe('STALE_PLAN');

    // A request arriving after the preview does not invalidate it, and is rejected too.
    const late = await book(u4.client, [{ roomId: a, day: '2026-12-09', start: 570, end: 660 }]);
    const res = await apply(body, p.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ rejected: 2, revoked: 2, kept: 0 });
    for (const id of [r1.bookingIds[0], late.bookingIds[0]]) {
      expect(await statusOf(t, id as string)).toEqual({
        status: 'rejected',
        reason: 'schedule_changed',
        note: '设备检修',
      });
    }
    for (const id of [r2.bookingIds[0], r3.bookingIds[0]]) {
      expect(await statusOf(t, id as string)).toMatchObject({
        status: 'revoked',
        reason: 'schedule_changed',
      });
    }
    expect((await statusOf(t, later.bookingIds[0] as string))?.status).toBe('pending');
    const notes = await notificationsOf(t, u2.userId);
    expect(notes.map((n) => [n.type, n.payload.reason, n.payload.note])).toEqual([
      ['booking_approved', null, null],
      ['booking_revoked', 'schedule_changed', '设备检修'],
    ]);

    const days = await calendar(a, '2026-12-08', 3);
    expect(days.map((d) => [d.day, d.exception, d.slots.length, d.note])).toEqual([
      ['2026-12-08', true, 0, '设备检修'],
      ['2026-12-09', true, 0, '设备检修'],
      ['2026-12-10', false, 4, null],
    ]);
    const room = await w.school.client.get(`${API}/admin/rooms/${a}`);
    expect(room.json<AdminRoomDetail>().scheduleVersion).toBe(1);
    // The same token cannot be applied twice.
    expect(errorCode(await apply(body, p.token))).toBe('STALE_PLAN');
    const closed = await preview(user.client, [
      { roomId: a, day: '2026-12-08', start: 480, end: 570 },
    ]);
    expect(closed.rows[0]?.reasons.map((r) => r.code)).toEqual(['DAY_CLOSED']);
  });

  it('keeps approved bookings on request, and restores regular hours', async () => {
    const id = await w.room();
    const batch = await book(user.client, [
      { roomId: id, day: '2026-12-08', start: 480, end: 570 },
      { roomId: id, day: '2026-12-08', start: 570, end: 660 },
    ]);
    // Touching rows merge into one booking 08:00–11:00.
    expect(batch.bookingIds).toHaveLength(1);
    const other = await signIn(t);
    const waiting = await book(other.client, [
      { roomId: id, day: '2026-12-08', start: 930, end: 1020 },
    ]);
    await decide(w.school.client, 'approve', batch.bookingIds);

    const body = {
      roomIds: [id],
      op: {
        kind: 'exception',
        days: ['2026-12-08'],
        slots: [{ start: 840, end: 930, label: '仅下午' }],
      },
      approvedPolicy: 'keep',
      note: null,
    };
    const first = await plan(body);
    expect(first).toMatchObject({ roomDays: 1, pendingCount: 1, approvedCount: 1 });
    // Approving an affected request in between changes the plan.
    await decide(w.school.client, 'approve', waiting.bookingIds);
    expect(errorCode(await apply(body, first.token))).toBe('STALE_PLAN');
    const second = await plan(body);
    expect(second).toMatchObject({ pendingCount: 0, approvedCount: 2 });
    const kept = await apply(body, second.token);
    expect(kept.statusCode, kept.body).toBe(200);
    expect(kept.json()).toEqual({ rejected: 0, revoked: 0, kept: 2 });
    expect((await statusOf(t, batch.bookingIds[0] as string))?.status).toBe('approved');
    expect((await calendar(id, '2026-12-08', 1))[0]?.slots).toEqual([
      { start: 840, end: 930, label: '仅下午' },
    ]);

    const restore = {
      roomIds: [id],
      op: { kind: 'restore', days: ['2026-12-08'] },
      approvedPolicy: 'keep',
    };
    const r = await plan(restore);
    expect(r).toMatchObject({ pendingCount: 0, approvedCount: 0 });
    expect((await apply(restore, r.token)).json()).toEqual({ rejected: 0, revoked: 0, kept: 0 });
    const day = (await calendar(id, '2026-12-08', 1))[0];
    expect(day?.exception).toBe(false);
    expect(day?.slots.map((s) => [s.start, s.end])).toEqual(SLOTS.map((s) => [s.start, s.end]));

    const past = await w.school.client.post(`${API}/admin/schedule/plan`, {
      ...body,
      op: { kind: 'exception', days: ['2026-12-06'], slots: [] },
    });
    expect(errorCode(past)).toBe('DAY_IN_PAST');
    const overlapping = await w.school.client.post(`${API}/admin/schedule/plan`, {
      ...body,
      op: {
        kind: 'exception',
        days: ['2026-12-09'],
        slots: [
          { start: 480, end: 600 },
          { start: 540, end: 660 },
        ],
      },
    });
    expect(errorCode(overlapping)).toBe('VALIDATION_FAILED');
  });

  it('switches templates from a day on', async () => {
    const afternoons = [
      { start: 840, end: 930, label: '下午一' },
      { start: 930, end: 1020, label: '下午二' },
    ];
    const created = await w.school.client.post(`${API}/admin/templates`, {
      name: '仅下午',
      weekly: Array.from({ length: 7 }, () => afternoons),
    });
    const templateId = created.json<{ id: string }>().id;
    const id = await w.room();
    const before = await book(user.client, [
      { roomId: id, day: '2026-12-09', start: 480, end: 570 },
    ]);
    const morning = await book(user.client, [
      { roomId: id, day: '2026-12-15', start: 480, end: 570 },
    ]);
    const fits = await book(user.client, [{ roomId: id, day: '2026-12-16', start: 840, end: 930 }]);
    await decide(w.school.client, 'approve', [...morning.bookingIds, ...fits.bookingIds]);

    const body = {
      roomIds: [id],
      op: { kind: 'template', templateId, effectiveFrom: '2026-12-14' },
      approvedPolicy: 'keep',
    };
    const p = await plan(body);
    expect(p).toMatchObject({ roomDays: 1, pendingCount: 0, approvedCount: 1 });
    expect(p.approved.map((x) => x.id)).toEqual(morning.bookingIds);
    const res = await apply(body, p.token);
    expect(res.json()).toEqual({ rejected: 0, revoked: 0, kept: 1 });
    expect((await statusOf(t, before.bookingIds[0] as string))?.status).toBe('pending');

    const room = (await w.school.client.get(`${API}/admin/rooms/${id}`)).json<AdminRoomDetail>();
    expect(room.assignments.map((a) => [a.effectiveFrom, a.template.id])).toEqual([
      [TODAY, w.templateId],
      ['2026-12-14', templateId],
    ]);
    const days = await calendar(id, '2026-12-12', 3);
    expect(days.map((d) => [d.day, d.slots.map((s) => s.start)])).toEqual([
      ['2026-12-12', []],
      ['2026-12-13', []],
      ['2026-12-14', [840, 930]],
    ]);

    const other = await seedCatalog(t.ctx.db);
    const otherAdmin = await signIn(t, { adminOf: [other.departmentId] });
    const foreign = await otherAdmin.client.post(`${API}/admin/templates`, {
      name: '外院',
      departmentId: other.departmentId,
      weekly: WEEKDAYS,
    });
    const misfit = await w.school.client.post(`${API}/admin/schedule/plan`, {
      ...body,
      op: { kind: 'template', templateId: foreign.json<{ id: string }>().id, effectiveFrom: TODAY },
    });
    expect(errorCode(misfit)).toBe('TEMPLATE_NOT_APPLICABLE');
    const past = await w.school.client.post(`${API}/admin/schedule/plan`, {
      ...body,
      op: { kind: 'template', templateId, effectiveFrom: '2026-12-06' },
    });
    expect(errorCode(past)).toBe('DAY_IN_PAST');
  });
});
