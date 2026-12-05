import type { StatsResponse } from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import { API, errorCode, signIn, type TestApp } from './support/app.ts';
import { seedCatalog } from './support/fixtures.ts';
import { book, createBookingApp, createWorld, decide, NOW, type World } from './support/world.ts';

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

describe('statistics', () => {
  it('reports usage per room and in total', async () => {
    const c = await seedCatalog(t.ctx.db);
    const scope = { campusId: c.campusId, buildingId: c.buildingId, departmentId: c.departmentId };
    const a = await w.room({ ...scope, code: 'S-1', checkin: { mode: 'app' } });
    const b = await w.room({ ...scope, code: 'S-2' });
    const user = await signIn(t);

    // Room a: 2 × 90 approved out of 4 × 90 open on Monday 12-08 … one week of weekdays.
    const approved = await book(user.client, [
      { roomId: a, day: '2026-12-08', start: 480, end: 570 },
      { roomId: a, day: '2026-12-09', start: 480, end: 570 },
    ]);
    await t.tdb.setClock('2026-12-07T03:00:00Z'); // decided two hours after the request
    await decide(w.school.client, 'approve', approved.bookingIds);
    await t.tdb.setClock(NOW);
    const rejected = await book(user.client, [
      { roomId: a, day: '2026-12-10', start: 480, end: 570 },
    ]);
    await decide(w.school.client, 'reject', rejected.bookingIds);
    await book(user.client, [{ roomId: b, day: '2026-12-11', start: 840, end: 1020 }]);
    // The first booking is a no-show.
    await t.tdb.setClock('2026-12-08T00:15:00Z');
    await scanNoShows(t.ctx);
    await t.tdb.setClock('2026-12-08T01:00:00Z');

    const res = await w.school.client.get(
      `${API}/admin/stats?from=2026-12-07&to=2026-12-13&departmentId=${c.departmentId}`,
    );
    expect(res.statusCode, res.body).toBe(200);
    const stats = res.json<StatsResponse>();
    expect(stats.total).toBe(2);
    expect(stats.items.map((s) => s.room.code)).toEqual(['S-1', 'S-2']);
    const open = 5 * 4 * 90;
    expect(stats.items[0]).toMatchObject({
      bookings: { total: 3, pending: 0, approved: 2, rejected: 1 },
      openMinutes: open,
      approvedMinutes: 180,
      utilization: 0.1,
      attendance: { checkedIn: 0, noShow: 1, excused: 0 },
      // Two approvals after 2 h, one rejection at once.
      decisionHours: 1.3,
      waitingHours: null,
    });
    expect(stats.items[1]).toMatchObject({
      bookings: { total: 1, pending: 1 },
      approvedMinutes: 0,
      utilization: 0,
      waitingHours: 24,
    });
    expect(stats.totals).toMatchObject({
      bookings: { total: 4, approved: 2, rejected: 1, pending: 1 },
      openMinutes: 2 * open,
      approvedMinutes: 180,
      utilization: 0.05,
    });

    const page = await w.school.client.get(
      `${API}/admin/stats?from=2026-12-07&to=2026-12-13&departmentId=${c.departmentId}&pageSize=1&page=2`,
    );
    const second = page.json<StatsResponse>();
    expect(second.items.map((s) => s.room.code)).toEqual(['S-2']);
    expect(second.totals.bookings.total).toBe(4);

    // Managers see their rooms only.
    const manager = await signIn(t, { grants: [b] });
    const mine = await manager.client.get(`${API}/admin/stats?from=2026-12-07&to=2026-12-13`);
    expect(mine.json<StatsResponse>().items.map((s) => s.room.id)).toEqual([b]);
    const tooLong = await w.school.client.get(`${API}/admin/stats?from=2026-01-01&to=2027-01-02`);
    expect(errorCode(tooLong)).toBe('VALIDATION_FAILED');
  });

  it('exports statistics and bookings as CSV in the reader’s language', async () => {
    const c = await seedCatalog(t.ctx.db);
    const room = await w.room({
      campusId: c.campusId,
      buildingId: c.buildingId,
      departmentId: c.departmentId,
      code: 'CSV-1',
      name: '导出测试',
      nameEn: 'Export Room',
    });
    const user = await signIn(t, { name: '=HYPERLINK("x")' });
    const batch = await book(
      user.client,
      [{ roomId: room, day: '2026-12-08', start: 480, end: 570 }],
      {
        purpose: '+cmd 组会',
      },
    );
    await decide(w.school.client, 'approve', batch.bookingIds);

    const csv = await w.school.client.get(
      `${API}/admin/stats.csv?from=2026-12-07&to=2026-12-13&departmentId=${c.departmentId}`,
    );
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.headers['content-disposition']).toBe(
      'attachment; filename="room-stats-2026-12-07-2026-12-13.csv"',
    );
    const lines = csv.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]?.startsWith('房间编号,房间名称,院系')).toBe(true);
    expect(lines[1]?.startsWith('CSV-1,导出测试,工程学院,启用,1,0,1,')).toBe(true);
    // The signed-in user's language decides.
    const reader = await signIn(t, { schoolAdmin: true });
    await reader.client.patch(`${API}/me`, { locale: 'en' });
    const english = await reader.client.get(
      `${API}/admin/stats.csv?from=2026-12-07&to=2026-12-13&departmentId=${c.departmentId}`,
    );
    expect(english.body).toContain('Room code,Room name');
    expect(english.body).toContain('CSV-1,Export Room');

    const bookings = await w.school.client.get(`${API}/admin/bookings.csv?roomId=${room}`);
    expect(bookings.statusCode, bookings.body).toBe(200);
    const rows = bookings.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain('2026-12-08,08:00,09:30,已批准');
    // Formula-like cells are neutralised.
    expect(rows[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(rows[1]).toContain("'+cmd 组会");
    expect(rows[1]).toContain('2026-12-07 09:00');
  });
});
