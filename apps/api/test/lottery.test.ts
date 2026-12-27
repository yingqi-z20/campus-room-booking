import type { LotteryPlan, LotteryResult } from '@rooms/shared/contracts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import {
  arbitrateInOrder,
  type ApprovalContext,
  type PendingCandidate,
} from '../src/modules/bookings/arbiter.ts';
import { lotteryGroups, shuffle } from '../src/modules/bookings/lottery-draw.ts';
import { API, errorCode, lockWaiters, signIn, type Client, type TestApp } from './support/app.ts';
import { insertBooking, seedBatch, seedUser } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  notificationsOf,
  NOW,
  SLOTS,
  statusOf,
  type World,
} from './support/world.ts';

const path = `${API}/admin/bookings/lottery`;
const day = '2026-12-08';
let t: TestApp;
let w: World;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
});
afterAll(async () => {
  await t.close();
});

async function request(roomId: string, start = 480, end = 570, attendees = 1) {
  const who = await signIn(t);
  const result = await book(who.client, [{ roomId, day, start, end }], { attendees });
  return { ...who, id: result.bookingIds[0]! };
}

async function plan(ids: string[], client = w.school.client) {
  const res = await client.post(`${path}/plan`, { ids });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<LotteryPlan>();
}

const apply = (ids: string[], token: string, client: Client = w.school.client) =>
  client.post(`${path}/apply`, { ids, token });

it('uses each of the six orders once and keeps compatible short bookings', () => {
  const row = (id: string, start: number, end: number): PendingCandidate => ({
    id,
    room_id: 'room',
    day,
    user_id: id,
    start_min: start,
    end_min: end,
    starts_at: new Date(1),
    created_at: new Date(0),
    attendees: 1,
  });
  const input: ApprovalContext = {
    rooms: new Map([['room', { enabled: true, capacity: 10 }]]),
    approved: new Map(),
    slots: () => SLOTS,
    now: new Date(0),
  };
  const a = row('a', 480, 570),
    b = row('b', 480, 660),
    c = row('c', 570, 660);
  const rows = [a, b, c, row('d', 840, 930)];
  expect(lotteryGroups(rows, new Set(['a']), input).groups).toEqual([[a, b, c]]);
  expect(lotteryGroups([a, c], new Set(['a', 'c']), input).groups).toEqual([]);
  const orders = new Set<string>();
  const results: string[] = [];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 2; j++) {
      const order = shuffle([a, b, c], (limit) => (limit === 3 ? i : j));
      orders.add(order.map((r) => r.id).join(''));
      const out = arbitrateInOrder({ ...input, approved: new Map() }, order);
      results.push(
        out.approve
          .map((r) => r.id)
          .sort()
          .join(''),
      );
    }
  }
  expect(orders.size).toBe(6);
  expect(results.sort()).toEqual(['ac', 'ac', 'ac', 'ac', 'b', 'b']);
});

it('expands a selected end of a chain, skips unrelated requests and records each rank', async () => {
  const id = await w.room();
  const manager = await signIn(t, { grants: [id] });
  const a = await request(id),
    b = await request(id, 480, 660),
    c = await request(id, 570, 660);
  const d = await request(id, 840, 930);
  const ids = [a.id, d.id, a.id];
  const p = await plan(ids, manager.client);
  expect(p.groups.map((g) => g.map((x) => x.id))).toEqual([[a.id, b.id, c.id]]);
  expect(p.skipped).toEqual([d.id]);
  expect(await plan(ids.toReversed(), manager.client)).toEqual(p);
  expect(await notificationsOf(t, a.userId)).toEqual([]);
  const res = await apply(ids, p.token, manager.client);
  expect(res.statusCode, res.body).toBe(200);
  const result = res.json<LotteryResult>();
  const group = result.groups[0]!;
  expect(group.approved).toEqual(group.approved.includes(b.id) ? [b.id] : [a.id, c.id]);
  const logs = await t.ctx.db.query<{
    target_id: string;
    data: { rank: number; result: string };
  }>(sql`
    select target_id, data from audit_log where data->>'drawId' = ${result.drawId} order by data->>'rank'`);
  expect(logs.map((l) => l.data.rank)).toEqual([1, 2, 3]);
  expect(group.approved).toContain(logs[0]!.target_id);
  for (const who of [a, b, c]) {
    const won = group.approved.includes(who.id);
    expect((await statusOf(t, who.id))?.status).toBe(won ? 'approved' : 'rejected');
    expect((await notificationsOf(t, who.userId)).map((n) => n.type)).toEqual([
      won ? 'booking_approved' : 'booking_rejected',
    ]);
  }
  expect((await statusOf(t, d.id))?.status).toBe('pending');
  expect(errorCode(await apply(ids, p.token, manager.client))).toBe('STALE_PLAN');
});

