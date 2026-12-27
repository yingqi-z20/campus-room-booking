import { once } from 'node:events';
import { IncomingMessage, request, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { json } from 'node:stream/consumers';
import type { BatchResult, BookingOut, ItemResults } from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Database, sql } from '../src/db/client.ts';
import { createMetrics } from '../src/metrics.ts';
import { BookingAdmission } from '../src/modules/bookings/admission.ts';
import { submitBooking } from '../src/modules/bookings/submit.ts';
import {
  API,
  createTestApp,
  errorCode,
  lockWaiters,
  signIn,
  TEST_ORIGIN,
  type Client,
  type TestApp,
} from './support/app.ts';
import { createTestDb } from './support/db.ts';
import {
  book,
  createBookingApp,
  createWorld,
  NOW,
  preview,
  submitBody,
  type World,
} from './support/world.ts';

let t: TestApp;
let w: World;
const path = `${API}/bookings`;
const slot = (roomId: string) => ({ roomId, day: '2026-12-10', start: 480, end: 570 });
const automatic = () => w.room({ rules: { approvalMode: 'auto' } });
const response = () => new ServerResponse(new IncomingMessage(new Socket()));

async function expectStalledBodyClosed(origin: string, endpoint: string, client?: Client) {
  const upload = request(new URL(endpoint, origin), {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: {
      origin: TEST_ORIGIN,
      'content-type': 'application/json',
      'content-length': 100,
      connection: 'keep-alive',
      ...(client && {
        cookie: [...client.jar].map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': client.csrfToken!,
      }),
    },
  });
  try {
    const response = once(upload, 'response');
    upload.write('{"rows":');
    const [res] = (await response) as [IncomingMessage];
    const closed = once(res.socket, 'close');
    expect(res.statusCode).toBe(503);
    expect(res.headers.connection).toBe('close');
    expect(res.headers['retry-after']).toBe('1');
    expect(await json(res)).toMatchObject({ error: { code: 'BUSY' } });
    await closed;
  } finally {
    upload.destroy();
  }
}

beforeAll(async () => {
  t = await createBookingApp({
    BOOKING_MAX_IN_FLIGHT: '3',
    BOOKING_SUBMIT_CONCURRENCY: '1',
    BOOKING_QUEUE_TIMEOUT_MS: '600',
  });
  w = await createWorld(t);
});

afterEach(async () => {
  vi.useRealTimers();
  await t.tdb.setClock(NOW);
});
afterAll(async () => {
  await t.close();
});

it('reports actual pool checkout timeouts for sessions and transactions, separate from SQL errors', async () => {
  const tdb = await createTestDb({ poolMax: 1 });
  const app = await createTestApp({}, { tdb });
  const { db } = tdb;
  try {
    const { client } = await signIn(app);
    const holder = await db.pool.connect();
    try {
      db.pool.options.connectionTimeoutMillis = 40;
      const work = vi.fn(async () => undefined);
      await expect(db.tx(work)).rejects.toMatchObject({ code: 'BUSY' });
      expect(work).not.toHaveBeenCalled();
      const res = await client.get(`${API}/auth/session`);
      expect(res.statusCode).toBe(503);
      expect(errorCode(res)).toBe('BUSY');
      expect(res.headers['retry-after']).toBe('1');
      // Here the pool timeout wins the race with the incomplete body's deadline.
      const origin = await app.app.listen({ host: '127.0.0.1', port: 0 });
      await expectStalledBodyClosed(origin, path, client);
    } finally {
      holder.release();
    }
    // Even a matching error message from a SQL statement is not a checkout timeout.
    await expect(
      db.query(sql`do $$ begin
      raise exception 'timeout exceeded when trying to connect';
    end $$`),
    ).rejects.toMatchObject({ code: 'P0001' });
    expect(db.stats).toMatchObject({ poolTimeouts: 3, busy: 0 });
    expect((await client.get(`${API}/auth/session`)).statusCode).toBe(200);
    expect(await app.ctx.metrics.registry.metrics()).toMatch(/rooms_db_pool_timeouts\{.*\} 3/);
  } finally {
    await app.close();
    await tdb.drop();
  }
});

