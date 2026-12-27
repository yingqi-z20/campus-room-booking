import type {
  AttendanceRecord,
  BookingOut,
  ItemResults,
  LotteryPlan,
  Restriction,
  RestrictionPage,
  SessionResponse,
  StatsResponse,
} from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Database, sql } from '../src/db/client.ts';
import { checkInAtRoom, restrictUser, scanNoShows } from '../src/modules/attendance/service.ts';
import { API, errorCode, lockWaiters, signIn, type SignedIn, type TestApp } from './support/app.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  notificationsOf,
  NOW,
  preview,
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

const DEAD = '00000000-0000-7000-8000-00000000dead';

async function approved(
  who: SignedIn,
  roomId: string,
  day: string,
  start: number,
  end: number,
): Promise<string> {
  const batch = await book(who.client, [{ roomId, day, start, end }]);
  const out = await decide(w.school.client, 'approve', batch.bookingIds);
  expect(out.succeeded).toBe(1);
  return batch.bookingIds[0] as string;
}

const checkin = (who: SignedIn, id: string, token?: string) =>
  who.client.post(`${API}/bookings/${id}/checkin`, token === undefined ? {} : { token });

async function qrToken(roomId: string): Promise<string> {
  const row = await t.ctx.db.one<{ qr_token: string }>(
    sql`select qr_token from rooms where id = ${roomId}`,
  );
  return row?.qr_token ?? '';
}

it('returns the scan and restriction results even if the pool fills at commit', async () => {
  const user = await signIn(t);
  const room = await w.room({ checkin: { mode: 'qr', openBefore: 120 } });
  const first = await approved(user, room, '2026-12-09', 480, 570);
  await approved(user, room, '2026-12-09', 570, 660);
  await t.tdb.setClock('2026-12-08T23:50:00Z');
  const token = await qrToken(room);
  const db = new Database({
    url: t.tdb.url,
    max: 1,
    applicationName: 'attendance',
    log: t.ctx.log,
  });
  const ctx = { ...t.ctx, db };
  const actor = (who: SignedIn) =>
    ({ userId: who.userId, ip: who.client.ip, requestId: 'write', locale: 'zh-CN' }) as const;
  // Queue another checkout behind the transaction. A result fetched after commit would time out.
  async function underLoad<T>(write: () => Promise<T>) {
    const result = write();
    const queued = db.pool.connect();
    try {
      return await result;
    } finally {
      (await queued).release();
    }
  }
  try {
    await db.query(sql`select 1`);
    db.pool.options.connectionTimeoutMillis = 1000;
    const checked = await underLoad(() => checkInAtRoom(ctx, actor(user), room, token));
    expect(checked.id).toBe(first);
    expect(checked.checkin.attendance).toBe('checked_in');
    const restriction = await underLoad(() =>
      restrictUser(ctx, actor(w.school), { userId: user.userId, days: 3, note: '违规转借' }),
    );
    expect(restriction.active).toBe(true);
    expect(
      await db.query(sql`select id from booking_restrictions where user_id = ${user.userId}`),
    ).toEqual([{ id: restriction.id }]);
    expect(
      (await notificationsOf(t, user.userId)).filter((n) => n.type === 'restriction_applied'),
    ).toHaveLength(1);
    expect(db.stats.poolTimeouts).toBe(0);
  } finally {
    await db.close();
  }
});

