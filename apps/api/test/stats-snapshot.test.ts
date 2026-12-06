import { parseCsv } from '@rooms/shared';
import type { RoomStatsPage, StatsOverview, StatsResponse } from '@rooms/shared/contracts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { roomStatsPage } from '../src/modules/stats/service.ts';
import { API, lockWaiters, signIn, type TestApp } from './support/app.ts';
import { seedCatalog } from './support/fixtures.ts';
import { book, createBookingApp, createWorld, decide, type World } from './support/world.ts';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
});
afterAll(async () => {
  await t.close();
});

it('resolves shared template versions by room and day before applying room exceptions', async () => {
  const first = await w.room();
  const second = await w.room();
  const third = await w.room();
  const manager = await signIn(t, { grants: [first, second, third] });
  const updated = await w.school.client.post(`${API}/admin/templates/${w.templateId}/versions`, {
    name: 'Midday',
    weekly: Array.from({ length: 7 }, () => [{ start: 750, end: 810 }]),
  });
  expect(updated.statusCode, updated.body).toBe(200);
  const version = updated.json<{ id: string }>().id;
  await t.ctx.db.query(sql`
    insert into room_template_assignments (room_id, effective_from, template_id)
    values (${first}, '2026-12-09', ${version}), (${second}, '2026-12-09', ${version}),
           (${third}, '2026-12-10', ${version})`);
  await t.ctx.db.query(sql`
    insert into room_day_exceptions (room_id, day, slots)
    values (${first}, '2026-12-10', '[]')`);
  const user = await signIn(t);
  const { bookingIds } = await book(user.client, [
    { roomId: first, day: '2026-12-09', start: 750, end: 810 },
  ]);
  await decide(manager.client, 'approve', bookingIds);

  const query = 'from=2026-12-08&to=2026-12-11';
  const overview = await manager.client.get(`${API}/admin/stats/overview?${query}`);
  expect(overview.statusCode, overview.body).toBe(200);
  const data = overview.json<StatsOverview>();
  // Each resource opens 360 min under v1 and 60 min under v2. Only the first closes on Thursday.
  expect(data.trend.map((p) => [p.from, p.openMinutes, p.approvedMinutes])).toEqual([
    ['2026-12-08', 1080, 0],
    ['2026-12-09', 480, 60],
    ['2026-12-10', 120, 0],
    ['2026-12-11', 180, 0],
  ]);
  expect(data.hours.filter((c) => c.hour === 12 || c.hour === 13)).toEqual([
    { weekday: 3, hour: 12, openMinutes: 60, approvedMinutes: 30 },
    { weekday: 3, hour: 13, openMinutes: 60, approvedMinutes: 30 },
    { weekday: 4, hour: 12, openMinutes: 60, approvedMinutes: 0 },
    { weekday: 4, hour: 13, openMinutes: 60, approvedMinutes: 0 },
    { weekday: 5, hour: 12, openMinutes: 90, approvedMinutes: 0 },
    { weekday: 5, hour: 13, openMinutes: 90, approvedMinutes: 0 },
  ]);
  expect(data.totals).toMatchObject({ openMinutes: 1860, approvedMinutes: 60 });
  const page = await roomStatsPage(t.ctx.db, manager.userId, {
    from: data.from,
    to: data.to,
    page: 1,
    pageSize: 3,
  });
  expect(Object.fromEntries(page.items.map((r) => [r.room.id, r.openMinutes]))).toEqual({
    [first]: 480,
    [second]: 540,
    [third]: 840,
  });
});

it('keeps the empty page and its total together when another room becomes visible', async () => {
  const first = await w.room();
  const second = await w.room();
  const manager = await signIn(t, { grants: [first] });
  const query = { from: '2026-12-08', to: '2026-12-08', page: 2, pageSize: 1 };
  const db = t.ctx.db;
  const page = await roomStatsPage(
    {
      readSnapshot: (read) =>
        db.readSnapshot((q) =>
          read({
            query: (s) => q.query(s),
            async one(s) {
              // Commit a second grant after the page SELECT, just before its fallback count.
              await db.query(
                sql`insert into room_grants (room_id, user_id) values (${second}, ${manager.userId})`,
              );
              return q.one(s);
            },
          }),
        ),
    },
    manager.userId,
    query,
  );
  expect(page).toMatchObject({ items: [], total: 1 });
  const next = await roomStatsPage(db, manager.userId, query);
  expect(next.total).toBe(2);
  expect(next.items).toHaveLength(1);
});

it.each(['room', 'approved', 'utilization'])(
  'keeps counts and minutes together when sorted by %s',
  async (sort) => {
    const room = await w.room();
    const day = '2026-12-08';
    const who = await signIn(t);
    const { bookingIds } = await book(who.client, [{ roomId: room, day, start: 480, end: 570 }]);
    const load = async () => {
      const res = await w.school.client.get(
        `${API}/admin/stats/rooms?from=${day}&to=${day}&roomId=${room}&sort=${sort}`,
      );
      expect(res.statusCode, res.body).toBe(200);
      return res.json<RoomStatsPage>().items[0];
    };
    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      // The room list has been read when the booking counts wait on their review join.
      await holder.query('lock table reviews in access exclusive mode');
      const reading = load();
      await lockWaiters(t);
      await holder.query("update bookings set status = 'approved' where id = $1", [bookingIds[0]]);
      await holder.query('commit');
      expect(await reading).toMatchObject({
        bookings: { pending: 1, approved: 0 },
        approvedMinutes: 0,
      });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    expect(await load()).toMatchObject({
      bookings: { pending: 0, approved: 1 },
      approvedMinutes: 90,
    });
  },
);

