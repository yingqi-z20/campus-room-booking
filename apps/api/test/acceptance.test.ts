/**
 * The product manager's acceptance walk-through (concept prototype, tests/acceptance.mjs),
 * ported to this API. Three stages share one world and run in order:
 *
 * 1. Eight weeks in two rooms with different templates: scoped administration, per-room
 *    approval queues, a corrected date, partial submission and idempotent retries.
 * 2. Concurrent approvals, notices to both applicants, a stale preview, a template switch
 *    that keeps an approved session, and cancellation.
 * 3. Check-in, the review window, editing a review, moderation, an attendance correction
 *    that withdraws the review, scoped statistics and immediate revocation of a manager.
 *
 * Differences from the prototype: saving a review twice edits it (one review per session)
 * instead of failing; someone else's session is reported as not found rather than
 * forbidden; and a template switch also rejects the waiting requests that no longer fit.
 */
import { addDays, blocks, repeatDays, type Slot } from '@rooms/shared';
import type {
  AdminReview,
  ApprovalPage,
  BatchResult,
  BookingOut,
  BookingPage,
  CalendarResponse,
  GrantApplyResult,
  GrantPlan,
  Impact,
  ItemResults,
  NotificationList,
  RoomDetail,
  RoomPage,
  RoomReviews,
  ScheduleChangeRequest,
  SchedulePlan,
  SessionResponse,
  StatsResponse,
} from '@rooms/shared/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API, errorCode, signIn, type SignedIn, type TestApp } from './support/app.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  preview,
  SLOTS,
  statusOf,
  submitBody,
  TODAY,
  type World,
} from './support/world.ts';

/** The first Monday at least two weeks ahead of {@link TODAY} (Monday 2026-12-07). */
const FUTURE = '2026-12-21';
const PEOPLE = 12;

let t: TestApp;
let w: World;
/** Students. */
let a: SignedIn;
let b: SignedIn;
/** Managers of room A and room B (room grants). */
let ma: SignedIn;
let mb: SignedIn;
/** Administrator of room B's department. */
let dept: SignedIn;
let ra: string;
let rb: string;

const weekdays = (slots: Slot[]): Slot[][] => [slots, slots, slots, slots, slots, [], []];

async function json<T>(pending: Promise<LightMyRequestResponse>, status = 200): Promise<T> {
  const res = await pending;
  expect(res.statusCode, res.body).toBe(status);
  return res.json<T>();
}

const span = (roomId: string, day: string, start = 780, end = 900) => ({
  roomId,
  day,
  start,
  end,
});

async function changeGrant(
  by: SignedIn,
  action: 'grant' | 'revoke',
  roomIds: string[],
  userIds: string[],
): Promise<number> {
  const body = { action, roomIds, userIds };
  const plan = await json<GrantPlan>(by.client.post(`${API}/admin/grants/plan`, body));
  const applied = await json<GrantApplyResult>(
    by.client.post(`${API}/admin/grants/apply`, { ...body, token: plan.token }),
  );
  return applied.changed;
}

async function changeSchedule(by: SignedIn, change: ScheduleChangeRequest) {
  const plan = await json<SchedulePlan>(by.client.post(`${API}/admin/schedule/plan`, change));
  const impact = await json<Impact>(
    by.client.post(`${API}/admin/schedule/apply`, { ...change, token: plan.token }),
  );
  return { plan, impact };
}

const managed = async (who: SignedIn) =>
  (await json<RoomPage>(who.client.get(`${API}/rooms?scope=managed&pageSize=100`))).items.map(
    (r) => r.id,
  );
const roles = async (who: SignedIn) =>
  (await json<SessionResponse>(who.client.get(`${API}/auth/session`))).user?.roles;
const queue = async (who: SignedIn, query = '') =>
  (await json<ApprovalPage>(who.client.get(`${API}/admin/approvals?pageSize=100${query}`))).items;
const mine = async (who: SignedIn, query = '') =>
  (await json<BookingPage>(who.client.get(`${API}/bookings/mine?pageSize=100${query}`))).items;