describe('check-in', () => {
  it('locks overlapping check-in windows in the same order as a concurrent draw', async () => {
    const roomId = await w.room({ checkin: { mode: 'qr', openBefore: 120 } });
    const user = await signIn(t);
    const other = await signIn(t);
    const day = '2026-12-09';
    const later = await approved(user, roomId, day, 570, 660);
    const middle = await book(other.client, [{ roomId, day, start: 930, end: 1020 }]);
    const earlier = await approved(user, roomId, day, 480, 570);
    const afternoon = [{ roomId, day, start: 840, end: 930 }];
    const { bookingIds: ids } = await book(user.client, afternoon);
    await book(other.client, afternoon);
    await t.tdb.setClock('2026-12-08T23:50:00Z');
    const path = `${API}/admin/bookings/lottery`;
    const plan = await w.school.client.post(`${path}/plan`, { ids });
    const { token } = plan.json<LotteryPlan>();
    const qr = await qrToken(roomId);
    const retries = t.ctx.db.stats.retries;
    const holder = await t.ctx.db.pool.connect();
    try {
      // Pause the draw between the two morning IDs. It owns "later" already.
      await holder.query('begin');
      await holder.query(
        'select id from bookings where id = $1 for no key update',
        middle.bookingIds,
      );
      const draw = w.school.client.post(`${path}/apply`, { ids, token });
      await lockWaiters(t);
      const scan = user.client.post(`${API}/checkin`, { roomId, token: qr });
      await lockWaiters(t, 2);
      await holder.query('commit');
      const [result, checked] = await Promise.all([draw, scan]);
      expect(result.statusCode, result.body).toBe(200);
      expect(checked.json<BookingOut>().id).toBe(earlier);
      expect(t.ctx.db.stats.retries).toBe(retries);
      expect(await t.ctx.db.one(sql`select attendance from bookings where id = ${later}`)).toEqual({
        attendance: 'expected',
      });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  it('matches open app check-ins chronologically, one per scan, and prevents withdrawal after check-in', async () => {
    const roomId = await w.room({ checkin: { mode: 'app', openBefore: 120 } });
    const user = await signIn(t);
    const later = await approved(user, roomId, '2026-12-09', 570, 660);
    const earlier = await approved(user, roomId, '2026-12-09', 480, 570);
    await t.tdb.setClock('2026-12-08T23:50:00Z');
    const token = await qrToken(roomId);
    for (const id of [earlier, later, earlier]) {
      const scan = await user.client.post(`${API}/checkin`, { roomId, token });
      expect(scan.json<BookingOut>()).toMatchObject({
        id,
        checkin: { mode: 'app', attendance: 'checked_in' },
      });
    }
    const res = await user.client.post(`${API}/bookings/cancel`, { ids: [earlier, later] });
    expect(res.json<ItemResults>().results.map((r) => r.code)).toEqual([
      'NOT_CANCELLABLE',
      'NOT_CANCELLABLE',
    ]);
    expect((await decide(w.school.client, 'revoke', [earlier], '临时闭馆')).succeeded).toBe(1);
  });

  it('opens the window before the start and closes it after', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const other = await w.room({ checkin: { mode: 'app' } });
    const plain = await w.room();
    const user = await signIn(t);
    const a = await approved(user, room, '2026-12-08', 480, 570); // 00:00Z
    const b = await approved(user, other, '2026-12-08', 480, 570);
    const c = await approved(user, plain, '2026-12-08', 570, 660);
    const waiting = (
      await book(user.client, [{ roomId: room, day: '2026-12-09', start: 480, end: 570 }])
    ).bookingIds[0] as string;

    await t.tdb.setClock('2026-12-07T23:40:00Z');
    const early = await checkin(user, a);
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({
      error: { code: 'CHECKIN_NOT_OPEN', params: { opensAt: '2026-12-07T23:45:00.000Z' } },
    });

    await t.tdb.setClock('2026-12-07T23:50:00Z');
    const res = await checkin(user, a);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<BookingOut>().checkin).toEqual({
      mode: 'app',
      opensAt: '2026-12-07T23:45:00.000Z',
      closesAt: '2026-12-08T00:15:00.000Z',
      attendance: 'checked_in',
      checkedInAt: '2026-12-07T23:50:00.000Z',
    });
    await t.tdb.setClock('2026-12-07T23:55:00Z');
    const again = await checkin(user, a);
    expect(again.json<BookingOut>().checkin.checkedInAt).toBe('2026-12-07T23:50:00.000Z');

    const stranger = await signIn(t);
    expect(errorCode(await checkin(stranger, a))).toBe('NOT_FOUND');
    expect(errorCode(await checkin(user, c))).toBe('CHECKIN_NOT_REQUIRED');
    expect(errorCode(await checkin(user, waiting))).toBe('CHECKIN_NOT_REQUIRED');

    // The window closes exactly at its end.
    await t.tdb.setClock('2026-12-08T00:15:00Z');
    expect(errorCode(await checkin(user, b))).toBe('CHECKIN_CLOSED');
    const events = await t.ctx.db.query<{ kind: string; actor_id: string }>(
      sql`select kind, actor_id from attendance_events where booking_id = ${a}`,
    );
    expect(events).toEqual([{ kind: 'checked_in', actor_id: user.userId }]);
  });

  it('requires the room code in QR rooms', async () => {
    const room = await w.room({ checkin: { mode: 'qr' } });
    const user = await signIn(t);
    const id = await approved(user, room, '2026-12-09', 840, 930); // 06:00Z
    await t.tdb.setClock('2026-12-09T05:50:00Z');
    expect(errorCode(await checkin(user, id))).toBe('CHECKIN_TOKEN_INVALID');
    expect(errorCode(await checkin(user, id, 'wrong'))).toBe('CHECKIN_TOKEN_INVALID');
    const wrong = await user.client.post(`${API}/checkin`, { roomId: room, token: 'wrong' });
    expect(wrong.statusCode).toBe(400);
    expect(errorCode(wrong)).toBe('CHECKIN_TOKEN_INVALID');

    const token = await qrToken(room);
    const nobody = await signIn(t);
    const none = await nobody.client.post(`${API}/checkin`, { roomId: room, token });
    expect(none.statusCode).toBe(404);
    expect(errorCode(none)).toBe('CHECKIN_NO_BOOKING');

    const res = await user.client.post(`${API}/checkin`, { roomId: room, token });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<BookingOut>()).toMatchObject({ id, checkin: { attendance: 'checked_in' } });

    // A rotated code replaces the printed one.
    await w.school.client.post(`${API}/admin/rooms/${room}/qr/rotate`);
    expect(errorCode(await checkin(user, id, token))).toBe('CHECKIN_TOKEN_INVALID');
    expect((await checkin(user, id, await qrToken(room))).statusCode).toBe(200);
  });
});