it('invalidates the whole preview for a same-size replacement or new participant', async () => {
  const r = await w.room(),
    s = await w.room();
  const a = await request(r),
    b = await request(r),
    c = await request(s),
    d = await request(s);
  const ids = [a.id, c.id];
  const first = await plan(ids);
  await b.client.post(`${API}/bookings/cancel`, { ids: [b.id] });
  const e = await request(r);
  const second = await plan(ids);
  expect(first.token).not.toBe(second.token);
  expect(errorCode(await apply(ids, first.token))).toBe('STALE_PLAN');
  const f = await request(r);
  expect(errorCode(await apply(ids, second.token))).toBe('STALE_PLAN');
  for (const who of [a, c, d, e, f]) {
    expect((await statusOf(t, who.id))?.status).toBe('pending');
    expect(await notificationsOf(t, who.userId)).toEqual([]);
  }
  const current = await plan(ids);
  const out = await apply(ids, current.token);
  expect(out.statusCode, out.body).toBe(200);
  expect(out.json<LotteryResult>().groups.map((g) => g.approved.length)).toEqual([1, 1]);
});

it('does not draw singletons or silently substitute a withdrawn selection', async () => {
  const r = await w.room();
  const a = await request(r);
  const ids = [a.id];
  const empty = await plan(ids);
  expect(empty).toMatchObject({ groups: [], skipped: ids });
  expect(errorCode(await apply(ids, empty.token))).toBe('STALE_PLAN');
  const b = await request(r);
  await request(r);
  const p = await plan(ids);
  await a.client.post(`${API}/bookings/cancel`, { ids });
  expect(errorCode(await apply(ids, p.token))).toBe('STALE_PLAN');
  expect(await plan(ids)).toMatchObject({ groups: [], skipped: ids });
  expect((await statusOf(t, b.id))?.status).toBe('pending');
});

it('keeps ineligible bridges out of the draw and displaces them exactly once', async () => {
  const r = await w.room();
  const a = await request(r);
  await request(r);
  const b = await request(r, 570, 660);
  await request(r, 570, 660);
  const long = await request(r, 480, 660, 25);
  const ids = [a.id, b.id];
  const original = await plan(ids);
  expect(original.groups).toHaveLength(1);
  await t.ctx.db.query(sql`update rooms set capacity = 10 where id = ${r}`);
  expect(errorCode(await apply(ids, original.token))).toBe('STALE_PLAN');
  const p = await plan(ids);
  expect(p.groups.map((g) => g.length)).toEqual([2, 2]);
  expect(p.affected.map((x) => x.id)).toEqual([long.id]);
  const out = await apply(ids, p.token);
  expect(out.statusCode, out.body).toBe(200);
  expect(out.json<LotteryResult>().superseded).toEqual([long.id]);
  expect(await notificationsOf(t, long.userId)).toMatchObject([
    { type: 'booking_rejected', payload: { count: 1 } },
  ]);
  const logs = await t.ctx.db.query<{ data: object }>(sql`
    select data from audit_log where target_id = ${long.id} and action = 'booking.superseded'`);
  expect(logs).toHaveLength(1);
  expect(logs[0]?.data).not.toHaveProperty('rank');
});

it('allows only one concurrent draw and rejects an unauthorized batch', async () => {
  const r = await w.room(),
    other = await w.room();
  const manager = await signIn(t, { grants: [r] });
  const a = await request(r),
    b = await request(r),
    c = await request(other);
  const ids = [a.id];
  const outside = [a.id, c.id];
  expect((await manager.client.post(`${path}/plan`, { ids: outside })).statusCode).toBe(403);
  expect((await apply(outside, 'invalid', manager.client)).statusCode).toBe(403);
  const [p, q] = await Promise.all([plan(ids), plan(ids, manager.client)]);
  const responses = await Promise.all([apply(ids, p.token), apply(ids, q.token, manager.client)]);
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  for (const who of [a, b]) expect(await notificationsOf(t, who.userId)).toHaveLength(1);
});

it('checks management access after waiting on a booking lock', async () => {
  const r = await w.room();
  const manager = await signIn(t, { grants: [r] });
  const a = await request(r),
    b = await request(r);
  const p = await plan([a.id], manager.client);
  const holder = await t.ctx.db.pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from bookings where id=$1 for update', [b.id]);
    await holder.query('delete from room_grants where user_id=$1 and room_id=$2', [
      manager.userId,
      r,
    ]);
    const waiting = apply([a.id], p.token, manager.client);
    await lockWaiters(t);
    await holder.query('commit');
    expect((await waiting).statusCode).toBe(403);
    expect((await statusOf(t, a.id))?.status).toBe('pending');
    expect((await statusOf(t, b.id))?.status).toBe('pending');
  } finally {
    await holder.query('rollback');
    holder.release();
  }
});