const notices = async (who: SignedIn) =>
  (await json<NotificationList>(who.client.get(`${API}/notifications`))).items;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
  const school = w.school.client;
  const otherDepartment = await json<{ id: string }>(
    school.post(`${API}/admin/catalog/departments`, { code: 'qa-science', name: '理学院' }),
  );
  // Meeting rooms open hourly; labs in two-hour blocks.
  const meeting = await json<{ id: string }>(
    school.post(`${API}/admin/templates`, {
      name: '会议室作息',
      weekly: weekdays(blocks(480, 1260, 60)),
    }),
  );
  const lab = await json<{ id: string }>(
    school.post(`${API}/admin/templates`, {
      name: '实验室作息',
      weekly: weekdays([...blocks(480, 720, 120), ...blocks(780, 1260, 120)]),
    }),
  );
  ra = await w.room({
    name: '验收会议室',
    capacity: 40,
    templateId: meeting.id,
    checkin: { mode: 'app' },
  });
  rb = await w.room({
    name: '验收实验室',
    capacity: 40,
    templateId: lab.id,
    departmentId: otherDepartment.id,
  });
  const member = { departmentId: w.catalog.departmentId };
  [a, b, ma, mb, dept] = await Promise.all([
    signIn(t, { name: '普通学生', ...member }),
    signIn(t, { name: '第二位学生', ...member }),
    signIn(t, { name: '房间甲管理员', ...member }),
    signIn(t, { name: '房间乙管理员', departmentId: otherDepartment.id }),
    signIn(t, {
      name: '理学院管理员',
      departmentId: otherDepartment.id,
      adminOf: [otherDepartment.id],
    }),
  ]);
});
afterAll(async () => {
  await t.close();
});

