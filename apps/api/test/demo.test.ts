import { PRESETS } from '@rooms/dev-idp/users';
import { weekNumber } from '@rooms/shared';
import type { RoomPage, StatsOverview, StatsResponse } from '@rooms/shared/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import { demoTerm, DemoSeedError, seedDemo } from '../src/modules/demo/seed.ts';
import { API, signIn, type TestApp } from './support/app.ts';
import { createBookingApp, NOW, TODAY } from './support/world.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createBookingApp();
  await t.tdb.setClock(NOW);
});
afterAll(async () => {
  await t.close();
});

describe('demo data', () => {
  it('fills an empty database with a campus people can use right away', async () => {
    const summary = await seedDemo(t.ctx);
    expect(summary.rooms).toBe(14);
    expect(summary.users).toContain('demo.admin');
    expect(summary.pastBookings).toBeGreaterThan(50);
    expect(summary.upcomingBookings).toBeGreaterThan(10);

    const counts = await t.ctx.db.one<{
      pending: number;
      approved_upcoming: number;
      reviews: number;
      expected_past: number;
      grants: number;
    }>(sql`
      select
        (select count(*)::int from bookings where status = 'pending') as pending,
        (select count(*)::int from bookings where status = 'approved' and starts_at > app_now())
          as approved_upcoming,
        (select count(*)::int from reviews) as reviews,
        (select count(*)::int from bookings where attendance = 'expected'
           and checkin_closes_at < app_now()) as expected_past,
        (select count(*)::int from room_grants) as grants`);
    expect(counts?.pending).toBeGreaterThan(0);
    expect(counts?.approved_upcoming).toBeGreaterThan(0);
    expect(counts?.reviews).toBeGreaterThan(10);
    expect(counts?.expected_past).toBeGreaterThan(0);
    expect(counts?.grants).toBe(6);

    // The no-show scan picks up the people who did not come. Only demo.student4 missed often
    // enough to be restricted; the other demo accounts can still book.
    const scan = await scanNoShows(t.ctx);
    expect(scan.noShows).toBe(counts?.expected_past);
    const restricted = await t.ctx.db.query<{ username: string }>(sql`
      select u.username from booking_restrictions r join users u on u.id = r.user_id
      where r.lifted_at is null order by u.username`);
    expect(restricted.map((r) => r.username)).toEqual(['demo.student4']);

    // Demo people exist without passwords; an administrator sees the whole picture.
    const admin = await t.ctx.db.one<{ id: string; has_password: boolean }>(sql`
      select id, password_hash is not null as has_password from users where username = 'demo.admin'`);
    expect(admin?.has_password).toBe(false);
    const school = await signIn(t, { schoolAdmin: true });
    const rooms = (await school.client.get(`${API}/rooms?pageSize=50`)).json<RoomPage>();
    expect(rooms.total).toBe(14);
    const stats = await school.client.get(
      `${API}/admin/stats?from=2026-11-09&to=${TODAY}&pageSize=50`,
    );
    expect(stats.statusCode, stats.body).toBe(200);
    expect(stats.json<StatsResponse>().totals.bookings.approved).toBeGreaterThan(30);
    const overview = await school.client.get(
      `${API}/admin/stats/overview?from=2026-11-09&to=${TODAY}`,
    );
    expect(overview.statusCode, overview.body).toBe(200);
    const charts = overview.json<StatsOverview>();
    expect(charts).toMatchObject({ rooms: 14, interval: 'day' });
    expect(charts.byDepartment).toHaveLength(4);
    expect(charts.byBuilding).toHaveLength(4);
    expect(charts.hours.some((h) => h.approvedMinutes > 0)).toBe(true);
    expect(charts.trend.some((p) => p.approvedMinutes > 0)).toBe(true);
    expect(charts.byApplicantDepartment.length).toBeGreaterThan(1);

    // The development identity provider offers exactly these people, with the same profile,
    // so signing in as one of them keeps their name and department.
    const people = await t.ctx.db.query<{ username: string; name: string; department: string }>(sql`
      select u.username, u.name, d.code as department
      from users u left join departments d on d.id = u.department_id
      where u.username like 'demo.%' order by u.username`);
    expect(people).toEqual(
      PRESETS.map((p) => ({ username: p.username, name: p.name, department: p.department })).sort(
        (a, b) => (a.username < b.username ? -1 : 1),
      ),
    );

    // The current term, so booking by teaching week works.
    const terms = await t.ctx.db.query<{ first_day: string; last_day: string }>(
      sql`select first_day, last_day from terms`,
    );
    expect(terms).toHaveLength(1);
    expect(weekNumber(terms[0]?.first_day ?? '', TODAY)).toBe(10);
    expect(weekNumber(terms[0]?.first_day ?? '', terms[0]?.last_day ?? '')).toBe(18);

    await expect(seedDemo(t.ctx)).rejects.toBeInstanceOf(DemoSeedError);
  });

  it('names the term by season', () => {
    expect(demoTerm('2026-12-07')).toEqual({
      firstDay: '2026-10-05',
      lastDay: '2027-02-07',
      name: '2026–2027 学年秋季学期',
      nameEn: 'Autumn term 2026–27',
    });
    expect(demoTerm('2027-05-12')).toMatchObject({
      firstDay: '2027-03-08',
      name: '2026–2027 学年春季学期',
      nameEn: 'Spring term 2027',
    });
    expect(demoTerm('2027-03-01')).toMatchObject({
      firstDay: '2026-12-28',
      name: '2026–2027 学年秋季学期',
    });
  });
});
