import type {
  GroupStats,
  RoomStatsPage,
  StatsOverview,
  StatsResponse,
} from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dialect, sql, Tx } from '../src/db/client.ts';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import { trendBuckets } from '../src/modules/stats/service.ts';
import { API, errorCode, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { seedCatalog, seedRoom } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  NOW,
  type Row,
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
    expect(lines[0]?.startsWith('资源编号,资源名称,院系')).toBe(true);
    expect(lines[1]?.startsWith('CSV-1,导出测试,工程学院,启用,1,0,1,')).toBe(true);
    // The signed-in user's language decides.
    const reader = await signIn(t, { schoolAdmin: true });
    await reader.client.patch(`${API}/me`, { locale: 'en' });
    const english = await reader.client.get(
      `${API}/admin/stats.csv?from=2026-12-07&to=2026-12-13&departmentId=${c.departmentId}`,
    );
    expect(english.body).toContain('Resource code,Resource name');
    expect(english.body).toContain('CSV-1,Export Room');

    const bookings = await w.school.client.get(`${API}/admin/bookings.csv?roomId=${room}`);
    expect(bookings.statusCode, bookings.body).toBe(200);
    const rows = bookings.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/^预约编号,资源编号,资源名称,日期,/);
    const englishBookings = await reader.client.get(`${API}/admin/bookings.csv?roomId=${room}`);
    expect(englishBookings.body).toContain('Booking ID,Resource code,Resource name,Date,');
    expect(rows[1]).toContain('2026-12-08,08:00,09:30,已批准');
    // Formula-like cells are neutralised.
    expect(rows[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(rows[1]).toContain("'+cmd 组会");
    expect(rows[1]).toContain('2026-12-07 09:00');
  });
});