describe('acceptance walk-through', () => {
  let batch: BatchResult;
  /** The approved session that wins the race on {@link FUTURE}. */
  let occupied: BookingOut;
  let winner: SignedIn;

  it('books eight weeks in two rooms with per-room queues, a corrected date, partial submission and idempotency', async () => {
    // Scoped administration: the school grants room A; room B's department grants room B.
    expect(await changeGrant(w.school, 'grant', [ra], [ma.userId])).toBe(1);
    expect(await changeGrant(dept, 'grant', [rb], [mb.userId])).toBe(1);
    const grantA = { action: 'grant', roomIds: [ra], userIds: [ma.userId] };
    expect(errorCode(await dept.client.post(`${API}/admin/grants/plan`, grantA))).toBe('FORBIDDEN');
    expect(errorCode(await ma.client.post(`${API}/admin/grants/plan`, grantA))).toBe('FORBIDDEN');
    expect((await a.client.get(`${API}/admin/users`)).statusCode).toBe(403);
    expect(await roles(a)).toEqual({ schoolAdmin: false, departments: [], grantedRooms: 0 });
    expect(await roles(ma)).toMatchObject({ schoolAdmin: false, grantedRooms: 1 });
    expect(await managed(a)).toEqual([]);
    expect(await managed(ma)).toEqual([ra]);
    expect(await managed(mb)).toEqual([rb]);
    expect(await managed(dept)).toEqual([rb]);

    const mondays = repeatDays({
      first: FUTURE,
      last: addDays(FUTURE, 49),
      weekdays: [1],
      parity: 'all',
      weeks: [],
      omit: [],
      termFirst: FUTURE,
    });
    expect(mondays).toHaveLength(8);
    const clashDay = addDays(FUTURE, 14);

    // Somebody else's approved session takes one of the dates in room A.
    const blocker = await book(b.client, [span(ra, clashDay)], { attendees: PEOPLE });
    expect((await decide(ma.client, 'approve', blocker.bookingIds)).succeeded).toBe(1);

    const all = mondays.flatMap((day) => [span(ra, day), span(rb, day)]);
    const first = await preview(a.client, all, PEOPLE);
    expect(first.summary).toEqual({ total: 16, blocked: 1, pending: 15, auto: 0 });
    expect(first.rows.filter((r) => r.class === 'blocked')).toMatchObject([
      { roomId: ra, day: clashDay, reasons: [{ code: 'CONFLICT_APPROVED' }] },
    ]);
    // Moving that date to a free hour makes every row bookable.
    const revised = all.map((r) =>
      r.roomId === ra && r.day === clashDay ? { ...r, start: 900, end: 960 } : r,
    );
    expect((await preview(a.client, revised, PEOPLE)).summary).toMatchObject({
      total: 16,
      blocked: 0,
    });

    // Submitting the first preview skips the blocked row; a retry replays the result.
    const request = submitBody(first, {
      attendees: PEOPLE,
      purpose: '跨院系八周研讨',
      onlyAvailable: true,
    });
    batch = await json<BatchResult>(a.client.post(`${API}/bookings`, request));
    expect(batch).toMatchObject({ approved: 0, pending: 15 });
    expect(batch.bookingIds).toHaveLength(15);
    expect(await json<BatchResult>(a.client.post(`${API}/bookings`, request))).toEqual(batch);

    const inBatch = <T extends { batchId: string }>(items: T[]) =>
      items.filter((i) => i.batchId === batch.batchId);
    expect(inBatch(await mine(a))).toHaveLength(15);
    // Each room's managers see their own share of the batch.
    const queueA = inBatch(await queue(ma));
    const queueB = inBatch(await queue(mb));
    expect(queueA).toHaveLength(7);
    expect(queueA.every((i) => i.room.id === ra)).toBe(true);
    expect(queueB).toHaveLength(8);
    expect(queueB.every((i) => i.room.id === rb)).toBe(true);
    expect(inBatch(await queue(dept))).toHaveLength(8);
    expect(await queue(ma, `&roomId=${rb}`)).toEqual([]);
  });

  it('settles concurrent approvals, notifies both applicants, refuses a stale preview and keeps an approved session through a template switch', async () => {
    const competitor = await book(b.client, [span(ra, FUTURE)], { attendees: PEOPLE });
    const own = (await mine(a)).find(
      (x) => x.batchId === batch.batchId && x.room.id === ra && x.day === FUTURE,
    );
    expect(own).toBeDefined();

    // A room manager and the school administrator approve overlapping requests at once.
    const decisions = await Promise.all([
      decide(ma.client, 'approve', [own?.id ?? '']),
      decide(w.school.client, 'approve', competitor.bookingIds),
    ]);
    const results = decisions.flatMap((d) => d.results);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)?.code).toBe('ALREADY_DECIDED');

    const sameTime = await json<BookingPage>(
      w.school.client.get(`${API}/admin/bookings?roomId=${ra}&from=${FUTURE}&to=${FUTURE}`),
    );
    expect(sameTime.items.map((x) => x.status).sort()).toEqual(['approved', 'rejected']);
    const approved = sameTime.items.find((x) => x.status === 'approved');
    const lost = sameTime.items.find((x) => x.status === 'rejected');
    if (!approved || !lost) throw new Error('expected one approved and one rejected request');
    expect(lost.outcome.reason).toBe('superseded');
    occupied = approved;
    winner = occupied.applicant.id === a.userId ? a : b;
    const loser = winner === a ? b : a;

    expect((await notices(winner)).some((n) => n.type === 'booking_approved')).toBe(true);
    expect(
      (await notices(loser)).some(
        (n) => n.type === 'booking_rejected' && n.payload.reason === 'superseded',
      ),
    ).toBe(true);
    const waiting = async () =>
      (await mine(a, '&status=pending')).filter((x) => x.batchId === batch.batchId);
    expect(await waiting()).toHaveLength(14);

    // A preview taken before an exception closes the day no longer holds.
    const lateDay = addDays(FUTURE, 56);
    const stale = await preview(a.client, [span(rb, lateDay)], PEOPLE);
    expect(stale.rows[0]?.class).toBe('pending');
    await changeSchedule(w.school, {
      roomIds: [rb],
      op: { kind: 'exception', days: [lateDay], slots: [] },
      approvedPolicy: 'keep',
      note: '设备维护',
    });
    const refused = await a.client.post(
      `${API}/bookings`,
      submitBody(stale, { attendees: PEOPLE }),
    );
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: {
        code: 'STALE_PREVIEW',
        data: { rows: [{ class: 'blocked', reasons: [{ code: 'DAY_CLOSED' }] }] },
      },
    });

    // Room A switches to the teaching template from that Monday on and keeps approved
    // sessions; the waiting requests that no longer fit are rejected.
    const { plan, impact } = await changeSchedule(w.school, {
      roomIds: [ra],
      op: { kind: 'template', templateId: w.templateId, effectiveFrom: FUTURE },
      approvedPolicy: 'keep',
      note: '改为教学作息',
    });
    expect(plan.approved.map((x) => x.id)).toContain(occupied.id);
    expect(plan).toMatchObject({ approvedCount: 2, pendingCount: 6 });
    expect(impact).toEqual({ rejected: 6, revoked: 0, kept: 2 });
    const left = await waiting();
    expect(left).toHaveLength(8);
    expect(left.every((x) => x.room.id === rb)).toBe(true);
    expect(
      (await notices(a)).some(
        (n) => n.type === 'booking_rejected' && n.payload.reason === 'schedule_changed',
      ),
    ).toBe(true);

    const calendar = await json<CalendarResponse>(
      a.client.get(`${API}/rooms/${ra}/calendar?from=${FUTURE}&days=1`),
    );
    expect(calendar.days[0]?.slots.map((s) => [s.start, s.end])).toEqual(
      SLOTS.map((s) => [s.start, s.end]),
    );
    expect(calendar.days[0]?.bookings).toContainEqual(
      expect.objectContaining({ start: 780, end: 900, status: 'approved' }),
    );
    // New requests follow the new template.
    const nextWeek = addDays(FUTURE, 7);
    expect(await preview(b.client, [span(ra, nextWeek)], PEOPLE)).toMatchObject({
      rows: [{ class: 'blocked', reasons: [{ code: 'NOT_ALIGNED' }] }],
    });
    expect((await preview(b.client, [span(ra, nextWeek, 840, 930)], PEOPLE)).summary).toEqual({
      total: 1,
      blocked: 0,
      pending: 1,
      auto: 0,
    });

    // No review before the session; only the applicant may cancel it.
    expect(
      errorCode(
        await winner.client.put(`${API}/bookings/${occupied.id}/review`, {
          score: 4,
          body: '提前评价',
        }),
      ),
    ).toBe('REVIEW_NOT_ALLOWED');
    const notTheirs = await json<ItemResults>(
      loser.client.post(`${API}/bookings/cancel`, { ids: [occupied.id] }),
    );
    expect(notTheirs.results).toEqual([{ id: occupied.id, ok: false, code: 'FORBIDDEN' }]);
    const cancelled = await json<ItemResults>(
      winner.client.post(`${API}/bookings/cancel`, { ids: [occupied.id] }),
    );
    expect(cancelled.succeeded).toBe(1);
    expect(await statusOf(t, occupied.id)).toMatchObject({ status: 'cancelled', reason: 'user' });
  });

  it('runs check-in, reviews, moderation, attendance correction, scoped statistics and revocation', async () => {
    // Tuesday 13:00–14:00; room A still follows its meeting template before the switch.
    const day = addDays(TODAY, 1);
    const session = await book(a.client, [span(ra, day, 780, 840)], { attendees: 8 });
    const id = session.bookingIds[0] ?? '';
    expect((await decide(ma.client, 'approve', [id])).succeeded).toBe(1);
    const review = (who: SignedIn, score: number, body: string) =>
      who.client.put(`${API}/bookings/${id}/review`, { score, body });
    const reviews = (who: SignedIn = a) =>
      json<RoomReviews>(who.client.get(`${API}/rooms/${ra}/reviews`));

    // Check-in opens 15 minutes before the start (12:45 campus time).
    await t.tdb.setClock('2026-12-08T04:40:00Z');
    expect(errorCode(await a.client.post(`${API}/bookings/${id}/checkin`, {}))).toBe(
      'CHECKIN_NOT_OPEN',
    );
    await t.tdb.setClock('2026-12-08T04:55:00Z');
    const checkedIn = await json<BookingOut>(a.client.post(`${API}/bookings/${id}/checkin`, {}));
    expect(checkedIn.checkin.attendance).toBe('checked_in');
    expect(errorCode(await review(a, 4, '还没结束'))).toBe('REVIEW_NOT_ALLOWED');

    // After the session: only the applicant may review it, once (saving again edits it).
    await t.tdb.setClock('2026-12-08T06:05:00Z');
    expect(errorCode(await review(b, 5, '不是本人的场次'))).toBe('NOT_FOUND');
    await json(review(a, 4, '设备齐全，使用顺利'));
    expect((await json<BookingOut>(review(a, 3, '投影偏暗'))).review).toEqual({
      score: 3,
      body: '投影偏暗',
      hidden: false,
      photos: [],
    });
    expect(await reviews()).toMatchObject({
      count: 1,
      average: 3,
      items: [{ score: 3, body: '投影偏暗', mine: true }],
    });
    expect((await reviews(b)).items).toMatchObject([{ mine: false }]);

    // The room's manager hides the review and shows it again.
    const moderate = (hidden: boolean, note: string) =>
      json<AdminReview>(ma.client.post(`${API}/admin/reviews/${id}/moderate`, { hidden, note }));
    expect(await moderate(true, '复核评价')).toMatchObject({ hidden: true });
    expect(await reviews()).toMatchObject({ count: 0, items: [] });
    expect((await json<BookingOut>(a.client.get(`${API}/bookings/${id}`))).review?.hidden).toBe(
      true,
    );
    expect(await moderate(false, '复核完毕')).toMatchObject({ hidden: false });
    expect((await reviews()).count).toBe(1);

    // Recording the session as a no-show withdraws its review from the room's rating.
    const corrected = await json<ItemResults>(
      ma.client.post(`${API}/admin/bookings/attendance`, {
        ids: [id],
        attendance: 'no_show',
        note: '未到场记录',
      }),
    );
    expect(corrected.succeeded).toBe(1);
    expect(await reviews()).toMatchObject({ count: 0, average: null, items: [] });
    expect((await json<RoomDetail>(a.client.get(`${API}/rooms/${ra}`))).rating).toEqual({
      average: null,
      count: 0,
    });
    expect(
      (await notices(a)).some(
        (n) => n.type === 'attendance_corrected' && n.payload.note === '未到场记录',
      ),
    ).toBe(true);

    // Statistics cover the rooms one manages, with the same rating rule.
    const range = `from=${TODAY}&to=${addDays(FUTURE, 56)}&pageSize=100`;
    const stats = (who: SignedIn) =>
      json<StatsResponse>(who.client.get(`${API}/admin/stats?${range}`));
    const ofA = await stats(ma);
    expect(ofA.items.map((s) => s.room.id)).toEqual([ra]);
    expect(ofA.items[0]).toMatchObject({
      attendance: { checkedIn: 0, noShow: 1 },
      rating: { average: null, count: 0 },
    });
    expect((await stats(mb)).items.map((s) => s.room.id)).toEqual([rb]);
    expect((await stats(dept)).items.map((s) => s.room.id)).toEqual([rb]);
    expect((await stats(w.school)).items.map((s) => s.room.id)).toEqual(
      expect.arrayContaining([ra, rb]),
    );

    // Revoking the grant takes effect at once.
    const waiting = await book(b.client, [span(ra, addDays(FUTURE, 7), 840, 930)], {
      attendees: PEOPLE,
    });
    expect(await changeGrant(w.school, 'revoke', [ra], [ma.userId])).toBe(1);
    expect(await roles(ma)).toMatchObject({ grantedRooms: 0 });
    expect(await managed(ma)).toEqual([]);
    expect(await queue(ma)).toEqual([]);
    expect((await decide(ma.client, 'approve', waiting.bookingIds)).results).toEqual([
      { id: waiting.bookingIds[0], ok: false, code: 'FORBIDDEN' },
    ]);
    expect(
      errorCode(await ma.client.post(`${API}/admin/reviews/${id}/moderate`, { hidden: true })),
    ).toBe('FORBIDDEN');
    expect((await stats(ma)).items).toEqual([]);
    // The request still waits for the remaining managers.
    expect((await decide(w.school.client, 'approve', waiting.bookingIds)).succeeded).toBe(1);
  });
});
