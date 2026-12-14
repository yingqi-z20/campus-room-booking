/**
 * Concurrency and boundary cases: races between applicants, reviewers and administrators
 * must settle with the invariants intact and without deadlocks (the database wrapper
 * counts deadlock retries; they must stay at zero).
 */
import type {
  AdminRoomDetail,
  AttendanceRecord,
  BatchResult,
  ImportPreview,
  ItemResults,
  PreviewResponse,
  SchedulePlan,
  SettingsResponse,
} from '@rooms/shared/contracts';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { randomToken, uuidv7 } from '../src/lib/ids.ts';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import {
  API,
  errorCode,
  lockWaiters,
  multipart,
  signIn,
  type SignedIn,
  type TestApp,
} from './support/app.ts';
import { seedCatalog } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  editOf,
  notificationsOf,
  NOW,
  preview,
  statusOf,
  submitBody,
  WEEKDAYS,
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

const people = (n: number) => Promise.all(Array.from({ length: n }, () => signIn(t)));
const submit = (who: SignedIn, p: PreviewResponse) =>
  who.client.post(`${API}/bookings`, submitBody(p));
const shuffle = <T>(list: readonly T[]) =>
  list
    .map((value) => ({ value, key: Math.random() }))
    .sort((a, b) => a.key - b.key)
    .map((x) => x.value);

async function count(where: ReturnType<typeof sql>) {
  const row = await t.ctx.db.one<{ n: number }>(
    sql`select count(*)::int as n from bookings where ${where}`,
  );
  return row?.n ?? 0;
}

const lockWaiter = () => lockWaiters(t);

function noDeadlocks() {
  const before = { ...t.ctx.db.stats };
  return () => expect(t.ctx.db.stats).toEqual(before);
}

