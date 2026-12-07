import type {
  AdminReview,
  AdminReviewPage,
  BookingOut,
  RoomDetail,
  RoomPage,
  RoomReviews,
  StatsOverview,
} from '@rooms/shared/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { EventEmitter } from 'node:events';
import { access } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '../src/db/client.ts';
import { scanNoShows } from '../src/modules/attendance/service.ts';
import * as images from '../src/modules/files/images.ts';
import * as photos from '../src/modules/files/photos.ts';
import { REVIEW_PHOTO_UPLOADS_PER_DAY, stageReviewPhoto } from '../src/modules/reviews/service.ts';
import { cleanup } from '../src/modules/system/cleanup.ts';
import {
  API,
  TEST_BASE,
  errorCode,
  lockWaiters,
  multipart,
  signIn,
  type SignedIn,
  type TestApp,
} from './support/app.ts';
import { book, createBookingApp, createWorld, decide, NOW, type World } from './support/world.ts';

let t: TestApp;
let w: World;

beforeAll(async () => {
  t = await createBookingApp({ UPLOAD_MAX_MB: '0.01' });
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

function upload(who: SignedIn, booking: string, data: Buffer, type = 'image/png') {
  const form = multipart(type, data, 'private-filename', 'photo');
  return who.client.post(`${API}/bookings/${booking}/review/photos`, form.payload, form.headers);
}

async function stage(who: SignedIn, booking: string, format: 'png' | 'jpeg' | 'webp' = 'png') {
  const data = await sharp({
    create: { width: 60, height: 40, channels: 3, background: '#526040' },
  })
    .withMetadata({ orientation: 6 })
    .toFormat(format)
    .toBuffer();
  const res = await upload(who, booking, data, `image/${format}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ id: string }>().id;
}

const thumb = (id: string) => `${API}/files/${id}/thumb.webp`;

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
    await t.ctx.db.query(
      sql`update _test_clock set at = timestamptz '2026-12-10 03:00:00.123456+00'`,
    );
    expect(errorCode(await review(bob, a, { score: 1 }))).toBe('NOT_FOUND');
    expect(errorCode(await review(alice, waiting, { score: 5 }))).toBe('REVIEW_NOT_ALLOWED');
    expect(errorCode(await review(alice, a, { score: 6 }))).toBe('VALIDATION_FAILED');

    const res = await review(alice, a, { score: 4, body: '  安静，投影清晰\r\n就是有点冷  ' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<BookingOut>().review).toEqual({
      score: 4,
      body: '安静，投影清晰\n就是有点冷',
      hidden: false,
      photos: [],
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
    expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString())).toEqual([
      '2026-12-10T03:00:00.123456Z',
      b,
    ]);
    const legacy = Buffer.from(JSON.stringify([first.items[0]!.createdAt, b])).toString(
      'base64url',
    );
    for (const cursor of [first.nextCursor, legacy]) {
      const second = (
        await bob.client.get(`${API}/rooms/${room}/reviews?limit=1&cursor=${cursor}`)
      ).json<RoomReviews>();
      expect(second.items.map((r) => r.score)).toEqual([5]);
      expect(second.nextCursor).toBeNull();
    }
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
    expect(errorCode(await upload(user, id, Buffer.from('unused')))).toBe('REVIEW_NOT_ALLOWED');
  });

  it('publishes up to three owned photos in order, preserving an entire review on failure', async () => {
    const room = await w.room();
    const author = await signIn(t);
    const reader = await signIn(t);
    const id = await used(author, room, '2026-12-08');
    const other = await used(author, room, '2026-12-09');
    const readersBooking = await used(reader, room, '2026-12-10');
    const bad = Buffer.from('not a picture');
    expect(errorCode(await upload(author, id, bad))).toBe('REVIEW_NOT_ALLOWED');
    await t.tdb.setClock('2026-12-10T03:00:00Z');
    expect(errorCode(await upload(reader, id, bad))).toBe('NOT_FOUND');
    expect(errorCode(await upload(author, id, bad))).toBe('INVALID_IMAGE');
    expect(errorCode(await upload(author, id, bad, 'text/plain'))).toBe('INVALID_IMAGE');
    expect(
      errorCode(await upload(author, id, Buffer.alloc(t.ctx.config.uploads.maxBytes + 1))),
    ).toBe('PAYLOAD_TOO_LARGE');
    const form = new FormData();
    for (const name of ['one.png', 'two.png'])
      form.append('photo', new Blob(['image'], { type: 'image/png' }), name);
    const multipartBody = new Response(form);
    const multiple = await author.client.post(
      `${API}/bookings/${id}/review/photos`,
      Buffer.from(await multipartBody.arrayBuffer()),
      { 'content-type': multipartBody.headers.get('content-type')! },
    );
    expect(errorCode(multiple)).toBe('PAYLOAD_TOO_LARGE');

    const a = await stage(author, id, 'jpeg');
    const b = await stage(author, id, 'png');
    const c = await stage(author, id, 'webp');
    const foreign = await stage(reader, readersBooking);
    expect((await author.client.get(thumb(a))).statusCode).toBe(404);
    expect((await reader.client.get(thumb(a))).statusCode).toBe(404);
    expect(errorCode(await review(author, other, { score: 5, photoIds: [a] }))).toBe(
      'INVALID_REFERENCE',
    );
    expect(
      (await author.client.get(`${API}/bookings/${other}`)).json<BookingOut>().review,
    ).toBeNull();
    const ordered = [c, a, b];
    const res = await review(author, id, { score: 4, photoIds: ordered });
    expect(res.statusCode, res.body).toBe(200);
    const saved = res.json<BookingOut>().review!;
    expect(saved.photos.map((p) => p.id)).toEqual(ordered);
    const list = (await reader.client.get(`${API}/rooms/${room}/reviews`)).json<RoomReviews>();
    expect(list).toMatchObject({
      count: 1,
      average: 4,
      histogram: [0, 0, 0, 1, 0],
      items: [{ photos: saved.photos, mine: false }],
    });
    expect(JSON.stringify(list)).not.toContain(author.userId);
    expect(JSON.stringify(list)).not.toContain('private-filename');
    const large = await reader.client.get(`${TEST_BASE}/${saved.photos[1]!.large}`);
    expect(large.headers['cache-control']).toBe('private, no-store');
    expect(large.headers['content-type']).toBe('image/webp');
    const metadata = await sharp(large.rawPayload).metadata();
    expect(metadata).toMatchObject({ format: 'webp', width: 40, height: 60 });
    expect(metadata.exif).toBeUndefined();
    expect((await t.client().get(thumb(a))).statusCode).toBe(401);

    for (const [ids, code] of [
      [[a, b, c, foreign], 'VALIDATION_FAILED'],
      [[a, a], 'VALIDATION_FAILED'],
      [[a, foreign], 'INVALID_REFERENCE'],
    ] as const) {
      expect(
        errorCode(await review(author, id, { score: 1, body: 'discarded', photoIds: ids })),
      ).toBe(code);
    }
    expect((await author.client.get(`${API}/bookings/${id}`)).json<BookingOut>().review).toEqual(
      saved,
    );
    // Older clients update just the stars and text.
    expect((await review(author, id, { score: 3 })).json<BookingOut>().review?.photos).toEqual(
      saved.photos,
    );
    const edit = { score: 3, photoIds: [b, c], expectedPhotoIds: ordered };
    const edited = (await review(author, id, edit)).json<BookingOut>();
    expect(edited.review?.photos.map((p) => p.id)).toEqual([b, c]);
    expect((await review(author, id, edit)).statusCode).toBe(200);
    const stale = await review(author, id, {
      score: 1,
      photoIds: [a, c],
      expectedPhotoIds: ordered,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: { code: 'CONFLICT', data: edited.review?.photos },
    });
    expect((await author.client.get(`${API}/bookings/${id}`)).json<BookingOut>().review).toEqual(
      edited.review,
    );
    expect((await reader.client.get(thumb(a))).statusCode).toBe(404);
    const invalid = await review(author, id, { score: 5, photoIds: [a, b] });
    expect(invalid.json()).toMatchObject({ error: { code: 'INVALID_REFERENCE', data: [a] } });
    expect(
      (await review(author, id, { score: 3, photoIds: [] })).json<BookingOut>().review?.photos,
    ).toEqual([]);
    const audit = await t.ctx.db.query(sql`
      select action, data from audit_log where target_id = ${id} and action like 'review.%' order by id`);
    expect(audit).toEqual([
      { action: 'review.create', data: { score: 4, previousPhotoIds: [], photoIds: ordered } },
      { action: 'review.update', data: { score: 3 } },
      { action: 'review.update', data: { score: 3, previousPhotoIds: ordered, photoIds: [b, c] } },
      { action: 'review.update', data: { score: 3, previousPhotoIds: [b, c], photoIds: [b, c] } },
      { action: 'review.update', data: { score: 3, previousPhotoIds: [b, c], photoIds: [] } },
    ]);
  });

  it('keeps concurrent text and score changes on a photo-only edit or retry', async () => {
    const author = await signIn(t);
    const id = await used(author, await w.room(), '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const path = `${API}/bookings/${id}/review`;
    expect((await review(author, id, { score: 3, body: 'Original' })).statusCode).toBe(200);
    const photoId = await stage(author, id);
    const photos = { photoIds: [photoId], expectedPhotoIds: [] };
    expect((await review(author, id, { score: 5, body: 'Updated elsewhere' })).statusCode).toBe(
      200,
    );
    const edit = await author.client.patch(path, photos);
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json<BookingOut>().review).toMatchObject({
      score: 5,
      body: 'Updated elsewhere',
      photos: [{ id: photoId }],
    });
    // An explicitly empty body clears the text; a retry of the photo request preserves it.
    expect((await author.client.patch(path, { body: '' })).statusCode).toBe(200);
    const retry = await author.client.patch(path, photos);
    expect(retry.json<BookingOut>().review).toMatchObject({ score: 5, body: '' });
    expect((await author.client.del(path)).statusCode).toBe(200);
    expect(errorCode(await author.client.patch(path, photos))).toBe('NOT_FOUND');
  });

  it('keeps a withdrawn photo out when an earlier edit arrives after a successful no-op retry', async () => {
    const author = await signIn(t);
    const id = await used(author, await w.room(), '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const path = `${API}/bookings/${id}/review`;
    expect((await review(author, id, { score: 3 })).statusCode).toBe(200);
    const photo = await stage(author, id);
    const editorId = crypto.randomUUID();
    const attempt = (sequence: number) => ({ editorId, sequence });
    const delayed = { editAttempt: attempt(1), photoIds: [photo], expectedPhotoIds: [], score: 1 };
    const retry = { editAttempt: attempt(2), photoIds: [], expectedPhotoIds: [] };
    expect((await author.client.patch(path, retry)).statusCode).toBe(200);
    const independent = await author.client.patch(path, {
      editAttempt: { editorId: crypto.randomUUID(), sequence: 1 },
      body: 'Other tab',
    });
    expect(independent.statusCode).toBe(200);
    for (const input of [delayed, retry]) {
      const result = await author.client.patch(path, input);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json<BookingOut>().review).toMatchObject({
        score: 3,
        body: 'Other tab',
        photos: [],
      });
    }
    expect((await author.client.get(thumb(photo))).statusCode).toBe(404);
    expect(
      await t.ctx.db.one(sql`select count(*) as n from audit_log
      where target_id = ${id} and action = 'review.update'`),
    ).toEqual({ n: 2 });

    expect((await author.client.del(path)).statusCode).toBe(200);
    const missing = await author.client.patch(path, delayed);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({
      error: { code: 'NOT_FOUND', data: { reviewDeleted: true } },
    });
    const create = { score: 4, createOnly: true, editAttempt: attempt(4) };
    expect((await review(author, id, create)).statusCode).toBe(200);
    const repeatedCreate = await review(author, id, create);
    expect(repeatedCreate.statusCode).toBe(409);
    expect(repeatedCreate.json()).toMatchObject({
      error: { code: 'CONFLICT', data: { score: 4 } },
    });
    const stale = await author.client.patch(path, { ...delayed, editAttempt: attempt(3) });
    expect(stale.json<BookingOut>().review).toMatchObject({ score: 4, body: '', photos: [] });
  });

  it('shares two processing slots across room and review photos and preserves quota when busy', async () => {
    const room = await w.room();
    const author = await signIn(t);
    const other = await signIn(t);
    const firstBooking = await used(author, room, '2026-12-08');
    const otherBooking = await used(other, room, '2026-12-09');
    await t.tdb.setClock('2026-12-09T03:00:00Z');
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } })
      .png()
      .toBuffer();
    const form = multipart('image/png', png);
    const cover = () =>
      w.school.client.put(`${API}/admin/rooms/${room}/photo`, form.payload, form.headers);
    const existing = await cover();
    expect(existing.statusCode, existing.body).toBe(200);
    const photoId = existing.json<{ photo: { id: string } }>().photo.id;

    const finishRead = Promise.withResolvers<Buffer>();
    const read = vi.fn(() => finishRead.promise);
    const delayed = stageReviewPhoto(
      t.ctx,
      { userId: other.userId, ip: other.client.ip, requestId: 'test', locale: 'zh-CN' },
      otherBooking,
      read,
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const resume = Promise.withResolvers<void>();
    const processPhoto = images.processPhoto;
    const hold = async (input: Buffer) => {
      await resume.promise;
      return processPhoto(input);
    };
    const decoding = vi
      .spyOn(images, 'processPhoto')
      .mockImplementationOnce(hold)
      .mockImplementationOnce(hold);
    const active = Promise.all([
      w.school.client.post(`${API}/admin/rooms/${room}/gallery`, form.payload, form.headers),
      upload(author, firstBooking, png),
    ]);
    try {
      await vi.waitFor(() => expect(decoding).toHaveBeenCalledTimes(2));
      const rejected = await upload(other, otherBooking, png);
      expect(rejected.statusCode).toBe(503);
      expect(errorCode(rejected)).toBe('BUSY');
      expect(errorCode(await cover())).toBe('BUSY');
      // Reading started before either conversion. Recheck capacity before charging quota.
      finishRead.resolve(png);
      await expect(delayed).rejects.toMatchObject({ code: 'BUSY' });
      expect(decoding).toHaveBeenCalledTimes(2);
      const key = `review-photo:${other.userId}`;
      expect(
        await t.ctx.db.one(sql`select count from rate_limits where key = ${key}`),
      ).toBeUndefined();
      expect((await other.client.get(thumb(photoId))).statusCode).toBe(200);
    } finally {
      finishRead.resolve(png);
      resume.resolve();
      decoding.mockRestore();
      await Promise.allSettled([delayed, active]);
    }
    expect((await active).map((r) => r.statusCode)).toEqual([200, 200]);
    expect((await upload(other, otherBooking, png)).statusCode).toBe(200);
  });

  it('bounds multipart readers per account and across photo routes and releases failed reads', async () => {
    const room = await w.room();
    const editor = await signIn(t, { schoolAdmin: true });
    const author = await signIn(t);
    const booking = await used(author, room, '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } })
      .png()
      .toBuffer();
    const good = multipart('image/png', png);
    const bad = multipart('text/plain', png);
    const headers = { ...bad.headers, 'x-test-slow-upload': '1' };
    const cover = `${API}/admin/rooms/${room}/photo`;
    const gallery = `${API}/admin/rooms/${room}/gallery`;
    const reviewPhotos = `${API}/bookings/${booking}/review/photos`;
    const resume = Promise.withResolvers<void>();
    const read = photos.uploadedImage;
    const reading = vi.spyOn(photos, 'uploadedImage').mockImplementation(async (req, reply) => {
      if (req.headers['x-test-slow-upload']) await resume.promise;
      return read(req, reply);
    });
    const slow = [
      w.school.client.put(cover, bad.payload, headers),
      w.school.client.post(gallery, bad.payload, headers),
    ];
    try {
      await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(2));
      const limited = await w.school.client.put(cover, good.payload, good.headers);
      expect(limited.statusCode).toBe(429);
      expect(errorCode(limited)).toBe('RATE_LIMITED');
      expect(reading).toHaveBeenCalledTimes(2);
      expect((await editor.client.put(cover, good.payload, good.headers)).statusCode).toBe(200);
      slow.push(
        author.client.post(reviewPhotos, bad.payload, headers),
        author.client.post(reviewPhotos, bad.payload, headers),
      );
      await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(5));
      expect(errorCode(await editor.client.put(cover, good.payload, good.headers))).toBe('BUSY');
      expect(reading).toHaveBeenCalledTimes(5);
    } finally {
      resume.resolve();
      await Promise.all(slow);
      reading.mockRestore();
    }
    expect((await Promise.all(slow)).map(errorCode)).toEqual(Array(4).fill('INVALID_IMAGE'));
    expect((await upload(author, booking, png)).statusCode).toBe(200);
    const key = `review-photo:${author.userId}`;
    expect(await t.ctx.db.one(sql`select count from rate_limits where key = ${key}`)).toEqual({
      count: 1,
    });
  });

  it('disconnects an unfinished multipart reader before returning an invalid media error', async () => {
    const raw = new PassThrough();
    const parser = new PassThrough();
    raw.pipe(parser);
    const part = new PassThrough();
    const request = {
      raw,
      isMultipart: () => true,
      files: async function* () {
        yield { mimetype: 'text/plain', file: part };
      },
    };
    const reply = { raw: new EventEmitter(), header: vi.fn() };
    const unpiped = vi.fn();
    parser.on('unpipe', unpiped);
    try {
      await expect(
        photos.uploadedImage(
          request as unknown as FastifyRequest,
          reply as unknown as FastifyReply,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
      expect(unpiped).toHaveBeenCalledOnce();
      expect(raw.isPaused()).toBe(true);
      expect(reply.header).toHaveBeenCalledWith('connection', 'close');
      expect(raw.destroyed).toBe(false);
      reply.raw.emit('finish');
      expect(raw.destroyed).toBe(true);
    } finally {
      raw.destroy();
      parser.destroy();
      part.destroy();
    }
  });

  it('stops reading an expired photo upload before charging quota and allows a retry', async () => {
    const author = await signIn(t);
    const booking = await used(author, await w.room(), '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const data = Buffer.from('photo body');
    const form = multipart('image/png', data);
    const body = new PassThrough();
    const started = Promise.withResolvers<IncomingMessage>();
    const read = photos.uploadedImage;
    const reader = vi.spyOn(photos, 'uploadedImage').mockImplementationOnce((req, reply) => {
      req.raw.once('data', () => started.resolve(req.raw));
      return read(req, reply);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const response = author.client.post(
        `${API}/bookings/${booking}/review/photos`,
        body,
        form.headers,
      );
      body.write(form.payload.subarray(0, form.payload.indexOf(data) + 1));
      const raw = await started.promise;
      await vi.advanceTimersByTimeAsync(90_000);
      body.write(data.subarray(1));
      await vi.advanceTimersByTimeAsync(30_000);
      const res = await response;
      expect(res.statusCode).toBe(408);
      expect(errorCode(res)).toBe('PHOTO_UPLOAD_TIMEOUT');
      expect(res.headers.connection).toBe('close');
      expect(raw.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      reader.mockRestore();
      body.destroy();
    }
    expect(
      await t.ctx.db.one(
        sql`select count from rate_limits where key = ${`review-photo:${author.userId}`}`,
      ),
    ).toBeUndefined();
    await stage(author, booking);
  });

  it('reserves the last daily photo upload across bookings before decoding', async () => {
    const room = await w.room();
    const author = await signIn(t);
    const reader = await signIn(t);
    const first = await used(author, room, '2026-12-08');
    const second = await used(author, room, '2026-12-09');
    const other = await used(reader, room, '2026-12-10');
    await t.tdb.setClock('2026-12-10T03:00:00Z');
    const existing = await stage(author, first);
    const key = `review-photo:${author.userId}`;
    await t.ctx.db.query(sql`
      update rate_limits set count = ${REVIEW_PHOTO_UPLOADS_PER_DAY - 1} where key = ${key}`);
    const png = await sharp({
      create: { width: 10, height: 10, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    const attempts = await Promise.all([upload(author, first, png), upload(author, second, png)]);
    expect(attempts.map((r) => r.statusCode).sort()).toEqual([200, 429]);
    expect(attempts.find((r) => r.statusCode === 429)!.json()).toMatchObject({
      error: { code: 'REVIEW_PHOTO_UPLOAD_LIMIT', params: { max: REVIEW_PHOTO_UPLOADS_PER_DAY } },
    });
    expect(
      await t.ctx.db.one(
        sql`select count(*)::int as n from files where created_by = ${author.userId}`,
      ),
    ).toEqual({ n: 2 });
    expect((await review(author, first, { score: 4, photoIds: [existing] })).statusCode).toBe(200);
    expect(errorCode(await upload(author, second, Buffer.from('unused')))).toBe(
      'REVIEW_PHOTO_UPLOAD_LIMIT',
    );
    expect((await upload(reader, other, png)).statusCode).toBe(200);
    await t.tdb.setClock('2026-12-11T03:00:01Z');
    expect(errorCode(await upload(author, second, Buffer.from('invalid image')))).toBe(
      'INVALID_IMAGE',
    );
    expect((await upload(author, second, png)).statusCode).toBe(200);
    expect(await t.ctx.db.one(sql`select count from rate_limits where key = ${key}`)).toEqual({
      count: 2,
    });
  });

  it('cleans abandoned and detached review files after a day and keeps both published variants', async () => {
    const room = await w.room();
    const author = await signIn(t);
    const id = await used(author, room, '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const draft = await stage(author, id);
    const published = await stage(author, id);
    await review(author, id, { score: 4, photoIds: [published] });
    await t.tdb.setClock('2026-12-09T02:59:00Z');
    await cleanup(t.ctx);
    const onDisk = (file: string, variant: 'large' | 'thumb') =>
      access(images.filePath(t.ctx.config.uploads.dir, file, variant));
    await expect(onDisk(draft, 'large')).resolves.toBeUndefined();
    await t.tdb.setClock('2026-12-09T03:01:00Z');
    await cleanup(t.ctx);
    for (const variant of ['large', 'thumb'] as const) {
      await expect(onDisk(draft, variant)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(onDisk(published, variant)).resolves.toBeUndefined();
    }
    await author.client.del(`${API}/bookings/${id}/review`);
    await cleanup(t.ctx);
    await expect(onDisk(published, 'thumb')).resolves.toBeUndefined();
    await t.tdb.setClock('2026-12-10T03:02:00Z');
    await cleanup(t.ctx);
    for (const variant of ['large', 'thumb'] as const) {
      await expect(onDisk(published, variant)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(
      await t.ctx.db.one(sql`
      select data from audit_log where target_id = ${id} and action = 'review.delete'`),
    ).toEqual({
      data: { previousPhotoIds: [published], photoIds: [] },
    });
  });

  it('lets room managers hide reviews, which leave the public list and rating', async () => {
    const room = await w.room();
    const manager = await signIn(t, { grants: [room] });
    const user = await signIn(t, { name: '丙' });
    const id = await used(user, room, '2026-12-08');
    await t.tdb.setClock('2026-12-08T03:00:00Z');
    const photoId = await stage(user, id);
    await review(user, id, { score: 1, body: '不当内容', photoIds: [photoId] });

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
        photos: [{ id: photoId }],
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
    expect((await outsider.client.get(thumb(photoId))).statusCode).toBe(404);
    for (const who of [manager, user])
      expect((await who.client.get(thumb(photoId))).statusCode).toBe(200);
    expect((await outsider.client.get(`${API}/rooms/${room}`)).json<RoomDetail>().rating).toEqual({
      average: null,
      count: 0,
    });
    // The author still sees their review, marked hidden; editing keeps it hidden.
    const mine = (await user.client.get(`${API}/bookings/${id}`)).json<BookingOut>();
    expect(mine.review).toMatchObject({
      score: 1,
      body: '不当内容',
      hidden: true,
      photos: [{ id: photoId }],
    });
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
    expect((await outsider.client.get(thumb(photoId))).statusCode).toBe(200);
    const removed = await user.client.del(`${API}/bookings/${id}/review`);
    expect(removed.statusCode, removed.body).toBe(200);
    for (const who of [manager, user, outsider])
      expect((await who.client.get(thumb(photoId))).statusCode).toBe(404);
  });

  it('stops counting a review once its session is recorded as a no-show', async () => {
    const room = await w.room({ checkin: { mode: 'app' } });
    const manager = await signIn(t, { grants: [room] });
    const user = await signIn(t);
    const id = await used(user, room, '2026-12-14'); // 08:00 campus time = 00:00Z
    await t.tdb.setClock('2026-12-14T00:05:00Z');
    expect((await user.client.post(`${API}/bookings/${id}/checkin`, {})).statusCode).toBe(200);
    await t.tdb.setClock('2026-12-14T03:00:00Z');
    const photoId = await stage(user, id);
    const outsider = await signIn(t);
    expect(
      (await review(user, id, { score: 5, body: '很好', photoIds: [photoId] })).statusCode,
    ).toBe(200);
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
    expect((await outsider.client.get(thumb(photoId))).statusCode).toBe(404);
    for (const who of [manager, user])
      expect((await who.client.get(thumb(photoId))).statusCode).toBe(200);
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
    expect((await outsider.client.get(thumb(photoId))).statusCode).toBe(200);
    expect(await listed()).toMatchObject({ count: 1, average: 5 });
    expect(await rating()).toEqual({ average: 5, count: 1 });
    expect(await totals()).toMatchObject({
      bookings: { total: 1 },
      rating: { average: 5, count: 1 },
    });
    expect(await moderated()).toMatchObject([{ bookingId: id, noShow: false }]);
  });
});
