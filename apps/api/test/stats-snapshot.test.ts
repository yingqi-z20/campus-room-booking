import type { RoomStatsPage, StatsOverview } from '@rooms/shared/contracts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { roomStatsPage } from '../src/modules/stats/service.ts';
import { API, lockWaiters, signIn, type TestApp } from './support/app.ts';
import { book, createBookingApp, createWorld, type World } from './support/world.ts';

let t: TestApp;
let w: World;
beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
});
afterAll(async () => {
  await t.close();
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

it.each(['room', 'approved'])(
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