it('keeps long manual waits and request durations in finite histogram buckets', async () => {
  const { bookingWait, httpDuration } = createMetrics(t.ctx.db, 'api');
  const labels = { method: 'POST', route: path, status: '200' };
  bookingWait.observe({ stage: 'manual' }, 90);
  bookingWait.observe({ stage: 'manual' }, 120.01);
  httpDuration.observe(labels, 25);
  httpDuration.observe(labels, 150);
  const waits = (await bookingWait.get()).values;
  const requests = (await httpDuration.get()).values;
  expect(waits).toContainEqual(
    expect.objectContaining({ labels: { stage: 'manual', le: 90 }, value: 1 }),
  );
  expect(waits).toContainEqual(
    expect.objectContaining({ labels: { stage: 'manual', le: 125 }, value: 2 }),
  );
  expect(requests).toContainEqual(
    expect.objectContaining({ labels: { ...labels, le: 30 }, value: 1 }),
  );
  expect(requests).toContainEqual(
    expect.objectContaining({ labels: { ...labels, le: 150 }, value: 2 }),
  );
});

describe('booking admission', () => {
  it('closes stalled JSON bodies and admits a retry on both endpoints', async () => {
    const app = await createTestApp(
      { BOOKING_MAX_IN_FLIGHT: '1', BOOKING_QUEUE_TIMEOUT_MS: '250' },
      { tdb: t.tdb },
    );
    try {
      const { client } = await signIn(app);
      const rows = [slot(await automatic())];
      const body = submitBody(await preview(client, rows));
      const origin = await app.app.listen({ host: '127.0.0.1', port: 0 });
      for (const endpoint of [`${path}/preview`, path]) {
        // Include an anonymous preview: there is no session stage to time out.
        await expectStalledBodyClosed(origin, endpoint, endpoint === path ? client : undefined);
        const retry = await client.post(
          endpoint,
          endpoint === path ? body : { rows, attendees: 5 },
        );
        expect(retry.statusCode, retry.body).toBe(200);
      }
      const { values } = await app.ctx.metrics.bookingRejected.get();
      expect(values).toMatchObject([
        { labels: { stage: 'preview', reason: 'body_timeout' }, value: 1 },
        { labels: { stage: 'submit', reason: 'body_timeout' }, value: 1 },
      ]);
    } finally {
      await app.close();
    }
  });

  it('closes incomplete bodies while sessions wait for a connection and a scheduler slot', async () => {
    const tdb = await createTestDb({ poolMax: 2 });
    const app = await createTestApp(
      { DATABASE_POOL_MAX: '2', BOOKING_MAX_IN_FLIGHT: '1', BOOKING_QUEUE_TIMEOUT_MS: '300' },
      { tdb },
    );
    const { pool } = tdb.db;
    try {
      const world = await createWorld(app);
      const { client } = await signIn(app);
      const rows = [slot(await world.room())];
      const origin = await app.app.listen({ host: '127.0.0.1', port: 0 });
      const holders = await Promise.all([pool.connect(), pool.connect()]);
      const queries = holders.map((c) => vi.spyOn(c, 'query'));
      try {
        // One session can be dispatched. Neither body may have to wait for pool release.
        await Promise.all([
          expectStalledBodyClosed(origin, path, client),
          expectStalledBodyClosed(origin, `${path}/preview`, client),
        ]);
        expect(pool.waitingCount).toBe(1);
      } finally {
        for (const c of holders) c.release();
      }
      await vi.waitFor(() => expect(pool.idleCount).toBe(2));
      for (const query of queries) {
        expect(query).not.toHaveBeenCalled();
        query.mockRestore();
      }
      const { values } = await app.ctx.metrics.bookingRejected.get();
      // The queued session shares the body's deadline. Only the first timer counts.
      expect(values.reduce((n, v) => n + v.value, 0)).toBe(2);
      const reasons = values.map(({ labels }) => 'reason' in labels && labels.reason);
      expect(reasons.sort()).toEqual([
        'body_timeout',
        expect.stringMatching(/^(body_timeout|timeout)$/),
      ]);
      const body = submitBody(await preview(client, rows));
      expect((await client.post(path, body)).statusCode).toBe(200);
    } finally {
      await app.close();
      await tdb.drop();
    }
  });

  it.each([
    ['classify', 'disconnect'],
    ['classify', 'timeout'],
    ['auto', 'disconnect'],
    ['auto', 'timeout'],
  ])('skips %s SQL after a %s during pool checkout', async (stage, reason) => {
    const { client, userId } = await signIn(t);
    const actor = { userId, ip: client.ip, requestId: 'checkout', locale: 'zh-CN' } as const;
    // A late classification must not switch to the longer manual deadline.
    const roomId = stage === 'classify' ? await w.room() : await automatic();
    const body = submitBody(await preview(client, [slot(roomId)]));
    const db = new Database({
      url: t.tdb.url,
      max: 1,
      applicationName: 'checkout',
      log: t.ctx.log,
    });
    const ctx = { ...t.ctx, db, metrics: createMetrics(db, 'api') };
    const gate = new BookingAdmission(ctx.config, ctx.metrics);
    const socket = response();
    try {
      const hold = await db.pool.connect();
      vi.useFakeTimers({ toFake: ['performance'] });
      const submission = submitBooking(ctx, actor, body, gate.enter('submit', socket));
      let other = hold;
      if (stage === 'auto') {
        // Queue another checkout behind classification so only the write has to wait.
        const next = db.pool.connect();
        hold.release();
        other = await next;
      }
      const query = vi.spyOn(other, 'query');
      try {
        await vi.waitFor(() => expect(db.pool.waitingCount).toBe(1));
        if (reason === 'disconnect') socket.emit('close');
        else vi.advanceTimersByTime(ctx.config.booking.queueTimeoutMs);
      } finally {
        other.release();
      }
      await expect(submission).rejects.toMatchObject({ code: 'BUSY' });
      vi.useRealTimers();
      expect(query).not.toHaveBeenCalled();
      query.mockRestore();
      expect(db.pool.idleCount).toBe(1);
      expect((await ctx.metrics.bookingRejected.get()).values).toMatchObject([
        { labels: { stage, reason }, value: 1 },
      ]);
      expect(
        await db.one(sql`select id from booking_batches where user_id = ${userId}`),
      ).toBeUndefined();
      expect((await client.post(path, body)).statusCode).toBe(200);
    } finally {
      await db.close();
    }
  });

  it('keeps the transaction retry policy after the first BEGIN even on disconnect', async () => {
    const gate = new BookingAdmission(t.ctx.config, t.ctx.metrics);
    const socket = response();
    let attempts = 0;
    const result = await gate.enter('submit', socket)('manual', (beforeBegin) =>
      t.ctx.db.tx(
        async (tx) => {
          if (++attempts === 1) {
            socket.emit('close');
            await tx.query(sql`do $$ begin raise serialization_failure; end $$`);
          }
          return tx.one(sql`select 1 as saved`);
        },
        { beforeBegin },
      ),
    );
    expect(attempts).toBe(2);
    expect(result).toEqual({ saved: 1 });
  });

  it('does not leak or double-release an entry when a socket closes', () => {
    const gate = new BookingAdmission(
      { ...t.ctx.config, booking: { ...t.ctx.config.booking, maxInFlight: 1 } },
      t.ctx.metrics,
    );
    const gone = response();
    gone.destroy();
    expect(() => gate.enter('submit', gone)).toThrow('BUSY');
    const current = response();
    gate.enter('submit', current);
    current.emit('finish');
    current.emit('close');
    gate.enter('submit', response());
    expect(() => gate.enter('submit', response())).toThrow('BUSY');
    expect(() => gate.enter('preview', response())).not.toThrow();
  });

  it('bounds the long queue without aborting a transaction already in progress', async () => {
    vi.useFakeTimers();
    const gate = new BookingAdmission(t.ctx.config, t.ctx.metrics);
    const hold = Promise.withResolvers<string>();
    const active = gate.enter('submit', response())('manual', () => hold.promise);
    const work = vi.fn(async () => 'late');
    const waiting = gate.enter('submit', response())('manual', work);
    const timeout = expect(waiting).rejects.toMatchObject({ code: 'BUSY' });
    await vi.advanceTimersByTimeAsync(t.ctx.config.booking.manualQueueTimeoutMs + 1);
    await timeout;
    hold.resolve('saved');
    await expect(active).resolves.toBe('saved');
    expect(work).not.toHaveBeenCalled();
  });

  it('drops disconnected waiters but does not recycle a disconnected writer until it finishes', async () => {
    const gate = new BookingAdmission(t.ctx.config, t.ctx.metrics);
    const active = response();
    const queued = response();
    const pending = Promise.withResolvers<void>();
    const first = gate.enter('submit', active)('auto', () => pending.promise);
    const work = vi.fn(async () => 'done');
    const second = gate.enter('submit', queued)('manual', work);
    const third = gate.enter('submit', response())('auto', work);
    queued.emit('close');
    active.emit('close');
    await expect(second).rejects.toMatchObject({ code: 'BUSY' });
    expect(work).not.toHaveBeenCalled();
    pending.resolve();
    await first;
    await expect(third).resolves.toBe('done');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('shares the pool budget and does not restart the deadline after classification', async () => {
    vi.useFakeTimers();
    const gate = new BookingAdmission(
      { ...t.ctx.config, db: { ...t.ctx.config.db, poolMax: 2 } },
      t.ctx.metrics,
    );
    const run = gate.enter('submit', response());
    await run('session', async () => undefined);
    await vi.advanceTimersByTimeAsync(400);
    await run('classify', async () => undefined);
    const hold = Promise.withResolvers<void>();
    const precheck = gate.enter('preview', response())('preview', () => hold.promise);
    const write = vi.fn(async () => 'saved');
    const rejected = expect(run('auto', write)).rejects.toMatchObject({ code: 'BUSY' });
    await vi.advanceTimersByTimeAsync(201);
    await rejected;
    hold.resolve();
    await precheck;
    expect(write).not.toHaveBeenCalled();
  });

  it('lets both submission classes make progress and releases capacity after failure', async () => {
    const gate = new BookingAdmission(t.ctx.config, t.ctx.metrics);
    const hold = Promise.withResolvers<void>();
    const first = gate.enter('submit', response())('auto', () => hold.promise);
    const order: string[] = [];
    const auto = gate.enter('submit', response())('auto', async () => order.push('auto'));
    const manual = gate.enter('submit', response())('manual', async () => {
      order.push('manual');
      throw new Error('write failed');
    });
    hold.resolve();
    await expect(manual).rejects.toThrow('write failed');
    await Promise.all([first, auto]);
    expect(order).toEqual(['manual', 'auto']);
  });

  it('expires only the short submission and keeps other endpoints available while full', async () => {
    const { client } = await signIn(t);
    const hot = slot(await w.room());
    const quick = slot(await automatic());
    const mixed = [slot(await automatic()), slot(await w.room())];
    const body = async (rows: typeof mixed) => submitBody(await preview(client, rows));
    const blocker = await body([hot]);
    const short = await body([quick]);
    const long = await body(mixed);
    const unrelated = w.school.client;
    const room = await w.room({ rules: { approvalMode: 'auto' }, checkin: { mode: 'app' } });
    const { bookingIds } = await book(unrelated, [
      { ...slot(room), day: '2026-12-08' },
      { ...slot(room), day: '2026-12-09' },
    ]);
    await t.tdb.setClock('2026-12-07T23:50:00Z');

    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from rooms where id = $1 for no key update', [hot.roomId]);
      const busy = client.post(path, blocker);
      await lockWaiters(t);
      const slow = client.post(path, long);
      const fast = client.post(path, short);
      await vi.waitFor(async () => {
        const { values } = await t.ctx.metrics.bookingWaiting.get();
        expect(
          values
            .filter((v) => v.value === 1)
            .map((v) => v.labels.stage)
            .sort(),
        ).toEqual(['auto', 'manual']);
      });
      const full = await client.post(path, short);
      expect(full.statusCode).toBe(503);
      expect(errorCode(full)).toBe('BUSY');
      expect(full.headers['retry-after']).toBe('1');
      expect((await unrelated.get(`${API}/auth/session`)).statusCode).toBe(200);
      expect((await preview(unrelated, [quick])).summary.auto).toBe(1);
      const check = await unrelated.post(`${path}/${bookingIds[0]}/checkin`, {});
      expect(check.json<BookingOut>().checkin.attendance).toBe('checked_in');
      const cancel = await unrelated.post(`${path}/cancel`, { ids: [bookingIds[1]] });
      expect(cancel.json<ItemResults>().succeeded).toBe(1);

      const expired = await fast;
      expect(expired.statusCode).toBe(503);
      expect(errorCode(expired)).toBe('BUSY');
      await holder.query('commit');
      expect((await busy).json<BatchResult>().pending).toBe(1);
      expect((await slow).json<BatchResult>()).toMatchObject({ pending: 1, approved: 1 });
      expect(
        await t.ctx.db.one(sql`select id from bookings where room_id = ${quick.roomId}`),
      ).toBeUndefined();
      expect((await client.post(path, short)).json<BatchResult>().approved).toBe(1);
      const { values } = await t.ctx.metrics.bookingRejected.get();
      expect(values.map((v) => v.labels)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'submit', reason: 'full' }),
          expect.objectContaining({ stage: 'auto', reason: 'timeout' }),
        ]),
      );
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });
});

