import type { BatchResult, BookingOut, BookingPage, ItemResults } from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import { API, errorCode, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { insertBooking, seedBatch } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  newKey,
  notificationsOf,
  NOW,
  preview,
  statusOf,
  submitBody,
  type World,
} from './support/world.ts';

let t: TestApp;
let w: World;
let user: SignedIn;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
  user = await signIn(t, { name: '赵六' });
});
afterEach(async () => {
  await t.tdb.setClock(NOW);
});
afterAll(async () => {
  await t.close();
});

const DEAD = '00000000-0000-7000-8000-00000000dead';

async function approvalRequests(userId: string, bookingId: string) {
  return t.ctx.db.query<{ count: number }>(sql`
    select (payload->>'count')::int as count from notifications
    where user_id = ${userId} and type = 'approval_requested'
      and payload->'items' @> ${JSON.stringify([{ bookingId }])}::jsonb`);
}

describe('booking submission', () => {
  it('previews row by row and submits the bookable rows for approval', async () => {
    const id = await w.room();
    const manager = await signIn(t, { grants: [id] });
    const p = await preview(user.client, [
      { roomId: id, day: '2026-12-08', start: 570, end: 660 },
      { roomId: id, day: '2026-12-08', start: 480, end: 570 },
      { roomId: id, day: '2026-12-13', start: 480, end: 570 },
    ]);
    // Touching rows merge; Sunday is closed.
    expect(p.summary).toEqual({ total: 2, blocked: 1, pending: 1, auto: 0 });
    expect(
      p.rows.map((r) => [r.day, r.start, r.end, r.class, r.reasons.map((x) => x.code)]),
    ).toEqual([
      ['2026-12-08', 480, 660, 'pending', []],
      ['2026-12-13', 480, 570, 'blocked', ['DAY_CLOSED']],
    ]);

    const refused = await user.client.post(`${API}/bookings`, submitBody(p));
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: { code: 'CONFLICTS_UNRESOLVED', data: { summary: { blocked: 1, pending: 1 } } },
    });
    const res = await user.client.post(
      `${API}/bookings`,
      submitBody(p, { onlyAvailable: true, purpose: '论文答辩彩排' }),
    );
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json<BatchResult>();
    expect(result).toMatchObject({ approved: 0, pending: 1 });
    expect(result.bookingIds).toHaveLength(1);

    const mine = (await user.client.get(`${API}/bookings/mine`)).json<BookingPage>();
    expect(mine.total).toBe(1);
    expect(mine.items[0]).toMatchObject({
      id: result.bookingIds[0],
      batchId: result.batchId,
      status: 'pending',
      day: '2026-12-08',
      start: 480,
      end: 660,
      startsAt: '2026-12-08T00:00:00.000Z',
      endsAt: '2026-12-08T03:00:00.000Z',
      purpose: '论文答辩彩排',
      attendees: 5,
      outcome: { reason: null, note: null, decidedAt: null },
      checkin: { mode: 'none', opensAt: null, closesAt: null, attendance: null, checkedInAt: null },
      review: null,
      applicant: { id: user.userId, name: '赵六', username: user.username },
    });

    // The room's manager is asked to review it; school administrators are not.
    const bookingId = result.bookingIds[0] as string;
    expect(await approvalRequests(manager.userId, bookingId)).toEqual([{ count: 1 }]);
    expect(await approvalRequests(w.school.userId, bookingId)).toEqual([]);
    const audit = await t.ctx.db.query<{ data: Record<string, unknown> }>(sql`
      select data from audit_log where action = 'booking.submit' and target_id = ${result.batchId}`);
    expect(audit.map((a) => a.data)).toEqual([{ count: 1, approved: 0, overridden: false }]);
  });

  it('asks the next reviewers up when the applicant is the only one at a tier', async () => {
    const id = await w.room();
    const manager = await signIn(t, { grants: [id] });
    const request = async (day: string) =>
      (await book(manager.client, [{ roomId: id, day, start: 840, end: 930 }]))
        .bookingIds[0] as string;

    // The room's only manager applies and the department has no administrator: the school's.
    const first = await request('2026-12-08');
    expect(await approvalRequests(manager.userId, first)).toEqual([]);
    expect(await approvalRequests(w.school.userId, first)).toEqual([{ count: 1 }]);

    const admin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    try {
      const second = await request('2026-12-09');
      expect(await approvalRequests(admin.userId, second)).toEqual([{ count: 1 }]);
      expect(await approvalRequests(w.school.userId, second)).toEqual([]);

      // Another manager of the room is asked before anyone further up.
      const colleague = await signIn(t, { grants: [id] });
      const third = await request('2026-12-10');
      expect(await approvalRequests(colleague.userId, third)).toEqual([{ count: 1 }]);
      expect(await approvalRequests(manager.userId, third)).toEqual([]);
      expect(await approvalRequests(admin.userId, third)).toEqual([]);
    } finally {
      await t.ctx.db.query(sql`delete from admin_roles where user_id = ${admin.userId}`);
    }
  });

  it('asks again when the outcome of a row changed since the preview', async () => {
    const id = await w.room();
    const [other, third] = [await signIn(t), await signIn(t)];
    const row = { roomId: id, day: '2026-12-09', start: 480, end: 570 };
    const p = await preview(user.client, [row]);
    // Another waiting request does not change my outcome.
    const theirs = await book(other.client, [row]);
    const mine = await user.client.post(`${API}/bookings`, submitBody(p));
    expect(mine.statusCode, mine.body).toBe(200);

    const p3 = await preview(third.client, [row]);
    expect(p3.rows[0]).toMatchObject({ class: 'pending', competing: 2 });
    await decide(w.school.client, 'approve', theirs.bookingIds);
    const stale = await third.client.post(`${API}/bookings`, submitBody(p3));
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: {
        code: 'STALE_PREVIEW',
        data: {
          summary: { total: 1, blocked: 1 },
          rows: [{ class: 'blocked', reasons: [{ code: 'CONFLICT_APPROVED' }] }],
        },
      },
    });
    // My request lost to the approval.
    expect(await statusOf(t, mine.json<BatchResult>().bookingIds[0] as string)).toMatchObject({
      status: 'rejected',
      reason: 'superseded',
    });

    const fresh = await preview(third.client, [{ ...row, day: '2026-12-10' }]);
    const tampered = submitBody(fresh);
    (tampered.rows[0] as { stamp: string }).stamp = 'forged';
    expect(errorCode(await third.client.post(`${API}/bookings`, tampered))).toBe('STALE_PREVIEW');
    const allBlocked = await preview(third.client, [row]);
    const none = await third.client.post(
      `${API}/bookings`,
      submitBody(allBlocked, { onlyAvailable: true }),
    );
    expect(errorCode(none)).toBe('NO_BOOKABLE_ROWS');
  });

  it('replays retries with the same idempotency key', async () => {
    const id = await w.room();
    const body = submitBody(
      await preview(user.client, [{ roomId: id, day: '2026-12-10', start: 840, end: 930 }]),
    );
    const first = await user.client.post(`${API}/bookings`, body);
    expect(first.statusCode, first.body).toBe(200);
    const again = await user.client.post(`${API}/bookings`, body);
    expect(again.json()).toEqual(first.json());
    const changed = await user.client.post(`${API}/bookings`, { ...body, purpose: '另一个用途' });
    expect(changed.statusCode).toBe(422);
    expect(errorCode(changed)).toBe('IDEMPOTENCY_MISMATCH');

    // Concurrent duplicates create one batch.
    const body2 = submitBody(
      await preview(user.client, [{ roomId: id, day: '2026-12-11', start: 840, end: 930 }]),
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () => user.client.post(`${API}/bookings`, body2)),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(results.map((r) => r.json<BatchResult>().batchId)).size).toBe(1);
    const rows = await t.ctx.db.query(sql`
      select id from bookings where room_id = ${id} and day = '2026-12-11'`);
    expect(rows).toHaveLength(1);
    const badKey = await user.client.post(`${API}/bookings`, { ...body2, idempotencyKey: 'short' });
    expect(errorCode(badKey)).toBe('VALIDATION_FAILED');
  });

  it('approves at once in automatic rooms and arms check-in', async () => {
    const id = await w.room({
      rules: { approvalMode: 'auto' },
      checkin: { mode: 'qr', closeAfter: 20 },
    });
    // A request left over from before (the room no longer waits for approval).
    const other = await signIn(t);
    const legacy = await insertBooking(t.ctx.db, {
      batchId: await seedBatch(t.ctx.db, other.userId),
      userId: other.userId,
      roomId: id,
      day: '2026-12-08',
      start: 840,
      end: 1020,
    });
    const result = await book(user.client, [
      { roomId: id, day: '2026-12-08', start: 930, end: 1020 },
    ]);
    expect(result).toMatchObject({ approved: 1, pending: 0 });
    const booking = (
      await user.client.get(`${API}/bookings/${result.bookingIds[0]}`)
    ).json<BookingOut>();
    expect(booking).toMatchObject({
      status: 'approved',
      outcome: { reason: null, decidedAt: '2026-12-07T01:00:00.000Z' },
      checkin: {
        mode: 'qr',
        opensAt: '2026-12-08T07:15:00.000Z',
        closesAt: '2026-12-08T07:50:00.000Z',
        attendance: 'expected',
        checkedInAt: null,
      },
    });
    expect(await statusOf(t, legacy)).toMatchObject({ status: 'rejected', reason: 'superseded' });
    expect((await notificationsOf(t, other.userId)).map((n) => [n.type, n.payload.reason])).toEqual(
      [['booking_rejected', 'superseded']],
    );
    const next = await preview(other.client, [
      { roomId: id, day: '2026-12-08', start: 930, end: 1020 },
    ]);
    expect(next.rows[0]).toMatchObject({
      class: 'blocked',
      reasons: [{ code: 'CONFLICT_APPROVED' }],
    });
  });

  it('enforces booking rules unless the applicant manages the room', async () => {
    const id = await w.room({
      rules: { maxActiveBookings: 2, maxDurationMinutes: 90, departmentOnly: true },
    });
    const member = await signIn(t, { departmentId: w.catalog.departmentId });
    const p = await preview(member.client, [
      { roomId: id, day: '2026-12-08', start: 480, end: 570 },
      { roomId: id, day: '2026-12-09', start: 480, end: 660 },
      { roomId: id, day: '2026-12-10', start: 480, end: 570 },
      { roomId: id, day: '2026-12-11', start: 480, end: 570 },
    ]);
    expect(p.rows.map((r) => r.reasons.map((x) => x.code))).toEqual([
      [],
      ['RULE_MAX_DURATION'],
      [],
      ['RULE_QUOTA'],
    ]);
    const done = await member.client.post(
      `${API}/bookings`,
      submitBody(p, { onlyAvailable: true }),
    );
    expect(done.json<BatchResult>().pending).toBe(2);
    // The quota counts upcoming bookings across batches.
    const more = await preview(member.client, [
      { roomId: id, day: '2026-12-14', start: 480, end: 570 },
    ]);
    expect(more.rows[0]?.reasons).toEqual([{ code: 'RULE_QUOTA', params: { limit: 2 } }]);
    const outsider = await preview(user.client, [
      { roomId: id, day: '2026-12-08', start: 840, end: 930 },
    ]);
    expect(outsider.rows[0]?.reasons).toEqual([{ code: 'RULE_DEPARTMENT_ONLY' }]);

    // Restricted users cannot book until the restriction ends.
    const until = new Date('2026-12-14T16:00:00Z');
    await t.ctx.db.query(sql`
      insert into booking_restrictions (id, user_id, starts_at, ends_at, source, note)
      values (${uuidv7()}, ${member.userId}, ${new Date(NOW)}, ${until}, 'manual', '测试')`);
    const plain = await w.room();
    const restricted = await preview(member.client, [
      { roomId: plain, day: '2026-12-08', start: 840, end: 930 },
    ]);
    expect(restricted.rows[0]?.reasons).toEqual([
      { code: 'USER_RESTRICTED', params: { until: until.toISOString() } },
    ]);

    // Managers may bypass the rules; the bypass is shown and audited.
    const manager = await signIn(t, { grants: [id] });
    const mp = await preview(manager.client, [
      { roomId: id, day: '2026-12-09', start: 480, end: 660 },
    ]);
    expect(mp.rows[0]).toMatchObject({
      class: 'pending',
      reasons: [],
      bypassed: [
        { code: 'RULE_MAX_DURATION', params: { minutes: 90 } },
        { code: 'RULE_DEPARTMENT_ONLY' },
      ],
    });
    const res = await manager.client.post(`${API}/bookings`, submitBody(mp));
    expect(res.statusCode, res.body).toBe(200);
    const audit = await t.ctx.db.one<{ data: { overridden: boolean } }>(sql`
      select data from audit_log where action = 'booking.submit' and actor_id = ${manager.userId}`);
    expect(audit?.data.overridden).toBe(true);
  });

  it('accepts many simultaneous requests for the same time', async () => {
    const id = await w.room();
    const applicants = await Promise.all(Array.from({ length: 20 }, () => signIn(t)));
    const row = { roomId: id, day: '2026-12-11', start: 840, end: 930 };
    const previews = await Promise.all(applicants.map((a) => preview(a.client, [row])));
    const results = await Promise.all(
      applicants.map((a, i) => a.client.post(`${API}/bookings`, submitBody(previews[i] as never))),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array.from({ length: 20 }, () => 200));
    const count = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from bookings where room_id = ${id} and status = 'pending'`);
    expect(count?.n).toBe(20);
  });
});

describe('decisions', () => {
  it('approves first come first served regardless of the order given', async () => {
    const id = await w.room();
    const [u1, u2, u3] = [await signIn(t), await signIn(t), await signIn(t)];
    const a = (await book(u1.client, [{ roomId: id, day: '2026-12-08', start: 480, end: 570 }]))
      .bookingIds[0] as string;
    const b = (await book(u2.client, [{ roomId: id, day: '2026-12-08', start: 480, end: 660 }]))
      .bookingIds[0] as string;
    const c = (await book(u3.client, [{ roomId: id, day: '2026-12-08', start: 570, end: 660 }]))
      .bookingIds[0] as string;

    const out = await decide(w.school.client, 'approve', [c, b, a]);
    expect(out).toEqual({
      results: [
        { id: c, ok: true, code: null },
        { id: b, ok: false, code: 'CONFLICT_APPROVED' },
        { id: a, ok: true, code: null },
      ],
      succeeded: 2,
      failed: 1,
    });
    expect(await statusOf(t, b)).toMatchObject({ status: 'rejected', reason: 'superseded' });
    expect((await notificationsOf(t, u1.userId)).map((n) => n.type)).toEqual(['booking_approved']);
    expect((await notificationsOf(t, u2.userId)).map((n) => [n.type, n.payload.reason])).toEqual([
      ['booking_rejected', 'superseded'],
    ]);
    const actions = await t.ctx.db.query<{ action: string }>(sql`
      select action from audit_log where room_id = ${id} and action like 'booking.%'
        and action <> 'booking.submit' order by action`);
    expect(actions.map((x) => x.action)).toEqual([
      'booking.approve',
      'booking.approve',
      'booking.superseded',
    ]);

    // Second decisions on the same items fail item by item.
    expect((await decide(w.school.client, 'approve', [a])).results[0]?.code).toBe(
      'ALREADY_DECIDED',
    );
    expect((await decide(w.school.client, 'reject', [a])).results[0]?.code).toBe('ALREADY_DECIDED');
    expect((await decide(w.school.client, 'approve', [DEAD])).results[0]?.code).toBe('NOT_FOUND');
    const outsider = await decide(user.client, 'approve', [c]);
    expect(outsider.results[0]?.code).toBe('FORBIDDEN');
  });

  it('rejects with a note and revokes upcoming bookings with a reason', async () => {
    const id = await w.room();
    const applicant = await signIn(t);
    const batch = await book(applicant.client, [
      { roomId: id, day: '2026-12-08', start: 480, end: 570 },
      { roomId: id, day: '2026-12-09', start: 480, end: 570 },
      { roomId: id, day: '2026-12-10', start: 840, end: 930 },
    ]);
    const [x, y, z] = batch.bookingIds as [string, string, string];
    expect((await decide(w.school.client, 'reject', [x], '与校级活动冲突')).succeeded).toBe(1);
    expect(await statusOf(t, x)).toEqual({
      status: 'rejected',
      reason: 'manual',
      note: '与校级活动冲突',
    });

    await decide(w.school.client, 'approve', [y, z]);
    const noNote = await w.school.client.post(`${API}/admin/bookings/decide`, {
      action: 'revoke',
      ids: [y],
    });
    expect(noNote.statusCode).toBe(400);
    expect(errorCode(noNote)).toBe('REASON_REQUIRED');
    expect((await decide(w.school.client, 'revoke', [y], '房间临时维修')).succeeded).toBe(1);
    expect(await statusOf(t, y)).toEqual({
      status: 'revoked',
      reason: 'manual',
      note: '房间临时维修',
    });
    const notes = await notificationsOf(t, applicant.userId);
    expect(notes.map((n) => [n.type, n.payload.note])).toEqual([
      ['booking_rejected', '与校级活动冲突'],
      ['booking_approved', null],
      ['booking_revoked', '房间临时维修'],
    ]);

    // Bookings that already started can no longer be revoked or approved.
    const late = await book(applicant.client, [
      { roomId: id, day: '2026-12-10', start: 930, end: 1020 },
    ]);
    await t.tdb.setClock('2026-12-10T07:00:00Z'); // 15:00 campus time
    expect((await decide(w.school.client, 'revoke', [z], '已开始')).results[0]?.code).toBe(
      'BOOKING_STARTED',
    );
    await t.tdb.setClock('2026-12-10T07:40:00Z');
    expect((await decide(w.school.client, 'approve', late.bookingIds)).results[0]?.code).toBe(
      'BOOKING_STARTED',
    );
  });

  it('settles concurrent approvals of overlapping requests with exactly one winner', async () => {
    const id = await w.room();
    const applicants = await Promise.all(Array.from({ length: 6 }, () => signIn(t)));
    const ids: string[] = [];
    for (const a of applicants) {
      ids.push(
        (await book(a.client, [{ roomId: id, day: '2026-12-10', start: 480, end: 570 }]))
          .bookingIds[0] as string,
      );
    }
    const managers = [await signIn(t, { grants: [id] }), await signIn(t, { grants: [id] })];
    const outs = await Promise.all(
      ids.map((bookingId, i) =>
        decide((managers[i % 2] as SignedIn).client, 'approve', [bookingId]),
      ),
    );
    expect(outs.filter((o) => o.succeeded === 1)).toHaveLength(1);
    const approved = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from bookings where room_id = ${id} and status = 'approved'`);
    expect(approved?.n).toBe(1);
    const rest = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from bookings
      where room_id = ${id} and status = 'rejected' and outcome_reason = 'superseded'`);
    expect(rest?.n).toBe(5);
  });
});

describe('cancellation and lists', () => {
  it('cancels the applicant’s own upcoming bookings only', async () => {
    const id = await w.room();
    const mine = await book(user.client, [
      { roomId: id, day: '2026-12-08', start: 480, end: 570 },
      { roomId: id, day: '2026-12-09', start: 480, end: 570 },
    ]);
    const [p1, p2] = mine.bookingIds as [string, string];
    await decide(w.school.client, 'approve', [p2]);
    const other = await signIn(t);
    const theirs = (
      await book(other.client, [{ roomId: id, day: '2026-12-10', start: 480, end: 570 }])
    ).bookingIds[0] as string;

    const res = await user.client.post(`${API}/bookings/cancel`, { ids: [p1, p2, theirs, DEAD] });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<ItemResults>()).toEqual({
      results: [
        { id: p1, ok: true, code: null },
        { id: p2, ok: true, code: null },
        { id: theirs, ok: false, code: 'FORBIDDEN' },
        { id: DEAD, ok: false, code: 'NOT_FOUND' },
      ],
      succeeded: 2,
      failed: 2,
    });
    expect(await statusOf(t, p2)).toMatchObject({ status: 'cancelled', reason: 'user' });
    const again = await user.client.post(`${API}/bookings/cancel`, { ids: [p1] });
    expect(again.json<ItemResults>().results[0]?.code).toBe('NOT_CANCELLABLE');

    const started = await book(user.client, [
      { roomId: id, day: '2026-12-08', start: 570, end: 660 },
    ]);
    await decide(w.school.client, 'approve', started.bookingIds);
    await t.tdb.setClock('2026-12-08T01:40:00Z'); // 09:40 campus time
    const late = await user.client.post(`${API}/bookings/cancel`, { ids: started.bookingIds });
    expect(late.json<ItemResults>().results[0]?.code).toBe('NOT_CANCELLABLE');
  });

  it('lists bookings for applicants, approvers and administrators', async () => {
    const id = await w.room();
    const applicant = await signIn(t, { name: '钱七' });
    const rival = await signIn(t, { name: '孙八' });
    const manager = await signIn(t, { grants: [id] });
    const early = (
      await book(applicant.client, [{ roomId: id, day: '2026-12-08', start: 480, end: 570 }])
    ).bookingIds[0] as string;
    const x = (
      await book(applicant.client, [{ roomId: id, day: '2026-12-10', start: 480, end: 570 }])
    ).bookingIds[0] as string;
    const y = (await book(rival.client, [{ roomId: id, day: '2026-12-10', start: 480, end: 570 }]))
      .bookingIds[0] as string;
    await decide(manager.client, 'approve', [early]);

    const mine = async (query: string) =>
      (await applicant.client.get(`${API}/bookings/mine?${query}`))
        .json<BookingPage>()
        .items.map((b) => b.id);
    expect(await mine('')).toEqual([early, x]);
    expect(await mine('when=all&status=pending')).toEqual([x]);
    await t.tdb.setClock('2026-12-08T04:00:00Z'); // 12:00 on the 8th: the first one is over
    expect(await mine('when=upcoming')).toEqual([x]);
    expect(await mine('when=past')).toEqual([early]);
    expect(await mine('when=all')).toEqual([x, early]);
    await t.tdb.setClock(NOW);

    // One booking: its applicant and the room's managers may look; others get 404.
    expect((await applicant.client.get(`${API}/bookings/${x}`)).statusCode).toBe(200);
    expect(
      (await manager.client.get(`${API}/bookings/${x}`)).json<BookingOut>().applicant.name,
    ).toBe('钱七');
    expect(errorCode(await rival.client.get(`${API}/bookings/${x}`))).toBe('NOT_FOUND');

    // A defective leftover: a waiting request overlapping an approved booking.
    const leftover = await insertBooking(t.ctx.db, {
      batchId: await seedBatch(t.ctx.db, rival.userId),
      userId: rival.userId,
      roomId: id,
      day: '2026-12-09',
      start: 840,
      end: 930,
    });
    await insertBooking(t.ctx.db, {
      batchId: await seedBatch(t.ctx.db, rival.userId),
      userId: rival.userId,
      roomId: id,
      day: '2026-12-09',
      start: 840,
      end: 930,
      status: 'approved',
    });
    const queue = await manager.client.get(`${API}/admin/approvals?roomId=${id}`);
    expect(queue.statusCode, queue.body).toBe(200);
    const items = queue.json<{ items: (BookingOut & { competing: number; conflict: boolean })[] }>()
      .items;
    expect(items.map((i) => [i.id, i.competing, i.conflict])).toEqual([
      [leftover, 0, true],
      [x, 1, false],
      [y, 1, false],
    ]);
    const nobody = await applicant.client.get(`${API}/admin/approvals?roomId=${id}`);
    expect(nobody.json<{ total: number }>().total).toBe(0);

    const admin = async (query: string) =>
      (await manager.client.get(`${API}/admin/bookings?roomId=${id}&${query}`)).json<BookingPage>();
    expect((await admin(`q=${encodeURIComponent('钱')}`)).items.map((b) => b.id)).toEqual([
      x,
      early,
    ]);
    expect((await admin('status=approved')).items.map((b) => b.id)).toEqual(
      expect.arrayContaining([early]),
    );
    expect((await admin('from=2026-12-10&to=2026-12-10')).items.map((b) => b.id)).toEqual(
      expect.arrayContaining([x, y]),
    );
    expect((await admin('from=2026-12-10&to=2026-12-10')).total).toBe(2);
    expect(errorCode(await manager.client.get(`${API}/admin/bookings?status=bogus`))).toBe(
      'VALIDATION_FAILED',
    );
    // Keys stay unique per applicant.
    expect(newKey()).not.toBe(newKey());
  });
});