describe('applicants racing', () => {
  it('keeps one applicant within the quota when their requests race', async () => {
    const id = await w.room({ rules: { maxActiveBookings: 1 } });
    const user = await signIn(t);
    const rows = [480, 570, 840, 930].map((start) => ({
      roomId: id,
      day: '2026-12-10',
      start,
      end: start + 90,
    }));
    // Each preview alone is fine: nothing is booked yet.
    const previews = await Promise.all(rows.map((r) => preview(user.client, [r])));
    expect(previews.map((p) => p.rows[0]?.class)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    const settled = noDeadlocks();
    const results = await Promise.all(previews.map((p) => submit(user, p)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
    for (const r of results.filter((x) => x.statusCode === 409)) {
      expect(r.json()).toMatchObject({
        error: {
          code: 'STALE_PREVIEW',
          data: { rows: [{ class: 'blocked', reasons: [{ code: 'RULE_QUOTA' }] }] },
        },
      });
    }
    expect(await count(sql`room_id = ${id} and status in ('pending', 'approved')`)).toBe(1);
    settled();
  });

  it('lets fifty people request one slot; one approval wins, the rest are superseded', async () => {
    const id = await w.room();
    const applicants = await people(50);
    const row = { roomId: id, day: '2026-12-11', start: 480, end: 570 };
    const previews = await Promise.all(applicants.map((a) => preview(a.client, [row])));
    const settled = noDeadlocks();
    const results = await Promise.all(applicants.map((a, i) => submit(a, previews[i] as never)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(50);
    const ids = results.map((r) => r.json<BatchResult>().bookingIds[0] as string);

    // The reviewer selects them all in any order: the earliest request wins.
    const out = await decide(w.school.client, 'approve', shuffle(ids));
    expect(out.succeeded).toBe(1);
    expect(out.results.filter((r) => !r.ok).map((r) => r.code)).toEqual(
      Array.from({ length: 49 }, () => 'CONFLICT_APPROVED'),
    );
    const first = await t.ctx.db.one<{ id: string }>(sql`
      select id from bookings where room_id = ${id} order by created_at, id limit 1`);
    const winner = await t.ctx.db.one<{ id: string }>(sql`
      select id from bookings where room_id = ${id} and status = 'approved'`);
    expect(winner?.id).toBe(first?.id);
    expect(
      await count(sql`room_id = ${id} and status = 'rejected' and outcome_reason = 'superseded'`),
    ).toBe(49);
    settled();
  });

  it('gives an automatic room to exactly one of several simultaneous applicants', async () => {
    const id = await w.room({ rules: { approvalMode: 'auto' } });
    const racers = await people(10);
    const row = { roomId: id, day: '2026-12-09', start: 840, end: 930 };
    const previews = await Promise.all(racers.map((r) => preview(r.client, [row])));
    expect(previews.every((p) => p.rows[0]?.class === 'auto')).toBe(true);
    const settled = noDeadlocks();
    const results = await Promise.all(racers.map((r, i) => submit(r, previews[i] as never)));
    const won = results.filter((r) => r.statusCode === 200);
    expect(won).toHaveLength(1);
    expect(won[0]?.json<BatchResult>()).toMatchObject({ approved: 1, pending: 0 });
    for (const r of results.filter((x) => x.statusCode !== 200)) {
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({
        error: {
          code: 'STALE_PREVIEW',
          data: { rows: [{ reasons: [{ code: 'CONFLICT_APPROVED' }] }] },
        },
      });
    }
    expect(await count(sql`room_id = ${id} and status = 'approved'`)).toBe(1);
    expect(await count(sql`room_id = ${id} and status = 'pending'`)).toBe(0);
    settled();
  });

  it('asks again when the room rules changed between preview and submission', async () => {
    const id = await w.room();
    const user = await signIn(t);
    const short = await preview(user.client, [
      { roomId: id, day: '2026-12-10', start: 480, end: 570 },
    ]);
    const long = await preview(user.client, [
      { roomId: id, day: '2026-12-11', start: 480, end: 660 },
    ]);
    const res = await w.school.client.post(`${API}/admin/rooms/rules`, {
      roomIds: [id],
      rules: { approvalMode: 'auto', maxDurationMinutes: 90 },
    });
    expect(res.statusCode, res.body).toBe(200);

    const now = await submit(user, short);
    expect(now.statusCode).toBe(409);
    expect(now.json()).toMatchObject({
      error: { code: 'STALE_PREVIEW', data: { rows: [{ class: 'auto' }] } },
    });
    const tooLong = await submit(user, long);
    expect(tooLong.json()).toMatchObject({
      error: {
        code: 'STALE_PREVIEW',
        data: { rows: [{ class: 'blocked', reasons: [{ code: 'RULE_MAX_DURATION' }] }] },
      },
    });
    // With a fresh preview the request goes through, approved at once.
    const again = await book(user.client, [
      { roomId: id, day: '2026-12-10', start: 480, end: 570 },
    ]);
    expect(again).toMatchObject({ approved: 1, pending: 0 });
  });
});

describe('reviewers racing', () => {
  it('approves requests concurrently, in any order, without deadlocks or double approvals', async () => {
    const id = await w.room();
    const [m1, m2] = [await signIn(t, { grants: [id] }), await signIn(t, { grants: [id] })];
    const applicants = await people(8);
    const slots = ['2026-12-14', '2026-12-15'].flatMap((day) =>
      [480, 570, 840, 930].map((start) => ({ roomId: id, day, start, end: start + 90 })),
    );
    const ids = (
      await Promise.all(applicants.map((a, i) => book(a.client, [slots[i] as never])))
    ).map((b) => b.bookingIds[0] as string);
    const settled = noDeadlocks();

    // Disjoint halves at the same time: both go through (one room, no false conflicts).
    const [left, right] = await Promise.all([
      decide(m1.client, 'approve', ids.slice(0, 2).reverse()),
      decide(m2.client, 'approve', ids.slice(2, 4).reverse()),
    ]);
    expect(left.succeeded + right.succeeded).toBe(4);

    // The same set in opposite orders: each booking is approved exactly once.
    const rest = ids.slice(4);
    const [a, b] = await Promise.all([
      decide(m1.client, 'approve', rest),
      decide(m2.client, 'approve', [...rest].reverse()),
    ]);
    expect(a.succeeded + b.succeeded).toBe(4);
    const failures = [...a.results, ...b.results].filter((r) => !r.ok).map((r) => r.code);
    expect(failures).toEqual(Array.from({ length: 4 }, () => 'ALREADY_DECIDED'));
    expect(await count(sql`room_id = ${id} and status = 'approved'`)).toBe(8);
    const audits = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from audit_log
      where action = 'booking.approve' and target_id = any(${sql.param(ids)}::text[])`);
    expect(audits?.n).toBe(8);
    settled();
  });

  it('refuses a decision whose reviewer lost the room while it waited for the lock', async () => {
    const id = await w.room();
    const manager = await signIn(t, { grants: [id] });
    const applicant = await signIn(t);
    const { bookingIds } = await book(applicant.client, [
      { roomId: id, day: '2026-12-16', start: 480, end: 570 },
    ]);
    const holder = await t.ctx.db.pool.connect();
    try {
      // An administrator is taking the grant away: the room stays locked until that commits.
      await holder.query('begin');
      await holder.query('select id from rooms where id = $1 for no key update', [id]);
      await holder.query('delete from room_grants where room_id = $1 and user_id = $2', [
        id,
        manager.userId,
      ]);
      const waiting = decide(manager.client, 'approve', bookingIds);
      await lockWaiter();
      await holder.query('commit');
      expect((await waiting).results).toEqual([
        { id: bookingIds[0], ok: false, code: 'FORBIDDEN' },
      ]);
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    expect(await count(sql`id = ${bookingIds[0]} and status = 'pending'`)).toBe(1);
  });
});

describe('administrators and applicants racing', () => {
  it('locks rooms in one order for schedule changes and multi-room submissions', async () => {
    const rooms = [await w.room(), await w.room(), await w.room(), await w.room()];
    const applicants = await people(6);
    const days = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];
    const settled = noDeadlocks();
    for (const day of days) {
      // Rows listed against the id order, rooms in the change listed another way.
      const rows = [...rooms].reverse().map((roomId) => ({ roomId, day, start: 480, end: 570 }));
      const previews = await Promise.all(applicants.map((a) => preview(a.client, rows)));
      const body = {
        roomIds: shuffle(rooms),
        op: { kind: 'exception', days: [day], slots: [] },
        approvedPolicy: 'revoke',
        note: '电力检修',
      };
      const planned = await w.school.client.post(`${API}/admin/schedule/plan`, body);
      expect(planned.statusCode, planned.body).toBe(200);
      const { token } = planned.json<SchedulePlan>();
      const [applied, ...submitted] = await Promise.all([
        w.school.client.post(`${API}/admin/schedule/apply`, { ...body, token }),
        ...applicants.map((a, i) => submit(a, previews[i] as never)),
      ]);
      expect(applied?.statusCode, applied?.body).toBe(200);
      for (const s of submitted) {
        // Before the change: accepted, then rejected by it. After: the day is closed.
        if (s.statusCode !== 200) expect(errorCode(s)).toBe('STALE_PREVIEW');
      }
      // Nothing is left waiting on a closed day.
      expect(
        await count(
          sql`room_id = any(${sql.param(rooms)}::uuid[]) and day = ${day} and status = 'pending'`,
        ),
      ).toBe(0);
    }
    settled();
  });

  it('answers 503 BUSY when a lock wait times out; the same request then succeeds', async () => {
    const id = await w.room();
    const user = await signIn(t);
    const p = await preview(user.client, [{ roomId: id, day: '2026-12-10', start: 840, end: 930 }]);
    const body = submitBody(p);
    const holder = await t.ctx.db.pool.connect();
    try {
      // A long administrative change holds the room.
      await holder.query('begin');
      await holder.query('select id from rooms where id = $1 for update', [id]);
      const busy = await user.client.post(`${API}/bookings`, body);
      expect(busy.statusCode).toBe(503);
      expect(errorCode(busy)).toBe('BUSY');
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    const ok = await user.client.post(`${API}/bookings`, body);
    expect(ok.statusCode, ok.body).toBe(200);
    const replay = await user.client.post(`${API}/bookings`, body);
    expect(replay.json()).toEqual(ok.json());
    const batches = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from booking_batches where user_id = ${user.userId}`);
    expect(batches?.n).toBe(1);
  });
});

describe('restrictions over time', () => {
  it('leaves a restriction that was served alone when one of its no-shows is excused', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const user = await signIn(t);
    const ids: string[] = [];
    for (const day of ['2026-12-15', '2026-12-16', '2026-12-17']) {
      const batch = await book(user.client, [{ roomId: room, day, start: 480, end: 570 }]);
      expect((await decide(w.school.client, 'approve', batch.bookingIds)).succeeded).toBe(1);
      ids.push(batch.bookingIds[0] as string);
    }
    await t.tdb.setClock('2026-12-17T00:15:00Z');
    expect(await scanNoShows(t.ctx)).toMatchObject({ noShows: 3, restricted: 1 });
    const record = async () =>
      (await user.client.get(`${API}/me/attendance`)).json<AttendanceRecord>();
    expect((await record()).restrictedUntil).toBe('2026-12-24T00:15:00.000Z');

    // Served in full; the excuse comes later.
    await t.tdb.setClock('2026-12-28T02:00:00Z');
    const fix = await w.school.client.post(`${API}/admin/bookings/attendance`, {
      ids: [ids[0]],
      attendance: 'excused',
      note: '补交了病假条',
    });
    expect(fix.json<ItemResults>().succeeded).toBe(1);
    const after = await record();
    expect(after).toMatchObject({ restrictedUntil: null, counting: 0 });
    expect(after.restrictions).toMatchObject([{ source: 'auto', active: false, lifted: null }]);
    // The other two no-shows were paid for by the restriction and do not count again.
    expect(after.strikes.map((s) => [s.day, s.counted, s.voided])).toEqual([
      ['2026-12-17', true, false],
      ['2026-12-16', true, false],
      ['2026-12-15', false, true],
    ]);
    const types = (await notificationsOf(t, user.userId)).map((n) => n.type);
    expect(types.at(-1)).toBe('attendance_corrected');
    expect(types).not.toContain('restriction_lifted');
  });
});

describe('permissions and rooms changing while a change waits', () => {
  /**
   * Runs `change` while another transaction, begun by `hold`, keeps a row it needs locked;
   * that transaction commits once `change` waits for the row.
   */
  async function whileHeld<T>(
    hold: (holder: PoolClient) => Promise<unknown>,
    change: () => Promise<T>,
    whileWaiting?: () => Promise<void>,
  ): Promise<T> {
    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      await hold(holder);
      const waiting = change();
      try {
        await lockWaiter();
        await whileWaiting?.();
      } finally {
        await holder.query('commit');
      }
      return await waiting;
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  }

  it('keeps a checked-in booking that starts while room deactivation waits for it', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const applicant = await signIn(t);
    const [booking] = (
      await book(applicant.client, [{ roomId: room, day: '2026-12-18', start: 480, end: 570 }])
    ).bookingIds as [string];
    expect((await decide(w.school.client, 'approve', [booking])).succeeded).toBe(1);
    await t.tdb.setClock('2026-12-17T23:59:59Z');
    expect((await applicant.client.post(`${API}/bookings/${booking}/checkin`, {})).statusCode).toBe(
      200,
    );

    const path = `${API}/admin/rooms/${room}`;
    const current = (await w.school.client.get(path)).json<AdminRoomDetail>();
    const result = await whileHeld(
      (holder) =>
        holder.query('select id from bookings where id = $1 for no key update', [booking]),
      () =>
        w.school.client.put(path, editOf(current, { enabled: false, approvedPolicy: 'revoke' })),
      () => t.tdb.setClock('2026-12-18T00:00:00Z'),
    );
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ impact: { revoked: 0 } });
    expect(
      await t.ctx.db.one(sql`select status, attendance from bookings where id = ${booking}`),
    ).toEqual({ status: 'approved', attendance: 'checked_in' });
  });

  /** Holds a booking, as a check-in would, while every role of `userId` is taken away. */
  const revokingRoles = (bookingId: string, userId: string) => async (holder: PoolClient) => {
    await holder.query('select id from bookings where id = $1 for no key update', [bookingId]);
    await holder.query('delete from admin_roles where user_id = $1', [userId]);
  };

  /** Holds a booking while the account of `userId` is disabled. */
  const disabling = (bookingId: string, userId: string) => async (holder: PoolClient) => {
    await holder.query('select id from bookings where id = $1 for no key update', [bookingId]);
    await holder.query('update users set enabled = false where id = $1', [userId]);
  };

  /** Holds `lockSql`'s row while the room moves to another department. */
  const movingRoom =
    (lockSql: string, lockedId: string, roomId: string, departmentId: string) =>
    async (holder: PoolClient) => {
      await holder.query(lockSql, [lockedId]);
      await holder.query('update rooms set department_id = $1 where id = $2', [
        departmentId,
        roomId,
      ]);
    };

  const audits = (action: string, targetId: string) =>
    t.ctx.db.query<{ department_id: string | null }>(sql`
      select department_id from audit_log where action = ${action} and target_id = ${targetId}`);

  const departmentAdmin = () => signIn(t, { adminOf: [w.catalog.departmentId] });
  /** The raw activity log for `action` as `who` may read it. */
  async function logOf(who: SignedIn, action: string): Promise<string> {
    const res = await who.client.get(`${API}/admin/audit?action=${action}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.body;
  }

  it.each([
    ['lost their role', revokingRoles],
    ['had their account disabled', disabling],
  ])('refuses a decision whose reviewer %s while it waited for the booking', async (_, hold) => {
    const id = await w.room();
    const admin = await departmentAdmin();
    const applicant = await signIn(t);
    const [booking] = (
      await book(applicant.client, [{ roomId: id, day: '2026-12-16', start: 480, end: 570 }])
    ).bookingIds as [string];

    const decided = await whileHeld(hold(booking, admin.userId), () =>
      decide(admin.client, 'approve', [booking]),
    );
    expect(decided.results).toEqual([{ id: booking, ok: false, code: 'FORBIDDEN' }]);
    expect(await statusOf(t, booking)).toMatchObject({ status: 'pending' });
    expect(await audits('booking.approve', booking)).toEqual([]);
  });

  it('rolls back an approval whose reviewer lost their role while it rejected a rival', async () => {
    const id = await w.room();
    const admin = await departmentAdmin();
    const [first, second] = (await people(2)) as [SignedIn, SignedIn];
    const slot = { roomId: id, day: '2026-12-17', start: 480, end: 570 };
    const [approving] = (await book(first.client, [slot])).bookingIds as [string];
    const [rival] = (await book(second.client, [slot])).bookingIds as [string];

    // Approving the first request rejects the overlapping one, which is held.
    const res = await whileHeld(revokingRoles(rival, admin.userId), () =>
      admin.client.post(`${API}/admin/bookings/decide`, { action: 'approve', ids: [approving] }),
    );
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe('FORBIDDEN');
    expect(await statusOf(t, approving)).toMatchObject({ status: 'pending' });
    expect(await statusOf(t, rival)).toMatchObject({ status: 'pending' });
    expect(await audits('booking.approve', approving)).toEqual([]);
  });

  it.each([
    [
      'disabling the room',
      async (admin: SignedIn, room: string) => {
        const current = await admin.client.get(`${API}/admin/rooms/${room}`);
        return admin.client.put(
          `${API}/admin/rooms/${room}`,
          editOf(current.json<AdminRoomDetail>(), { enabled: false, approvedPolicy: 'revoke' }),
        );
      },
    ],
    [
      'switching it to automatic approval',
      (admin: SignedIn, room: string) =>
        admin.client.post(`${API}/admin/rooms/rules`, {
          roomIds: [room],
          rules: { approvalMode: 'auto' },
        }),
    ],
    [
      'closing the day',
      async (admin: SignedIn, room: string) => {
        const body = {
          roomIds: [room],
          op: { kind: 'exception', days: ['2026-12-18'], slots: [] },
          approvedPolicy: 'revoke',
          note: '设备检修',
        };
        const planned = await admin.client.post(`${API}/admin/schedule/plan`, body);
        expect(planned.statusCode, planned.body).toBe(200);
        const { token } = planned.json<SchedulePlan>();
        return admin.client.post(`${API}/admin/schedule/apply`, { ...body, token });
      },
    ],
  ])(
    'rolls back %s when the administrator lost their role while it settled a request',
    async (_, change) => {
      const room = await w.room();
      const admin = await departmentAdmin();
      const applicant = await signIn(t);
      const [booking] = (
        await book(applicant.client, [{ roomId: room, day: '2026-12-18', start: 480, end: 570 }])
      ).bookingIds as [string];
      const revision = async () =>
        (await w.school.client.get(`${API}/admin/rooms/${room}`)).json<AdminRoomDetail>().revision;
      const before = await revision();

      const res = await whileHeld(revokingRoles(booking, admin.userId), () => change(admin, room));
      expect(errorCode(res)).toBe('FORBIDDEN');
      expect(await statusOf(t, booking)).toMatchObject({ status: 'pending' });
      expect(await revision()).toBe(before);
    },
  );

  it('files a moderation under the department the room has moved to', async () => {
    const other = (await seedCatalog(t.ctx.db)).departmentId;
    const room = await w.room();
    const author = await signIn(t);
    const [booking] = (
      await book(author.client, [{ roomId: room, day: '2026-12-08', start: 480, end: 570 }])
    ).bookingIds as [string];
    await decide(w.school.client, 'approve', [booking]);
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const reviewed = await author.client.put(`${API}/bookings/${booking}/review`, { score: 1 });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const formerAdmin = await departmentAdmin();

    const res = await whileHeld(
      movingRoom(
        'select booking_id from reviews where booking_id = $1 for no key update',
        booking,
        room,
        other,
      ),
      () =>
        w.school.client.post(`${API}/admin/reviews/${booking}/moderate`, {
          hidden: true,
          note: '内部备注',
        }),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(await audits('review.hide', booking)).toEqual([{ department_id: other }]);
    // The entry and its note show to the room's new department, no longer to its former one.
    const newAdmin = await signIn(t, { adminOf: [other] });
    expect(await logOf(newAdmin, 'review.hide')).toContain('内部备注');
    const formerLog = await logOf(formerAdmin, 'review.hide');
    expect(formerLog).not.toContain(booking);
    expect(formerLog).not.toContain('内部备注');
  });

  it('files an attendance correction under the department the room has moved to', async () => {
    const other = (await seedCatalog(t.ctx.db)).departmentId;
    const room = await w.room({ checkin: { mode: 'app' } });
    const applicant = await signIn(t);
    const [booking] = (
      await book(applicant.client, [{ roomId: room, day: '2026-12-08', start: 480, end: 570 }])
    ).bookingIds as [string];
    await decide(w.school.client, 'approve', [booking]);
    await t.tdb.setClock('2026-12-08T00:05:00Z');
    const formerAdmin = await departmentAdmin();

    const res = await whileHeld(
      movingRoom('select id from bookings where id = $1 for no key update', booking, room, other),
      () =>
        w.school.client.post(`${API}/admin/bookings/attendance`, {
          ids: [booking],
          attendance: 'excused',
          note: '提前请过假',
        }),
    );
    expect(res.json<ItemResults>().succeeded).toBe(1);
    expect(await audits('attendance.correct', booking)).toEqual([{ department_id: other }]);
    // The entry and its reason show to the room's new department, no longer to its former one.
    const newAdmin = await signIn(t, { adminOf: [other] });
    expect(await logOf(newAdmin, 'attendance.correct')).toContain('提前请过假');
    const formerLog = await logOf(formerAdmin, 'attendance.correct');
    expect(formerLog).not.toContain(booking);
    expect(formerLog).not.toContain('提前请过假');
  });

  it.each(['moderation', 'correction'])(
    'holds the room until the %s audit is written',
    async (kind) => {
      const room = await w.room({ checkin: { mode: 'app' } });
      const applicant = await signIn(t);
      const [booking] = (
        await book(applicant.client, [{ roomId: room, day: '2026-12-08', start: 480, end: 570 }])
      ).bookingIds as [string];
      await decide(w.school.client, 'approve', [booking]);
      await t.tdb.setClock('2026-12-08T03:00:00Z');
      if (kind === 'moderation') {
        const review = await applicant.client.put(`${API}/bookings/${booking}/review`, {
          score: 2,
        });
        expect(review.statusCode, review.body).toBe(200);
      }

      const res = await whileHeld(
        (holder) => holder.query('lock table audit_log in share mode'),
        () =>
          kind === 'moderation'
            ? w.school.client.post(`${API}/admin/reviews/${booking}/moderate`, {
                hidden: true,
                note: '待核查',
              })
            : w.school.client.post(`${API}/admin/bookings/attendance`, {
                ids: [booking],
                attendance: 'excused',
                note: '已请假',
              }),
        async () => {
          // A transfer needs this row lock. NOWAIT distinguishes a conflict from a later transfer.
          await expect(
            t.ctx.db.pool.query('select id from rooms where id = $1 for no key update nowait', [
              room,
            ]),
          ).rejects.toMatchObject({ code: '55P03' });
        },
      );
      expect(res.statusCode, res.body).toBe(200);
    },
  );

  it('turns down a booking that bypassed rules once its maker no longer manages the room', async () => {
    const room = await w.room({ rules: { departmentOnly: true } });
    const member = await signIn(t, { departmentId: w.catalog.departmentId });
    const slot = { roomId: room, day: '2026-12-21', start: 480, end: 570 };
    const [rival] = (await book(member.client, [slot])).bookingIds as [string];
    // Approved at once from now on, so a request for the same time displaces the member's.
    await t.ctx.db.query(sql`update rooms set approval_mode = 'auto' where id = ${room}`);
    const manager = await signIn(t, { grants: [room] });
    const p = await preview(manager.client, [slot]);
    expect(p.rows[0]).toMatchObject({
      class: 'auto',
      bypassed: [{ code: 'RULE_DEPARTMENT_ONLY' }],
    });

    const res = await whileHeld(
      async (holder) => {
        await holder.query('select id from bookings where id = $1 for no key update', [rival]);
        await holder.query('delete from room_grants where user_id = $1', [manager.userId]);
      },
      () => submit(manager, p),
    );
    expect(errorCode(res)).toBe('STALE_PREVIEW');
    // The reply shows the session as it stands now: closed to people outside the department.
    expect(res.json<{ error: { data: PreviewResponse } }>().error.data.rows[0]).toMatchObject({
      class: 'blocked',
      reasons: [{ code: 'RULE_DEPARTMENT_ONLY' }],
    });
    expect(await statusOf(t, rival)).toMatchObject({ status: 'pending' });
    expect(await count(sql`user_id = ${manager.userId}`)).toBe(0);
  });

  describe('changes for administrators only', () => {
    type Response = Awaited<ReturnType<SignedIn['client']['post']>>;
    interface Change {
      /** Locked by another transaction, which commits once the change waits for it. */
      lock: [string, unknown[]];
      change: () => Promise<Response>;
      /** Asserts that the change left no trace. */
      unchanged: () => Promise<void>;
    }

    const unique = () =>
      randomToken(6)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, 'x');
    const department = () =>
      ['select id from departments where id = $1 for update', [w.catalog.departmentId]] as [
        string,
        unknown[],
      ];
    const countOf = async (query: ReturnType<typeof sql>) =>
      (await t.ctx.db.one<{ n: number }>(query))?.n;

    function importing(who: SignedIn, kind: 'users' | 'rooms', rows: string[][], token = '') {
      const file = Buffer.from(rows.map((r) => r.join(',')).join('\r\n'), 'utf8');
      const body = multipart('text/csv', file, `${kind}.csv`);
      const step = token ? `apply?token=${encodeURIComponent(token)}` : 'preview';
      return who.client.post(`${API}/admin/import/${kind}/${step}`, body.payload, body.headers);
    }
    async function previewed(who: SignedIn, kind: 'users' | 'rooms', rows: string[][]) {
      const res = await importing(who, kind, rows);
      expect(res.statusCode, res.body).toBe(200);
      const token = res.json<ImportPreview>().token;
      if (!token) throw new Error(`import preview has problems: ${res.body}`);
      return () => importing(who, kind, rows, token);
    }

    it.each(['unchanged', 'mixed'])('rechecks the unchanged room in a %s import', async (kind) => {
      const other = (await seedCatalog(t.ctx.db)).departmentId;
      const actor = await signIn(t, { adminOf: [w.catalog.departmentId, other] });
      const code = `IMP-${unique()}`;
      await w.room({ code, departmentId: other, name: '原名' });
      const rows = [
        ['code', 'name'],
        [code, '原名'],
      ];
      const retained = `KEPT-${unique()}`;
      if (kind === 'mixed') {
        await w.room({ code: retained, name: '原名' });
        rows.push([retained, '新名']);
      }
      const apply = await previewed(actor, 'rooms', rows);
      const res = await whileHeld(async (holder) => {
        await holder.query('lock table audit_log in share mode');
        await holder.query('delete from admin_roles where user_id = $1 and department_id = $2', [
          actor.userId,
          other,
        ]);
      }, apply);
      expect(res.statusCode, res.body).toBe(403);
      expect(errorCode(res)).toBe('FORBIDDEN');
      expect(
        await countOf(
          sql`select count(*)::int as n from audit_log where actor_id = ${actor.userId} and action = 'import.rooms'`,
        ),
      ).toBe(0);
      if (kind === 'mixed') {
        expect(await t.ctx.db.one(sql`select name from rooms where code = ${retained}`)).toEqual({
          name: '原名',
        });
      }
    });

    const cases: [string, 'school' | 'department', (actor: SignedIn) => Promise<Change>][] = [
      [
        'saving the system settings',
        'school',
        async (actor) => {
          const read = async () =>
            (await w.school.client.get(`${API}/admin/settings`)).json<SettingsResponse>().noShow;
          const before = await read();
          return {
            // Takes the row if it exists and creates it otherwise, with the value it has.
            lock: [
              `insert into settings (key, value) values ('noShow', $1::jsonb)
               on conflict (key) do update set value = settings.value`,
              [JSON.stringify(before)],
            ],
            change: () =>
              actor.client.put(`${API}/admin/settings`, {
                noShow: { threshold: before.threshold + 1 },
              }),
            unchanged: async () => expect(await read()).toEqual(before),
          };
        },
      ],
      [
        'sending failed e-mail again',
        'school',
        async (actor) => {
          const digest = uuidv7();
          await t.ctx.db.query(sql`
            insert into email_outbox (id, user_id, status, send_after)
            values (${digest}, ${actor.userId}, 'failed', app_now())`);
          return {
            lock: ['select id from email_outbox where id = $1 for update', [digest]],
            change: () => actor.client.post(`${API}/admin/system/mail/retry`, { ids: [digest] }),
            unchanged: async () =>
              expect(
                await t.ctx.db.one(sql`select status from email_outbox where id = ${digest}`),
              ).toEqual({ status: 'failed' }),
          };
        },
      ],
      [
        'renaming a catalog entry',
        'school',
        async (actor) => {
          const code = `tag-${unique()}`;
          const created = await w.school.client.post(`${API}/admin/catalog/tags`, {
            code,
            name: '原名',
          });
          expect(created.statusCode, created.body).toBe(200);
          const { id } = created.json<{ id: string }>();
          return {
            lock: ['select id from tags where id = $1 for no key update', [id]],
            change: () =>
              actor.client.put(`${API}/admin/catalog/tags/${id}`, { code, name: '新名' }),
            unchanged: async () =>
              expect(await t.ctx.db.one(sql`select name from tags where id = ${id}`)).toEqual({
                name: '原名',
              }),
          };
        },
      ],
      [
        'importing people',
        'school',
        async (actor) => {
          const person = await signIn(t, { name: '原名' });
          const apply = await previewed(actor, 'users', [
            ['username', 'name'],
            [person.username, '导入的新名字'],
          ]);
          return {
            lock: ['select id from users where id = $1 for no key update', [person.userId]],
            change: apply,
            unchanged: async () =>
              expect(
                await t.ctx.db.one(sql`select name from users where id = ${person.userId}`),
              ).toEqual({ name: '原名' }),
          };
        },
      ],
      [
        'importing rooms',
        'department',
        async (actor) => {
          const codes = await t.ctx.db.one<{ campus: string; building: string; dept: string }>(sql`
            select (select code from campuses where id = ${w.catalog.campusId}) as campus,
                   (select code from buildings where id = ${w.catalog.buildingId}) as building,
                   (select code from departments where id = ${w.catalog.departmentId}) as dept`);
          const template = `导入模板-${unique()}`;
          const created = await w.school.client.post(`${API}/admin/templates`, {
            name: template,
            weekly: WEEKDAYS,
          });
          expect(created.statusCode, created.body).toBe(200);
          const code = `IMP-${unique()}`;
          const apply = await previewed(actor, 'rooms', [
            ['code', 'name', 'campus', 'building', 'department', 'capacity', 'template'],
            [
              code,
              '导入的房间',
              codes?.campus ?? '',
              codes?.building ?? '',
              codes?.dept ?? '',
              '20',
              template,
            ],
          ]);
          return {
            // Adding the room waits for its department (the foreign key).
            lock: department(),
            change: apply,
            unchanged: async () =>
              expect(
                await countOf(sql`select count(*)::int as n from rooms where code = ${code}`),
              ).toBe(0),
          };
        },
      ],
      [
        'adding a room',
        'department',
        async (actor) => {
          const code = `NEW-${unique()}`;
          return {
            lock: department(),
            change: () =>
              actor.client.post(`${API}/admin/rooms`, {
                code,
                name: '新房间',
                campusId: w.catalog.campusId,
                buildingId: w.catalog.buildingId,
                departmentId: w.catalog.departmentId,
                capacity: 10,
                templateId: w.templateId,
              }),
            unchanged: async () =>
              expect(
                await countOf(sql`select count(*)::int as n from rooms where code = ${code}`),
              ).toBe(0),
          };
        },
      ],
      [
        'issuing a new check-in code for the room',
        'department',
        async (actor) => {
          const room = await w.room();
          const token = async () =>
            t.ctx.db.one<{ qr_token: string }>(sql`select qr_token from rooms where id = ${room}`);
          const before = await token();
          return {
            // A request saved for the room holds it this way until it commits; the new code
            // (a unique value) has to wait for that, the lock on the room itself does not.
            lock: ['select id from rooms where id = $1 for key share', [room]],
            change: () => actor.client.post(`${API}/admin/rooms/${room}/qr/rotate`),
            unchanged: async () => expect(await token()).toEqual(before),
          };
        },
      ],
      [
        'adding a template for the department',
        'department',
        async (actor) => {
          const name = `院系模板-${unique()}`;
          return {
            lock: department(),
            change: () =>
              actor.client.post(`${API}/admin/templates`, {
                name,
                departmentId: w.catalog.departmentId,
                weekly: WEEKDAYS,
              }),
            unchanged: async () =>
              expect(
                await countOf(
                  sql`select count(*)::int as n from time_templates where name = ${name}`,
                ),
              ).toBe(0),
          };
        },
      ],
      [
        "archiving the department's template",
        'department',
        async (actor) => {
          const created = await w.school.client.post(`${API}/admin/templates`, {
            name: `待归档-${unique()}`,
            departmentId: w.catalog.departmentId,
            weekly: WEEKDAYS,
          });
          expect(created.statusCode, created.body).toBe(200);
          const { id } = created.json<{ id: string }>();
          return {
            lock: ['select id from time_templates where family_id = $1 for no key update', [id]],
            change: () =>
              actor.client.post(`${API}/admin/templates/${id}/archive`, { archived: true }),
            unchanged: async () =>
              expect(
                await countOf(sql`
                  select count(*)::int as n from time_templates
                  where family_id = ${id} and archived_at is not null`),
              ).toBe(0),
          };
        },
      ],
      [
        'adding a person',
        'school',
        async (actor) => {
          const username = `new.${unique()}`;
          return {
            lock: department(),
            change: () =>
              actor.client.post(`${API}/admin/users`, {
                username,
                name: '新同事',
                departmentId: w.catalog.departmentId,
              }),
            unchanged: async () =>
              expect(
                await countOf(
                  sql`select count(*)::int as n from users where username = ${username}`,
                ),
              ).toBe(0),
          };
        },
      ],
      [
        'restricting a person',
        'school',
        async (actor) => {
          const person = await signIn(t);
          return {
            lock: ['select id from users where id = $1 for no key update', [person.userId]],
            change: () =>
              actor.client.post(`${API}/admin/restrictions`, {
                userId: person.userId,
                days: 3,
                note: '违规转借房间',
              }),
            unchanged: async () =>
              expect(
                await countOf(sql`
                  select count(*)::int as n from booking_restrictions
                  where user_id = ${person.userId}`),
              ).toBe(0),
          };
        },
      ],
      [
        'lifting a restriction',
        'school',
        async (actor) => {
          const person = await signIn(t);
          const restricted = await w.school.client.post(`${API}/admin/restrictions`, {
            userId: person.userId,
            days: 3,
            note: '违规转借房间',
          });
          expect(restricted.statusCode, restricted.body).toBe(200);
          const { id } = restricted.json<{ id: string }>();
          return {
            lock: ['select id from users where id = $1 for no key update', [person.userId]],
            change: () =>
              actor.client.post(`${API}/admin/restrictions/${id}/lift`, { note: '核实后撤销' }),
            unchanged: async () =>
              expect(
                await t.ctx.db.one(
                  sql`select lifted_at from booking_restrictions where id = ${id}`,
                ),
              ).toEqual({ lifted_at: null }),
          };
        },
      ],
    ];

    it.each(cases)(
      'rolls back %s when its maker lost their role meanwhile',
      async (_, level, prepare) => {
        const actor =
          level === 'school' ? await signIn(t, { schoolAdmin: true }) : await departmentAdmin();
        const { lock, change, unchanged } = await prepare(actor);

        const res = await whileHeld(async (holder) => {
          await holder.query(lock[0], lock[1]);
          await holder.query('delete from admin_roles where user_id = $1', [actor.userId]);
        }, change);
        expect(res.statusCode, res.body).toBe(403);
        expect(errorCode(res)).toBe('FORBIDDEN');
        await unchanged();
        const actions = await t.ctx.db.query<{ action: string }>(sql`
          select action from audit_log where actor_id = ${actor.userId} and action not like 'auth.%'`);
        expect(actions).toEqual([]);
      },
    );
  });
});
