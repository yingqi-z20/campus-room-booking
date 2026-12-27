import type { NotificationList } from '@rooms/shared/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { API, errorCode, lockWaiters, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { book, createBookingApp, createWorld, decide, type World } from './support/world.ts';

let t: TestApp;
let w: World;
let user: SignedIn;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
  user = await signIn(t);
});
afterAll(async () => {
  await t.close();
});

async function list(query = '', who = user) {
  const res = await who.client.get(`${API}/notifications${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<NotificationList>();
}

describe('notifications', () => {
  it('pages across microsecond timestamps and resumes a saved millisecond cursor', async () => {
    const recipient = await signIn(t);
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID())
      .sort()
      .reverse();
    await t.ctx.db.query(sql`
      insert into notifications (id, op_id, user_id, type, payload, created_at)
      select id, gen_random_uuid(), ${recipient.userId}, 'booking_approved',
             '{"count":1,"items":[],"reason":null,"note":null,"until":null}'::jsonb,
             timestamptz '2026-12-07 09:00:00.123456+00' + case when n <= 2 then interval '3 microseconds' else interval '0' end
      from unnest(${sql.param(ids)}::uuid[]) with ordinality as input(id, n)`);
    const first = await list('?limit=1', recipient);
    expect(first.items.map((n) => n.id)).toEqual(ids.slice(0, 1));
    const second = await list(`?limit=1&cursor=${first.nextCursor}`, recipient);
    expect(second.items.map((n) => n.id)).toEqual(ids.slice(1, 2));
    const legacy = Buffer.from(JSON.stringify([second.items[0]!.createdAt, ids[1]])).toString(
      'base64url',
    );
    for (const cursor of [legacy, second.nextCursor]) {
      const last = await list(`?limit=1&cursor=${cursor}`, recipient);
      expect(last.items.map((n) => n.id)).toEqual(ids.slice(2));
      expect(last.nextCursor).toBeNull();
    }
  });

  it('lists merged notifications and tracks what was read', async () => {
    const room = await w.room();
    const batch = await book(user.client, [
      { roomId: room, day: '2026-12-08', start: 840, end: 930 },
      { roomId: room, day: '2026-12-08', start: 480, end: 570 },
      { roomId: room, day: '2026-12-09', start: 480, end: 570 },
    ]);
    // One decision on three sessions makes one notification.
    await decide(w.school.client, 'approve', batch.bookingIds.slice(0, 2));
    await decide(w.school.client, 'reject', batch.bookingIds.slice(2), '时间冲突');

    const all = await list();
    expect(all.unread).toBe(2);
    expect(all.items.map((n) => [n.type, n.payload.count, n.readAt])).toEqual([
      ['booking_rejected', 1, null],
      ['booking_approved', 2, null],
    ]);
    const approved = all.items[1];
    expect(approved?.payload.items.map((i) => [i.day, i.start])).toEqual([
      ['2026-12-08', 480],
      ['2026-12-08', 840],
    ]);
    expect(all.items[0]?.payload).toMatchObject({ reason: 'manual', note: '时间冲突' });

    const page = await list('?limit=1');
    expect(page.items).toHaveLength(1);
    const rest = await list(`?limit=1&cursor=${page.nextCursor}`);
    expect(rest.items.map((n) => n.type)).toEqual(['booking_approved']);
    expect(rest.nextCursor).toBeNull();

    const read = await user.client.post(`${API}/notifications/read`, { ids: [approved?.id] });
    expect(read.json()).toEqual({ unread: 1 });
    expect((await list('?unread=true')).items.map((n) => n.type)).toEqual(['booking_rejected']);
    expect((await user.client.get(`${API}/notifications/unread`)).json()).toEqual({ unread: 1 });

    // Other people's notifications cannot be touched.
    const other = await signIn(t);
    await other.client.post(`${API}/notifications/read`, { all: true });
    expect((await user.client.get(`${API}/notifications/unread`)).json()).toEqual({ unread: 1 });
    expect((await list('', other)).items).toEqual([]);

    expect((await user.client.post(`${API}/notifications/read`, { all: true })).json()).toEqual({
      unread: 0,
    });
    const bad = await user.client.post(`${API}/notifications/read`, {});
    expect(errorCode(bad)).toBe('VALIDATION_FAILED');
    const anonymous = await t.app.inject({ method: 'GET', url: `${API}/notifications` });
    expect(anonymous.statusCode).toBe(401);
  });

  it('serializes disjoint read updates and their counts per recipient', async () => {
    const { client, userId } = await signIn(t);
    const other = await signIn(t);
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    await t.ctx.db.query(sql`
      insert into notifications (id, op_id, user_id, type, payload)
      select id, gen_random_uuid(), ${userId}, 'booking_approved',
             '{"count":1,"items":[],"reason":null,"note":null,"until":null}'::jsonb
      from unnest(${sql.param(ids)}::uuid[]) as input(id)`);

    const path = `${API}/notifications/read`;
    const holder = await t.ctx.db.pool.connect();
    try {
      // Pause the first update on its row. The second targets a different row but
      // must wait for the first recipient count to commit. Other users can proceed.
      await holder.query('begin');
      await holder.query('select id from notifications where id = $1 for update', [ids[0]]);
      const first = client.post(path, { ids: [ids[0]] });
      await lockWaiters(t);
      const second = client.post(path, { ids: [ids[1]] });
      await lockWaiters(t, 2);
      expect((await other.client.post(path, { all: true })).json()).toEqual({ unread: 0 });
      await holder.query('commit');
      expect((await first).json()).toEqual({ unread: 1 });
      expect((await second).json()).toEqual({ unread: 0 });
      expect((await client.get(`${API}/notifications/unread`)).json()).toEqual({ unread: 0 });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  it('queues one e-mail digest per recipient when mail is on', async () => {
    const mail = await createBookingApp({
      MAIL_ENABLED: 'true',
      SMTP_HOST: '127.0.0.1',
      SMTP_FROM: 'rooms@example.edu',
    });
    try {
      const mw = await createWorld(mail);
      const room = await mw.room();
      const applicant = await signIn(mail);
      const quiet = await signIn(mail);
      await quiet.client.patch(`${API}/me`, { emailPrefs: { decisions: false } });
      const noEmail = await signIn(mail, { email: null });
      const batches = [];
      for (const [who, day] of [
        [applicant, '2026-12-08'],
        [applicant, '2026-12-09'],
        [quiet, '2026-12-10'],
        [noEmail, '2026-12-11'],
      ] as const) {
        batches.push(await book(who.client, [{ roomId: room, day, start: 480, end: 570 }]));
      }
      const ids = batches.flatMap((b) => b.bookingIds);
      await decide(mw.school.client, 'approve', ids.slice(0, 1));
      await decide(mw.school.client, 'approve', ids.slice(1));
      const outbox = await mail.ctx.db.query<{ user_id: string; status: string; n: number }>(
        sql`
          select o.user_id, o.status, (select count(*)::int from notifications n where n.email_id = o.id) as n
          from email_outbox o order by o.user_id`,
      );
      // The applicant gets one open digest holding both decisions; the school administrator
      // (asked to review four requests) gets one too. Opted-out and address-less users get none.
      expect(outbox.filter((o) => o.user_id === applicant.userId)).toEqual([
        { user_id: applicant.userId, status: 'open', n: 2 },
      ]);
      expect(outbox.filter((o) => o.user_id === mw.school.userId)).toEqual([
        { user_id: mw.school.userId, status: 'open', n: 4 },
      ]);
      expect(outbox.map((o) => o.user_id)).not.toContain(quiet.userId);
      expect(outbox.map((o) => o.user_id)).not.toContain(noEmail.userId);

      const [approval] = (await list('', applicant)).items;
      const [withoutMail] = (await list('', quiet)).items;
      const statusPath = `${API}/notifications/${approval?.id}/mail`;
      expect((await applicant.client.get(statusPath)).json()).toEqual({ status: 'open' });
      expect(
        (await quiet.client.get(`${API}/notifications/${withoutMail?.id}/mail`)).json(),
      ).toEqual({ status: null });
      expect((await quiet.client.get(statusPath)).statusCode).toBe(404);
      expect((await mail.app.inject({ method: 'GET', url: statusPath })).statusCode).toBe(401);
      await mail.ctx.db.query(sql`
        update email_outbox set status = case when user_id = ${applicant.userId} then 'retry' else 'sent' end`);
      expect((await applicant.client.get(statusPath)).json()).toEqual({ status: 'retry' });
    } finally {
      await mail.close();
    }
  });
});