describe('no-shows and restrictions', () => {
  it('voids an early no-show on withdrawal, lifting only the linked automatic restriction', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const user = await signIn(t);
    const ids: string[] = [];
    for (const day of ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']) {
      ids.push(await approved(user, room, day, 480, 570));
    }
    const last = ids[3] as string;
    await t.tdb.setClock('2026-12-10T23:50:00Z');
    const correct = () =>
      w.school.client.post(`${API}/admin/bookings/attendance`, {
        ids,
        attendance: 'no_show',
        note: '现场点名',
      });
    expect((await correct()).json<ItemResults>().succeeded).toBe(4);
    const record = async () =>
      (await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>();
    expect((await record()).restrictions).toMatchObject([{ source: 'auto', active: true }]);
    const manual = await w.school.client.post(`${API}/admin/restrictions`, {
      userId: user.userId,
      days: 1,
      note: '独立的手动限制',
    });
    expect(manual.statusCode).toBe(200);
    const cancel = await user.client.post(`${API}/bookings/cancel`, { ids });
    expect(cancel.json<ItemResults>().results.map((r) => r.code)).toEqual([
      'NOT_CANCELLABLE',
      'NOT_CANCELLABLE',
      'NOT_CANCELLABLE',
      null,
    ]);
    expect((await user.client.get(`${API}/bookings/${last}`)).json<BookingOut>()).toMatchObject({
      status: 'cancelled',
      checkin: { mode: 'none', attendance: null, checkedInAt: null },
    });
    const after = await record();
    // Three strikes still meet the threshold, but only a new strike can trigger re-evaluation.
    expect(after).toMatchObject({ counting: 3, allTime: { noShows: 3, voidedNoShows: 1 } });
    expect(after.restrictions.find((r) => r.source === 'auto')?.active).toBe(false);
    expect(after.restrictions.find((r) => r.source === 'manual')?.active).toBe(true);
    expect((await notificationsOf(t, user.userId)).at(-1)).toMatchObject({
      type: 'restriction_lifted',
      payload: { reason: 'strike_voided' },
    });
    expect((await correct()).json<ItemResults>().results[3]?.code).toBe('CHECKIN_NOT_REQUIRED');
    expect((await record()).counting).toBe(3);
    expect((await record()).allTime).toEqual(after.allTime);
  });

  it('rolls back a revocation when the applicant is busy, then voids the strike on retry', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const user = await signIn(t);
    const id = await approved(user, room, '2026-12-09', 480, 570);
    await t.tdb.setClock('2026-12-08T23:50:00Z');
    const correction = await w.school.client.post(`${API}/admin/bookings/attendance`, {
      ids: [id],
      attendance: 'no_show',
      note: '现场点名',
    });
    expect(correction.json<ItemResults>().succeeded).toBe(1);
    await t.ctx.db.tx(async (tx) => {
      await tx.query(sql`select id from users where id = ${user.userId} for no key update`);
      const res = await w.school.client.post(`${API}/admin/bookings/decide`, {
        action: 'revoke',
        ids: [id],
        note: '临时闭馆',
      });
      expect(errorCode(res)).toBe('BUSY');
      expect(await tx.one(sql`select status, attendance from bookings where id = ${id}`)).toEqual({
        status: 'approved',
        attendance: 'no_show',
      });
    });
    expect((await decide(w.school.client, 'revoke', [id], '临时闭馆')).succeeded).toBe(1);
    expect((await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>()).toMatchObject({
      counting: 0,
      strikes: [{ bookingId: id, voided: true }],
    });
  });

  it('excludes legacy withdrawn bookings from attendance and lets managers excuse old strikes', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const manager = await signIn(t, { grants: [room] });
    const user = await signIn(t);
    const id = await approved(user, room, '2026-12-08', 480, 570);
    await t.tdb.setClock('2026-12-07T23:50:00Z');
    const correct = async (who: SignedIn, attendance: string) => {
      const res = await who.client.post(`${API}/admin/bookings/attendance`, {
        ids: [id],
        attendance,
        note: '现场核实',
      });
      return res.json<ItemResults>().results[0]?.code;
    };
    expect(await correct(manager, 'no_show')).toBeNull();
    // Simulate an earlier version which only changed the booking status.
    await t.ctx.db.query(sql`update bookings set status = 'cancelled', outcome_reason = 'user'
      where id = ${id}`);
    const stats = async () => {
      const res = await manager.client.get(`${API}/admin/stats?from=2026-12-08&to=2026-12-08`);
      return res.json<StatsResponse>().totals.attendance;
    };
    const empty = { checkedIn: 0, noShow: 0, excused: 0 };
    expect(await stats()).toEqual(empty);
    expect(await correct(user, 'excused')).toBe('FORBIDDEN');
    expect(await correct(manager, 'checked_in')).toBe('CHECKIN_NOT_REQUIRED');
    expect(await correct(manager, 'excused')).toBeNull();
    expect(await correct(manager, 'no_show')).toBe('CHECKIN_NOT_REQUIRED');
    expect(await stats()).toEqual(empty);
    expect((await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>()).toMatchObject({
      counting: 0,
      strikes: [{ bookingId: id, voided: true }],
    });
  });

  it('records no-shows when the window closes and restricts repeat offenders', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const user = await signIn(t);
    const days = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
    const ids: string[] = [];
    for (const day of days) ids.push(await approved(user, room, day, 480, 570));

    // The scan is global: first settle what earlier tests left behind.
    await t.tdb.setClock('2026-12-14T00:00:00Z');
    await scanNoShows(t.ctx);
    await t.tdb.setClock('2026-12-15T00:14:59Z');
    expect((await scanNoShows(t.ctx)).noShows).toBe(0);
    await t.tdb.setClock('2026-12-15T00:15:00Z');
    expect(await scanNoShows(t.ctx)).toEqual({ users: 1, noShows: 1, restricted: 0 });
    const first = await user.client.get(`${API}/bookings/${ids[0]}`);
    expect(first.json<BookingOut>().checkin.attendance).toBe('no_show');

    await t.tdb.setClock('2026-12-17T00:15:00Z');
    expect(await scanNoShows(t.ctx)).toEqual({ users: 1, noShows: 2, restricted: 1 });
    expect((await notificationsOf(t, user.userId)).map((n) => [n.type, n.payload.count])).toEqual([
      ['booking_approved', 1],
      ['booking_approved', 1],
      ['booking_approved', 1],
      ['booking_approved', 1],
      ['no_show_recorded', 1],
      ['no_show_recorded', 2],
      ['restriction_applied', 3],
    ]);
    const record = (await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>();
    expect(record).toMatchObject({
      policy: { threshold: 3, windowDays: 30, restrictDays: 7 },
      restrictedUntil: '2026-12-24T00:15:00.000Z',
      counting: 0,
    });
    expect(record.strikes.map((s) => [s.day, s.counted, s.voided])).toEqual([
      ['2026-12-17', true, false],
      ['2026-12-16', true, false],
      ['2026-12-15', true, false],
    ]);
    expect(record.restrictions).toMatchObject([{ source: 'auto', active: true, createdBy: null }]);
    const session = (await user.client.get(`${API}/auth/session`)).json<SessionResponse>();
    expect(session.user?.restrictedUntil).toBe('2026-12-24T00:15:00.000Z');
    const blocked = await preview(user.client, [
      { roomId: room, day: '2026-12-21', start: 480, end: 570 },
    ]);
    expect(blocked.rows[0]?.reasons).toEqual([
      { code: 'USER_RESTRICTED', params: { until: '2026-12-24T00:15:00.000Z' } },
    ]);

    // Excusing one of the no-shows lifts the restriction; the others count again.
    const fix = await w.school.client.post(`${API}/admin/bookings/attendance`, {
      ids: [ids[1]],
      attendance: 'excused',
      note: '提前请过假',
    });
    expect(fix.json<ItemResults>().succeeded).toBe(1);
    const after = (await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>();
    expect(after).toMatchObject({ restrictedUntil: null, counting: 2 });
    expect(after.restrictions[0]?.lifted).toMatchObject({ by: { id: w.school.userId } });
    expect(after.strikes.map((s) => [s.day, s.counted, s.voided])).toEqual([
      ['2026-12-17', false, false],
      ['2026-12-16', false, true],
      ['2026-12-15', false, false],
    ]);
    const types = (await notificationsOf(t, user.userId)).map((n) => [n.type, n.payload.reason]);
    expect(types.slice(-2)).toEqual([
      ['attendance_corrected', 'excused'],
      ['restriction_lifted', 'strike_voided'],
    ]);

    // One more no-show reaches the threshold again.
    await t.tdb.setClock('2026-12-18T00:15:00Z');
    expect(await scanNoShows(t.ctx)).toEqual({ users: 1, noShows: 1, restricted: 1 });
    const again = (await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>();
    expect(again.restrictedUntil).toBe('2026-12-25T00:15:00.000Z');
  });

  it('lets room managers correct attendance item by item', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const manager = await signIn(t, { grants: [room] });
    const user = await signIn(t);
    const later = await approved(user, room, '2026-12-14', 480, 570);
    const past = await approved(user, room, '2026-12-08', 840, 930); // window closes 06:15Z
    const waiting = (
      await book(user.client, [{ roomId: room, day: '2026-12-08', start: 930, end: 1020 }])
    ).bookingIds[0] as string;

    await t.tdb.setClock('2026-12-08T07:00:00Z');
    const res = await manager.client.post(`${API}/admin/bookings/attendance`, {
      ids: [past, later, waiting, DEAD],
      attendance: 'checked_in',
      note: '现场确认到场',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<ItemResults>().results.map((r) => r.code)).toEqual([
      null,
      'CHECKIN_NOT_OPEN',
      'CHECKIN_NOT_REQUIRED',
      'NOT_FOUND',
    ]);
    const booking = (await user.client.get(`${API}/bookings/${past}`)).json<BookingOut>();
    expect(booking.checkin).toMatchObject({
      attendance: 'checked_in',
      checkedInAt: '2026-12-08T07:00:00.000Z',
    });
    const outsider = await signIn(t);
    const denied = await outsider.client.post(`${API}/admin/bookings/attendance`, {
      ids: [past],
      attendance: 'no_show',
      note: 'x',
    });
    expect(denied.json<ItemResults>().results[0]?.code).toBe('FORBIDDEN');
    const noNote = await manager.client.post(`${API}/admin/bookings/attendance`, {
      ids: [past],
      attendance: 'no_show',
    });
    expect(errorCode(noNote)).toBe('VALIDATION_FAILED');

    await manager.client.post(`${API}/admin/bookings/attendance`, {
      ids: [past],
      attendance: 'no_show',
      note: '实际未到',
    });
    const strike = await t.ctx.db.one<{ occurred_at: Date; voided: boolean }>(
      sql`select occurred_at, voided from no_show_strikes where booking_id = ${past}`,
    );
    expect(strike).toEqual({ occurred_at: new Date('2026-12-08T06:15:00Z'), voided: false });
    const events = await t.ctx.db.query<{ kind: string; note: string | null }>(sql`
      select kind, note from attendance_events where booking_id = ${past} order by id`);
    expect(events).toEqual([
      { kind: 'checked_in', note: '现场确认到场' },
      { kind: 'no_show', note: '实际未到' },
    ]);
    const corrections = await t.ctx.db.query<{ data: { from: string; to: string } }>(sql`
      select data from audit_log where action = 'attendance.correct' and target_id = ${past}
      order by id`);
    expect(corrections.map((c) => [c.data.from, c.data.to])).toEqual([
      ['expected', 'checked_in'],
      ['checked_in', 'no_show'],
    ]);
    const notes = (await notificationsOf(t, user.userId)).filter(
      (n) => n.type === 'attendance_corrected',
    );
    expect(notes.map((n) => [n.payload.reason, n.payload.note])).toEqual([
      ['checked_in', '现场确认到场'],
      ['no_show', '实际未到'],
    ]);
  });

  it('lets school administrators restrict and lift manually', async () => {
    const user = await signIn(t);
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const body = { userId: user.userId, days: 3, note: '违规转借房间' };
    expect(errorCode(await deptAdmin.client.post(`${API}/admin/restrictions`, body))).toBe(
      'FORBIDDEN',
    );
    const res = await w.school.client.post(`${API}/admin/restrictions`, body);
    expect(res.statusCode, res.body).toBe(200);
    const restriction = res.json<Restriction>();
    expect(restriction).toMatchObject({
      user: { id: user.userId },
      source: 'manual',
      startsAt: '2026-12-07T01:00:00.000Z',
      endsAt: '2026-12-10T01:00:00.000Z',
      note: '违规转借房间',
      createdBy: { id: w.school.userId },
      lifted: null,
      active: true,
    });
    const listed = await w.school.client.get(
      `${API}/admin/restrictions?active=true&userId=${user.userId}`,
    );
    expect(listed.json<RestrictionPage>().items.map((r) => r.id)).toEqual([restriction.id]);
    const record = await w.school.client.get(`${API}/admin/users/${user.userId}/attendance`);
    expect(record.json<AttendanceRecord>().restrictedUntil).toBe('2026-12-10T01:00:00.000Z');
    expect(
      errorCode(await deptAdmin.client.get(`${API}/admin/users/${user.userId}/attendance`)),
    ).toBe('FORBIDDEN');
    expect(
      errorCode(await w.school.client.post(`${API}/admin/restrictions`, { ...body, userId: DEAD })),
    ).toBe('NOT_FOUND');

    const lift = await w.school.client.post(`${API}/admin/restrictions/${restriction.id}/lift`, {
      note: '核实后撤销',
    });
    expect(lift.statusCode, lift.body).toBe(200);
    expect(lift.json<Restriction>()).toMatchObject({
      active: false,
      lifted: { by: { id: w.school.userId }, note: '核实后撤销' },
    });
    const twice = await w.school.client.post(`${API}/admin/restrictions/${restriction.id}/lift`, {
      note: '再次',
    });
    expect(errorCode(twice)).toBe('CONFLICT');
    expect(
      (
        await w.school.client.get(`${API}/admin/restrictions?active=true&userId=${user.userId}`)
      ).json<RestrictionPage>().total,
    ).toBe(0);
    expect(
      (await notificationsOf(t, user.userId)).map((n) => [
        n.type,
        n.payload.reason,
        n.payload.note,
      ]),
    ).toEqual([
      ['restriction_applied', 'manual', '违规转借房间'],
      ['restriction_lifted', 'manual', '核实后撤销'],
    ]);
  });
});