it('keeps the report and CSV internally consistent across batches', async () => {
  const catalog = await seedCatalog(t.ctx.db);
  const last = await w.room({ ...catalog, code: 'SNAP-Z' });
  await t.ctx.db.query(sql`
    insert into rooms (id, code, name, campus_id, building_id, department_id, capacity, qr_token)
    select gen_random_uuid(), 'SNAP-' || n, '测试资源', ${catalog.campusId}, ${catalog.buildingId},
           ${catalog.departmentId}, 10, gen_random_uuid()::text from generate_series(1, 500) n`);
  const day = '2026-12-08';
  const { bookingIds } = await book(w.school.client, [{ roomId: last, day, start: 480, end: 570 }]);
  const query = `from=${day}&to=${day}&departmentId=${catalog.departmentId}`;
  const load = async () => {
    const [report, csv] = await Promise.all([
      w.school.client.get(`${API}/admin/stats?${query}&page=501&pageSize=1`),
      w.school.client.get(`${API}/admin/stats.csv?${query}`),
    ]);
    expect(report.statusCode, report.body).toBe(200);
    expect(csv.statusCode, csv.body).toBe(200);
    const [header = [], ...rows] = parseCsv(csv.body);
    expect(rows).toHaveLength(501);
    const lastRow = rows.at(-1);
    return {
      report: report.json<StatsResponse>(),
      csvRow: Object.fromEntries(header.map((field, i) => [field, lastRow?.[i]])),
    };
  };

  const holder = await t.ctx.db.pool.connect();
  let first: Awaited<ReturnType<typeof load>>;
  try {
    await holder.query('begin');
    // Both first batches have reached the schedule read. The last room is in the next batch.
    await holder.query('lock table room_day_exceptions in access exclusive mode');
    const reading = load();
    await lockWaiters(t, 2);
    await holder.query("update bookings set status = 'approved' where id = $1", [bookingIds[0]]);
    await holder.query('commit');
    first = await reading;
  } finally {
    await holder.query('rollback');
    holder.release();
  }
  const pending = { bookings: { pending: 1, approved: 0 }, approvedMinutes: 0 };
  const approved = { bookings: { pending: 0, approved: 1 }, approvedMinutes: 90 };
  expect(first).toMatchObject({
    report: { total: 501, items: [{ room: { id: last }, ...pending }], totals: pending },
    csvRow: { 资源编号: 'SNAP-Z', 待审批: '1', 已批准: '0', 已批准分钟: '0', 使用率: '0%' },
  });
  expect(await load()).toMatchObject({
    report: { items: [{ room: { id: last }, ...approved }], totals: approved },
    csvRow: { 资源编号: 'SNAP-Z', 待审批: '0', 已批准: '1', 已批准分钟: '90', 使用率: '25%' },
  });
});

it('reports the same approval state in the totals, trend and applicant groups', async () => {
  const room = await w.room();
  const day = '2026-12-08';
  const who = await signIn(t);
  const { bookingIds } = await book(who.client, [{ roomId: room, day, start: 480, end: 570 }]);
  const overview = async () => {
    const res = await w.school.client.get(
      `${API}/admin/stats/overview?from=${day}&to=${day}&roomId=${room}`,
    );
    expect(res.statusCode, res.body).toBe(200);
    return res.json<StatsOverview>();
  };
  const holder = await t.ctx.db.pool.connect();
  let first: StatsOverview;
  try {
    await holder.query('begin');
    // Pause the report while reading this room's schedule, before the applicant breakdown.
    await holder.query('lock table room_day_exceptions in access exclusive mode');
    const reading = overview();
    await lockWaiters(t);
    await holder.query("update bookings set status = 'approved' where id = $1", [bookingIds[0]]);
    await holder.query('commit');
    first = await reading;
  } finally {
    await holder.query('rollback');
    holder.release();
  }
  expect(first.totals.bookings).toMatchObject({ total: 1, pending: 1, approved: 0 });
  expect(first.trend).toMatchObject([{ requests: 1, approved: 0, approvedMinutes: 0 }]);
  expect(first.byApplicantDepartment).toMatchObject([
    { requests: 1, approved: 0, bookedMinutes: 0 },
  ]);
  const next = await overview();
  expect(next.totals.bookings).toMatchObject({ total: 1, pending: 0, approved: 1 });
  expect(next.trend).toMatchObject([{ requests: 1, approved: 1, approvedMinutes: 90 }]);
  expect(next.byApplicantDepartment).toMatchObject([
    { requests: 1, approved: 1, bookedMinutes: 90 },
  ]);
});