describe('automatic conflicts and replays', () => {
  const earlyCount = async () =>
    (await t.ctx.metrics.bookingEarlyConflicts.get()).values[0]?.value ?? 0;

  it('replays the winner and returns the complete new preview without waiting for the room lock', async () => {
    const { client } = await signIn(t);
    const other = w.school.client;
    const row = slot(await automatic());
    const winning = submitBody(await preview(client, [row]));
    const losing = submitBody(await preview(other, [row]));
    const results = await Promise.all([client.post(path, winning), client.post(path, winning)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(results[0]?.json()).toEqual(results[1]?.json());
    const before = await earlyCount();
    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from rooms where id = $1 for no key update', [row.roomId]);
      expect((await client.post(path, winning)).json()).toEqual(results[0]?.json());
      const mismatch = await client.post(path, { ...winning, purpose: '不同用途' });
      expect(errorCode(mismatch)).toBe('IDEMPOTENCY_MISMATCH');
      const stale = await other.post(path, losing);
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({
        error: { code: 'STALE_PREVIEW', data: await preview(other, [row]) },
      });
      expect(await earlyCount()).toBe(before + 1);
    } finally {
      await holder.query('rollback');
      holder.release();
    }
    for (const extra of [{ onlyAvailable: true }, { attachmentId: row.roomId }]) {
      expect(errorCode(await other.post(path, { ...losing, ...extra }))).toBe('STALE_PREVIEW');
    }
    expect(await earlyCount()).toBe(before + 1);
  });

  it('returns to locked submission when the occupant cancels between the probe and recheck', async () => {
    const { client } = await signIn(t);
    const row = slot(await automatic());
    const body = submitBody(await preview(client, [row]));
    const first = await book(w.school.client, [row]);
    const before = await earlyCount();
    const holder = await t.ctx.db.pool.connect();
    try {
      // Pause the first context read, after the overlap probe but before reading active bookings.
      await holder.query('begin');
      await holder.query('lock table booking_restrictions in access exclusive mode');
      const submission = client.post(path, body);
      await lockWaiters(t);
      const cancel = await w.school.client.post(`${path}/cancel`, { ids: first.bookingIds });
      expect(cancel.json<ItemResults>().succeeded).toBe(1);
      await holder.query('commit');
      expect((await submission).json<BatchResult>().approved).toBe(1);
      expect(await earlyCount()).toBe(before);
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  it('classifies all requested rooms even with onlyAvailable, then rechecks rules after waiting', async () => {
    const { client } = await signIn(t);
    const hot = slot(await automatic());
    const manual = slot(await w.room());
    const auto = slot(await automatic());
    const blocked = { ...manual, day: '2026-12-12' }; // Saturday
    const blocker = submitBody(await preview(client, [hot]));
    const mixed = submitBody(await preview(client, [auto, blocked]), { onlyAvailable: true });
    const pending = submitBody(await preview(client, [manual]));
    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from rooms where id = $1 for no key update', [hot.roomId]);
      const first = client.post(path, blocker);
      await lockWaiters(t);
      const second = client.post(path, mixed);
      const third = client.post(path, pending);
      await vi.waitFor(async () => {
        const { values } = await t.ctx.metrics.bookingWaiting.get();
        expect(values.find((v) => v.labels.stage === 'manual')?.value).toBe(2);
      });
      const change = await w.school.client.post(`${API}/admin/rooms/rules`, {
        roomIds: [manual.roomId],
        rules: { approvalMode: 'auto' },
      });
      expect(change.statusCode, change.body).toBe(200);
      await holder.query('commit');
      expect((await first).statusCode).toBe(200);
      expect((await second).json<BatchResult>()).toMatchObject({ approved: 1, pending: 0 });
      expect((await third).json()).toMatchObject({
        error: { code: 'STALE_PREVIEW', data: { rows: [{ class: 'auto' }] } },
      });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });
});
