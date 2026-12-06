import type {
  AdminReview,
  AdminReviewPage,
  BookingOut,
  RoomDetail,
  RoomPage,
  RoomReviews,
  StatsOverview,
} from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import { API, errorCode, lockWaiters, signIn, type SignedIn, type TestApp } from './support/app.ts';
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

async function used(who: SignedIn, roomId: string, day: string): Promise<string> {
  const batch = await book(who.client, [{ roomId, day, start: 480, end: 570 }]);
  await decide(w.school.client, 'approve', batch.bookingIds);
  return batch.bookingIds[0] as string;
}

const review = (who: SignedIn, id: string, body: Record<string, unknown>) =>
  who.client.put(`${API}/bookings/${id}/review`, body);

describe('reviews', () => {
  it('pages rooms by public rating and keeps their cards consistent during moderation', async () => {
    const hidden = await w.room({ code: 'rating-A' });
    const lower = await w.room({ code: 'rating-B' });
    const higher = await w.room({ code: 'rating-C' });
    const user = await signIn(t);
    const a = await used(user, hidden, '2026-12-08');
    const b = await used(user, lower, '2026-12-09');
    const c = await used(user, higher, '2026-12-10');
    await t.tdb.setClock('2026-12-10T03:00:00Z');
    for (const [id, score] of [
      [a, 5],
      [b, 3],
      [c, 4],
    ] as const) {
      expect((await review(user, id, { score })).statusCode).toBe(200);
    }
    const url = `${API}/rooms?ids=${hidden},${lower},${higher}&sort=ratingDesc&pageSize=1`;
    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      // Only the card query reads room_tags. The page has already been ranked when it blocks.
      await holder.query('lock table room_tags in access exclusive mode');
      const reading = user.client.get(url);
      await lockWaiters(t);
      const moderated = await w.school.client.post(`${API}/admin/reviews/${a}/moderate`, {
        hidden: true,
        note: '下架测试',
      });
      expect(moderated.statusCode, moderated.body).toBe(200);
      await holder.query('commit');
      const res = await reading;
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<RoomPage>()).toMatchObject({
        items: [{ id: hidden, rating: { average: 5, count: 1 } }],
        total: 3,
      });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    for (const [index, id] of [higher, lower, hidden].entries()) {
      const res = await user.client.get(`${url}&page=${index + 1}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<RoomPage>()).toMatchObject({ items: [{ id }], total: 3 });
    }
  });

  it('lets applicants review sessions that took place, anonymously', async () => {
    const room = await w.room();
    const [alice, bob] = [await signIn(t, { name: '甲' }), await signIn(t, { name: '乙' })];
    const a = await used(alice, room, '2026-12-08');
    const b = await used(bob, room, '2026-12-08'.replace('08', '09'));
    const waiting = (
      await book(alice.client, [{ roomId: room, day: '2026-12-10', start: 480, end: 570 }])
    ).bookingIds[0] as string;

    expect(errorCode(await review(alice, a, { score: 5 }))).toBe('REVIEW_NOT_ALLOWED');
    await t.tdb.setClock('2026-12-10T03:00:00Z');
    expect(errorCode(await review(bob, a, { score: 1 }))).toBe('NOT_FOUND');
    expect(errorCode(await review(alice, waiting, { score: 5 }))).toBe('REVIEW_NOT_ALLOWED');
    expect(errorCode(await review(alice, a, { score: 6 }))).toBe('VALIDATION_FAILED');

    const res = await review(alice, a, { score: 4, body: '  安静，投影清晰\r\n就是有点冷  ' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<BookingOut>().review).toEqual({
      score: 4,
      body: '安静，投影清晰\n就是有点冷',
      hidden: false,
    });
    expect((await review(alice, a, { score: 5, body: '' })).json<BookingOut>().review?.score).toBe(
      5,
    );
    await review(bob, b, { score: 2, body: '空调太吵' });

    const list = await bob.client.get(`${API}/rooms/${room}/reviews`);
    expect(list.statusCode, list.body).toBe(200);
    const reviews = list.json<RoomReviews>();
    expect(reviews).toMatchObject({
      average: 3.5,
      count: 2,
      histogram: [0, 1, 0, 0, 1],
      nextCursor: null,
    });
    expect(reviews.items.map((r) => [r.score, r.mine])).toEqual([
      [2, true],
      [5, false],
    ]);
    expect(JSON.stringify(reviews)).not.toContain(alice.userId);
    const detail = (await bob.client.get(`${API}/rooms/${room}`)).json<RoomDetail>();
    expect(detail.rating).toEqual({ average: 3.5, count: 2 });

    // Cursor pages.
    const first = (
      await bob.client.get(`${API}/rooms/${room}/reviews?limit=1`)
    ).json<RoomReviews>();
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = (
      await bob.client.get(`${API}/rooms/${room}/reviews?limit=1&cursor=${first.nextCursor}`)
    ).json<RoomReviews>();
    expect(second.items.map((r) => r.score)).toEqual([5]);
    expect(second.nextCursor).toBeNull();
    expect(errorCode(await bob.client.get(`${API}/rooms/${room}/reviews?cursor=bogus`))).toBe(
      'BAD_REQUEST',
    );

    const audit = await t.ctx.db.query<{ action: string }>(sql`
      select action from audit_log where target_id = ${a} and action like 'review.%' order by id`);
    expect(audit.map((x) => x.action)).toEqual(['review.create', 'review.update']);
    const removed = await alice.client.del(`${API}/bookings/${a}/review`);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(errorCode(await alice.client.del(`${API}/bookings/${a}/review`))).toBe('NOT_FOUND');
  });

  it('does not accept reviews of no-shows', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const user = await signIn(t);
    const id = await used(user, room, '2026-12-11');
    await t.tdb.setClock('2026-12-11T03:00:00Z');
    await scanNoShows(t.ctx);
    expect(errorCode(await review(user, id, { score: 3 }))).toBe('REVIEW_NOT_ALLOWED');
  });

  it('lets room managers hide reviews, which leave the public list and rating', async () => {
    const room = await w.room();
    const manager = await signIn(t, { grants: [room] });
    const user = await signIn(t, { name: '丙' });
    const id = await used(user, room, '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    await review(user, id, { score: 1, body: '不当内容' });

    const page = await manager.client.get(`${API}/admin/reviews?roomId=${room}`);
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json<AdminReviewPage>().items).toMatchObject([
      {
        bookingId: id,
        reviewer: { id: user.userId, name: '丙' },
        score: 1,
        hidden: false,
        noShow: false,
        moderation: null,
        day: '2026-12-08',
      },
    ]);
    const outsider = await signIn(t);
    expect(
      (await outsider.client.get(`${API}/admin/reviews?roomId=${room}`)).json<AdminReviewPage>()
        .total,
    ).toBe(0);
    const denied = await outsider.client.post(`${API}/admin/reviews/${id}/moderate`, {
      hidden: true,
    });
    expect(errorCode(denied)).toBe('FORBIDDEN');

    const hide = await manager.client.post(`${API}/admin/reviews/${id}/moderate`, {
      hidden: true,
      note: '含人身攻击',
    });
    expect(hide.statusCode, hide.body).toBe(200);
    expect(hide.json<AdminReview>()).toMatchObject({
      hidden: true,
      moderation: { note: '含人身攻击', by: { id: manager.userId } },
    });
    const pub = (await outsider.client.get(`${API}/rooms/${room}/reviews`)).json<RoomReviews>();
    expect(pub).toMatchObject({ items: [], count: 0, average: null });
    expect((await outsider.client.get(`${API}/rooms/${room}`)).json<RoomDetail>().rating).toEqual({
      average: null,
      count: 0,
    });
    // The author still sees their review, marked hidden; editing keeps it hidden.
    const mine = (await user.client.get(`${API}/bookings/${id}`)).json<BookingOut>();
    expect(mine.review).toEqual({ score: 1, body: '不当内容', hidden: true });
    await review(user, id, { score: 2, body: '修改后' });
    expect(
      (await manager.client.get(`${API}/admin/reviews?hidden=true`)).json<AdminReviewPage>()
        .items[0],
    ).toMatchObject({ bookingId: id, score: 2, hidden: true });

    // Deleting it and writing again would publish the author's words unseen: refused while
    // hidden, allowed once a manager shows it again.
    expect(errorCode(await user.client.del(`${API}/bookings/${id}/review`))).toBe('REVIEW_HIDDEN');
    await review(user, id, { score: 2, body: '' });
    expect(
      (await outsider.client.get(`${API}/rooms/${room}/reviews`)).json<RoomReviews>().count,
    ).toBe(0);
    const show = await manager.client.post(`${API}/admin/reviews/${id}/moderate`, {
      hidden: false,
    });
    expect(show.statusCode, show.body).toBe(200);
    const removed = await user.client.del(`${API}/bookings/${id}/review`);
    expect(removed.statusCode, removed.body).toBe(200);
  });

  it('stops counting a review once its session is recorded as a no-show', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const manager = await signIn(t, { grants: [room] });
    const user = await signIn(t);
    const id = await used(user, room, '2026-12-14'); // 08:00 campus time = 00:00Z
    await t.tdb.setClock('2026-12-14T00:05:00Z');
    expect((await user.client.post(`${API}/bookings/${id}/checkin`, {})).statusCode).toBe(200);
    await t.tdb.setClock('2026-12-14T03:00:00Z');
    expect((await review(user, id, { score: 5, body: '很好' })).statusCode).toBe(200);
    const listed = async () =>
      (await manager.client.get(`${API}/rooms/${room}/reviews`)).json<RoomReviews>();
    const rating = async () =>
      (await manager.client.get(`${API}/rooms/${room}`)).json<RoomDetail>().rating;
    const totals = async () => {
      const res = await manager.client.get(
        `${API}/admin/stats/overview?roomId=${room}&from=2026-12-14&to=2026-12-14`,
      );
      return res.json<StatsOverview>().totals;
    };
    expect(await listed()).toMatchObject({ count: 1, average: 5 });

    const correct = (attendance: string, note: string) =>
      manager.client.post(`${API}/admin/bookings/attendance`, { ids: [id], attendance, note });
    const moderated = async () =>
      (await manager.client.get(`${API}/admin/reviews?roomId=${room}`)).json<AdminReviewPage>()
        .items;
    expect(await moderated()).toMatchObject([{ bookingId: id, noShow: false, hidden: false }]);
    expect((await correct('no_show', '核实未到场')).statusCode).toBe(200);
    expect(await listed()).toMatchObject({ items: [], count: 0, average: null });
    expect(await rating()).toEqual({ average: null, count: 0 });
    expect(await totals()).toMatchObject({
      bookings: { total: 1 },
      rating: { average: null, count: 0 },
    });
    // Managers still see it, marked as not counted because of the no-show.
    expect(await moderated()).toMatchObject([{ bookingId: id, noShow: true, hidden: false }]);

    // Corrected back, the review counts again.
    await correct('checked_in', '补登到场');
    expect(await listed()).toMatchObject({ count: 1, average: 5 });
    expect(await rating()).toEqual({ average: 5, count: 1 });
    expect(await totals()).toMatchObject({
      bookings: { total: 1 },
      rating: { average: 5, count: 1 },
    });
    expect(await moderated()).toMatchObject([{ bookingId: id, noShow: false }]);
  });
});