describe('statistics overview', () => {
  const WEEK = 'from=2026-12-07&to=2026-12-13';

  async function overview(who: SignedIn, query: string): Promise<StatsOverview> {
    const res = await who.client.get(`${API}/admin/stats/overview?${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<StatsOverview>();
  }

  /** Rooms with the weekday template (four periods, Monday to Friday) in a new catalog. */
  async function rooms(codes: string[]) {
    const c = await seedCatalog(t.ctx.db);
    const scope = { campusId: c.campusId, buildingId: c.buildingId, departmentId: c.departmentId };
    const ids: string[] = [];
    for (const code of codes) ids.push(await w.room({ ...scope, code }));
    return { ...c, ids };
  }

  async function approved(who: SignedIn, rows: Row[]) {
    await decide(w.school.client, 'approve', (await book(who.client, rows)).bookingIds);
  }

  it('charts up to five weeks day by day and longer periods by campus week', () => {
    expect(trendBuckets('2026-12-07', '2027-01-10')).toMatchObject({ interval: 'day' });
    expect(trendBuckets('2026-12-07', '2027-01-10').buckets).toHaveLength(35);
    expect(trendBuckets('2026-12-09', '2027-01-13')).toEqual({
      interval: 'week',
      buckets: [
        { from: '2026-12-09', to: '2026-12-13' },
        { from: '2026-12-14', to: '2026-12-20' },
        { from: '2026-12-21', to: '2026-12-27' },
        { from: '2026-12-28', to: '2027-01-03' },
        { from: '2027-01-04', to: '2027-01-10' },
        { from: '2027-01-11', to: '2027-01-13' },
      ],
    });
  });

  it('charts the period by day, by weekday and hour, and by group', async () => {
    const one = await rooms(['OV-1', 'OV-2']);
    const two = await rooms(['OV-3']);
    const [a = '', b = ''] = one.ids;
    const [c = ''] = two.ids;
    const closed = await seedRoom(t.ctx.db, two); // no opening hours at all
    const manager = await signIn(t, { grants: [a, b, c, closed] });
    const member = await signIn(t, { departmentId: one.departmentId });
    const guest = await signIn(t); // in no department

    await approved(member, [{ roomId: a, day: '2026-12-08', start: 480, end: 570 }]);
    await approved(member, [{ roomId: c, day: '2026-12-10', start: 840, end: 930 }]);
    await approved(guest, [{ roomId: a, day: '2026-12-09', start: 480, end: 660 }]);
    const rejected = await book(member.client, [
      { roomId: b, day: '2026-12-10', start: 480, end: 570 },
    ]);
    await decide(w.school.client, 'reject', rejected.bookingIds);
    await book(guest.client, [{ roomId: b, day: '2026-12-11', start: 930, end: 1020 }]);

    // Three rooms open 4 × 90 minutes each weekday.
    const week = await overview(manager, WEEK);
    expect(week).toMatchObject({
      from: '2026-12-07',
      to: '2026-12-13',
      rooms: 4,
      interval: 'day',
      totals: {
        bookings: { total: 5, approved: 3, pending: 1, rejected: 1 },
        openMinutes: 5 * 3 * 360,
        approvedMinutes: 360,
        utilization: 0.0667,
      },
    });
    expect(
      week.trend.map((p) => [
        p.from,
        p.to,
        p.openMinutes,
        p.approvedMinutes,
        p.requests,
        p.approved,
      ]),
    ).toEqual([
      ['2026-12-07', '2026-12-07', 1080, 0, 0, 0],
      ['2026-12-08', '2026-12-08', 1080, 90, 1, 1],
      ['2026-12-09', '2026-12-09', 1080, 180, 1, 1],
      ['2026-12-10', '2026-12-10', 1080, 90, 2, 1],
      ['2026-12-11', '2026-12-11', 1080, 0, 1, 0],
      ['2026-12-12', '2026-12-12', 0, 0, 0, 0],
      ['2026-12-13', '2026-12-13', 0, 0, 0, 0],
    ]);

    // Periods 08:00–09:30, 09:30–11:00, 14:00–15:30 and 15:30–17:00 fill six hours a day.
    const cell = (weekday: number, hour: number) =>
      week.hours.find((h) => h.weekday === weekday && h.hour === hour);
    expect(week.hours).toHaveLength(5 * 6);
    expect(cell(1, 8)).toEqual({ weekday: 1, hour: 8, openMinutes: 180, approvedMinutes: 0 });
    expect(cell(2, 8)).toMatchObject({ openMinutes: 180, approvedMinutes: 60 });
    expect(cell(2, 9)).toMatchObject({ openMinutes: 180, approvedMinutes: 30 });
    expect(cell(3, 9)).toMatchObject({ approvedMinutes: 60 });
    expect(cell(3, 10)).toMatchObject({ approvedMinutes: 60 });
    expect(cell(4, 15)).toMatchObject({ approvedMinutes: 30 });
    expect(cell(1, 12)).toBeUndefined();
    expect(cell(6, 9)).toBeUndefined();

    const group = (list: GroupStats[], id: string) => list.find((g) => g.group.id === id);
    expect(week.byDepartment).toHaveLength(2);
    expect(group(week.byDepartment, one.departmentId)).toMatchObject({
      group: { name: '工程学院', nameEn: null },
      rooms: 2,
      bookings: { total: 4, approved: 2, pending: 1, rejected: 1 },
      openMinutes: 3600,
      approvedMinutes: 270,
      utilization: 0.075,
    });
    expect(group(week.byDepartment, two.departmentId)).toMatchObject({
      rooms: 2,
      bookings: { total: 1, approved: 1 },
      openMinutes: 1800,
      utilization: 0.05,
    });
    expect(week.byBuilding).toHaveLength(2);
    expect(group(week.byBuilding, one.buildingId)).toMatchObject({
      group: { name: '知新楼' },
      rooms: 2,
      approvedMinutes: 270,
    });

    // Who books, by the applicant's department: most approved time, then most requests first.
    expect(week.byApplicantDepartment).toMatchObject([
      {
        department: { id: one.departmentId, name: '工程学院' },
        requests: 3,
        approved: 2,
        bookedMinutes: 180,
      },
      { department: null, requests: 2, approved: 1, bookedMinutes: 180 },
    ]);

    // Longer periods by campus week, cut to the period; the rooms open from today.
    const long = await overview(manager, 'from=2026-11-25&to=2027-01-05');
    expect(long.interval).toBe('week');
    expect(long.trend.map((p) => [p.from, p.to, p.openMinutes, p.requests])).toEqual([
      ['2026-11-25', '2026-11-29', 0, 0],
      ['2026-11-30', '2026-12-06', 0, 0],
      ['2026-12-07', '2026-12-13', 5400, 5],
      ['2026-12-14', '2026-12-20', 5400, 0],
      ['2026-12-21', '2026-12-27', 5400, 0],
      ['2026-12-28', '2027-01-03', 5400, 0],
      ['2027-01-04', '2027-01-05', 2160, 0],
    ]);

    // The same scope and filters as the room list.
    const ofC = await overview(await signIn(t, { grants: [c] }), WEEK);
    expect(ofC).toMatchObject({ rooms: 1, totals: { bookings: { total: 1 } } });
    expect(ofC.byApplicantDepartment).toMatchObject([
      {
        department: { id: one.departmentId },
        requests: 1,
        approved: 1,
        bookedMinutes: 90,
      },
    ]);
    const filtered = await overview(manager, `${WEEK}&departmentId=${two.departmentId}`);
    expect(filtered).toMatchObject({ rooms: 2, totals: { bookings: { total: 1 } } });
    expect(await overview(await signIn(t), WEEK)).toMatchObject({
      rooms: 0,
      totals: { bookings: { total: 0 }, utilization: null },
      hours: [],
      byDepartment: [],
      byBuilding: [],
      byApplicantDepartment: [],
    });
    const tooLong = await manager.client.get(
      `${API}/admin/stats/overview?from=2026-01-01&to=2027-01-02`,
    );
    expect(errorCode(tooLong)).toBe('VALIDATION_FAILED');
  });

  it('sorts the rooms by a figure before paging', async () => {
    const c = await rooms(['SO-1', 'SO-2', 'SO-3']);
    const [busy = '', idle = '', some = ''] = c.ids;
    const closed = await seedRoom(t.ctx.db, c); // code R-…: first by room, no opening hours
    const manager = await signIn(t, { grants: [busy, idle, some, closed] });
    const user = await signIn(t);
    await approved(user, [
      { roomId: busy, day: '2026-12-08', start: 480, end: 570 },
      { roomId: busy, day: '2026-12-09', start: 480, end: 570 },
      { roomId: some, day: '2026-12-10', start: 480, end: 570 },
    ]);
    await book(user.client, [{ roomId: idle, day: '2026-12-10', start: 840, end: 930 }]);

    const order = async (query: string) => {
      const res = await manager.client.get(`${API}/admin/stats?${WEEK}&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<StatsResponse>().items.map((s) => s.room.id);
    };
    expect(await order('')).toEqual([closed, busy, idle, some]);
    expect(await order('sort=room&order=desc')).toEqual([some, idle, busy, closed]);
    // Rooms without the figure come last either way.
    expect(await order('sort=utilization')).toEqual([busy, some, idle, closed]);
    expect(await order('sort=utilization&order=asc')).toEqual([idle, some, busy, closed]);
    // Equal figures keep the order by room.
    expect(await order('sort=requests')).toEqual([busy, idle, some, closed]);
    expect(await order('sort=rating&order=asc')).toEqual([closed, busy, idle, some]);
    expect(await order('sort=utilization&pageSize=1&page=2')).toEqual([some]);
    const bad = await manager.client.get(`${API}/admin/stats?${WEEK}&sort=popularity`);
    expect(errorCode(bad)).toBe('VALIDATION_FAILED');
  });

  it('only reads schedules or booking aggregates beyond the page when sorting requires them', async () => {
    const first = await w.room({ code: 'PAGE-A' });
    const second = await w.room({ code: 'PAGE-B' });
    const last = await w.room({ code: 'PAGE-C', checkin: { mode: 'app' } });
    const manager = await signIn(t, { grants: [first, second, last] });
    const user = await signIn(t);
    const made = await book(user.client, [
      { roomId: second, day: '2026-12-08', start: 480, end: 570 },
      { roomId: first, day: '2026-12-14', start: 480, end: 570 }, // outside the report
    ]);
    await decide(w.school.client, 'approve', made.bookingIds);
    const missed = await book(user.client, [
      { roomId: last, day: '2026-12-08', start: 480, end: 570 },
      { roomId: last, day: '2026-12-09', start: 480, end: 570 },
    ]);
    await t.tdb.setClock('2026-12-07T03:00:00Z');
    await decide(w.school.client, 'approve', missed.bookingIds);
    await t.tdb.setClock('2026-12-09T05:00:00Z');
    await scanNoShows(t.ctx);
    const reviewable = await t.ctx.db.one<{ id: string }>(
      sql`select id from bookings where room_id = ${second}`,
    );
    const review = await user.client.put(`${API}/bookings/${reviewable?.id}/review`, { score: 4 });
    expect(review.statusCode, review.body).toBe(200);
    const load = async (query: string) => {
      const res = await manager.client.get(`${API}/admin/stats/rooms?${WEEK}&pageSize=1&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<RoomStatsPage>();
    };

    const reads = vi.spyOn(Tx.prototype, 'query');
    try {
      for (const [query, expected] of [
        ['page=2', second],
        ['sort=room&order=desc', last],
        ['sort=requests', last],
        ['sort=requests&order=asc', first],
        ['sort=approved&page=2', second],
        ['sort=noShow', last],
        ['sort=noShow&order=asc&page=2', second], // both zero, tied in catalog order
        ['sort=decision', last],
        ['sort=decision&order=asc', second], // zero precedes missing
        ['sort=rating', second],
        ['sort=rating&order=asc&page=2', first], // missing ratings last either way
      ] as const) {
        reads.mockClear();
        expect(await load(query), query).toMatchObject({
          items: [{ room: { id: expected }, openMinutes: 1800 }],
          total: 3,
        });
        const schedules = reads.mock.calls
          .map(([s]) => dialect.sqlToQuery(s))
          .filter((s) => s.sql.includes('from room_template_assignments'));
        expect(
          schedules.map((s) => s.params[0]),
          query,
        ).toEqual([[expected]]);
      }
      const countedRooms = () =>
        reads.mock.calls
          .map(([s]) => dialect.sqlToQuery(s))
          .filter((s) => s.sql.includes('as decision_seconds_sum'))
          .map((s) => s.params[0]);
      reads.mockClear();
      expect(await load('sort=utilization&page=2')).toMatchObject({
        items: [
          {
            room: { id: second },
            approvedMinutes: 90,
            bookings: { approved: 1 },
            rating: { count: 1, average: 4 },
          },
        ],
        total: 3,
      });
      expect(countedRooms()).toEqual([[second]]);
      reads.mockClear();
      expect(await load('sort=utilization&page=4')).toMatchObject({ items: [], total: 3 });
      expect(countedRooms()).toEqual([]);
    } finally {
      reads.mockRestore();
    }
    expect(await load('page=4')).toMatchObject({ items: [], total: 3 });
    expect(await load('sort=rating&page=4')).toMatchObject({ items: [], total: 3 });
  });

  it('sorts paged rooms by the same rounded decision hours as the full report', async () => {
    const { departmentId, ids } = await rooms(['DEC-A', 'DEC-B', 'DEC-C']);
    const [half = '', sixMinutes = '', belowHalf = ''] = ids;
    const slot = { day: '2026-12-08', start: 480, end: 570 };
    const client = w.school.client;
    const three = await book(client, [
      { ...slot, roomId: half },
      { ...slot, roomId: half, day: '2026-12-09' },
      { ...slot, roomId: half, day: '2026-12-10' },
    ]);
    const six = await book(client, [{ ...slot, roomId: sixMinutes }]);
    const short = await book(client, [{ ...slot, roomId: belowHalf }]);
    await t.tdb.setClock('2026-12-07T01:02:59.999Z');
    await decide(client, 'approve', short.bookingIds);
    await t.tdb.setClock('2026-12-07T01:03:00Z');
    await decide(client, 'approve', three.bookingIds);
    await t.tdb.setClock('2026-12-07T01:06:00Z');
    await decide(client, 'approve', six.bookingIds);

    const query = `${WEEK}&departmentId=${departmentId}&sort=decision`;
    for (const endpoint of ['stats', 'stats/rooms']) {
      const res = await client.get(`${API}/admin/${endpoint}?${query}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<RoomStatsPage>().items.map((r) => [r.room.id, r.decisionHours])).toEqual([
        [half, 0.1],
        [sixMinutes, 0.1],
        [belowHalf, 0],
      ]);
      const page = await client.get(
        `${API}/admin/${endpoint}?${query}&order=asc&pageSize=1&page=2`,
      );
      expect(page.json<RoomStatsPage>().items).toMatchObject([
        { room: { id: half }, decisionHours: 0.1 },
      ]);
    }
  });

  it('uses minute totals for ordering and formatting utilization', async () => {
    const { departmentId, ids } = await rooms(['UTIL-A', 'UTIL-B']);
    const [lower = '', higher = ''] = ids;
    const user = await signIn(t);
    await approved(
      user,
      ids.map((roomId) => ({ roomId, day: '2026-12-08', start: 480, end: 570 })),
    );
    // Four weekdays have 1,440 open minutes. One extra minute moves 6.25% below the 6.3% cutoff.
    await t.ctx.db.query(sql`
      insert into room_day_exceptions (room_id, day, slots)
      values (${lower}, '2026-12-10', '[{"start":480,"end":841,"label":""}]'::jsonb)`);
    const query = `from=2026-12-07&to=2026-12-10&departmentId=${departmentId}`;
    const page = await w.school.client.get(`${API}/admin/stats/rooms?${query}&sort=utilization`);
    expect(page.json<RoomStatsPage>().items.map((r) => [r.room.id, r.utilization])).toEqual([
      [higher, 0.0625],
      [lower, 0.0625],
    ]);
    const csv = await w.school.client.get(`${API}/admin/stats.csv?${query}`);
    expect(csv.body).toMatch(/UTIL-A,[^\r\n]+,6\.2%,/);
    expect(csv.body).toMatch(/UTIL-B,[^\r\n]+,6\.3%,/);
  });
});