it('invalidates the preview when an applicant is renamed during a booking lock wait', async () => {
  const r = await w.room();
  const a = await request(r),
    b = await request(r);
  const ids = [a.id];
  const p = await plan(ids);
  const holder = await t.ctx.db.pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from bookings where id=$1 for update', [b.id]);
    const waiting = apply(ids, p.token);
    await lockWaiters(t);
    await holder.query('update users set name=$1 where id=$2', ['新姓名', b.userId]);
    await holder.query('commit');
    expect(errorCode(await waiting)).toBe('STALE_PLAN');
    for (const who of [a, b]) {
      expect((await statusOf(t, who.id))?.status).toBe('pending');
      expect(await notificationsOf(t, who.userId)).toEqual([]);
    }
    const refreshed = await plan(ids);
    expect(refreshed.token).not.toBe(p.token);
    expect(refreshed.groups.flat().find((e) => e.id === b.id)?.applicant.name).toBe('新姓名');
    expect((await apply(ids, refreshed.token)).statusCode).toBe(200);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
});

it('stops the entire draw when one group starts while waiting for a booking lock', async () => {
  const r = await w.room();
  const early = [await request(r), await request(r)];
  const late = [await request(r, 570, 660), await request(r, 570, 660)];
  const ids = [early[0]!.id, late[0]!.id];
  const p = await plan(ids);
  expect(p.groups).toHaveLength(2);
  const holder = await t.ctx.db.pool.connect();
  try {
    await holder.query('begin');
    await holder.query('select id from bookings where id=$1 for update', [early[1]!.id]);
    const waiting = apply(ids, p.token);
    await lockWaiters(t);
    await t.tdb.setClock('2026-12-08T00:00:00Z');
    await holder.query('commit');
    expect(errorCode(await waiting)).toBe('STALE_PLAN');
    for (const who of [...early, ...late]) {
      expect((await statusOf(t, who.id))?.status).toBe('pending');
    }
    const refreshed = await plan(ids);
    expect(refreshed.skipped).toEqual([early[0]!.id]);
    expect(refreshed.groups.map((g) => g.map((b) => b.id))).toEqual([late.map((b) => b.id)]);
  } finally {
    await holder.query('rollback');
    holder.release();
    await t.tdb.setClock(NOW);
  }
});

it('rolls back approvals in every room if rejection fails after the winners are written', async () => {
  const r = await w.room(),
    s = await w.room();
  const people = [await request(r), await request(r), await request(s), await request(s)];
  const ids = people.map((who) => who.id);
  const p = await plan(ids);
  await t.ctx.db.query(sql`create function refuse_lottery() returns trigger language plpgsql as $$
    begin raise exception 'lottery rollback test'; end $$`);
  await t.ctx.db.query(sql`create trigger refuse_lottery before update on bookings
    for each row when (new.status = 'rejected') execute function refuse_lottery()`);
  try {
    expect((await apply(ids, p.token)).statusCode).toBe(500);
    for (const who of people) {
      expect((await statusOf(t, who.id))?.status).toBe('pending');
      expect(await notificationsOf(t, who.userId)).toEqual([]);
    }
    expect(
      await t.ctx.db.query(
        sql`select id from audit_log where room_id in (${r},${s}) and data ? 'drawId'`,
      ),
    ).toEqual([]);
  } finally {
    await t.ctx.db.query(sql`drop trigger refuse_lottery on bookings`);
    await t.ctx.db.query(sql`drop function refuse_lottery()`);
  }
});

it('draws an entire group larger than the selection limit from one starting point', async () => {
  const roomId = await w.room();
  const db = t.ctx.db;
  const userId = await seedUser(db);
  const batchId = await seedBatch(db, userId);
  const id = await insertBooking(db, { roomId, day, start: 480, end: 570, userId, batchId });
  await db.query(sql`insert into bookings (id,batch_id,user_id,room_id,day,start_min,end_min,status,attendees)
    select uuidv7(), ${batchId}, ${userId}, ${roomId}, ${day}, 480,570,'pending',1 from generate_series(1,300)`);
  const p = await plan([id]);
  expect(p.groups[0]).toHaveLength(301);
  const res = await apply([id], p.token);
  expect(res.statusCode, res.body).toBe(200);
  const group = res.json<LotteryResult>().groups[0]!;
  expect(group.approved).toHaveLength(1);
  expect(group.rejected).toHaveLength(300);
});
