import { utimes, writeFile, mkdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NotificationItem, SystemStatus } from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import { expirePending } from '../src/modules/bookings/expire.ts';
import {
  claimDigest,
  deliverDigest,
  drainOutbox,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
} from '../src/modules/mail/outbox.ts';
import { createSmtpMailer, type Mailer } from '../src/modules/mail/transport.ts';
import { notify, type NotifyEvent } from '../src/modules/notifications/notify.ts';
import { cleanup } from '../src/modules/system/cleanup.ts';
import { HEARTBEAT_JOB, workerHeartbeat } from '../src/modules/system/service.ts';
import { recordRun, Worker } from '../src/worker/runner.ts';
import { API, errorCode, signIn, type TestApp } from './support/app.ts';
import { seedUser } from './support/fixtures.ts';
import { startFakeSmtp, type FakeSmtp } from './support/smtp.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  notificationsOf,
  NOW,
  statusOf,
  type World,
} from './support/world.ts';

let smtp: FakeSmtp;
let t: TestApp;
let w: World;
let mailer: Mailer;
let clock = Date.parse(NOW);

beforeAll(async () => {
  smtp = await startFakeSmtp();
  t = await createBookingApp(smtp.env());
  w = await createWorld(t);
  mailer = createSmtpMailer(t.ctx.config.mail, { pool: false });
});
afterEach(async () => {
  // Leave no digest due for the next test.
  await t.ctx.db.query(sql`
    update email_outbox set status = 'skipped', last_error = 'empty', lease_until = null
    where status in ('open', 'sending', 'retry')`);
  smtp.received.length = 0;
  clock = Date.parse(NOW);
  await t.tdb.setClock(NOW);
});
afterAll(async () => {
  mailer.close();
  await t.close();
  await smtp.close();
});

const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000);

async function advance(seconds: number) {
  clock += seconds * 1000;
  await t.tdb.setClock(new Date(clock));
}

const ITEM: NotificationItem = {
  bookingId: '0193f0c2-0000-7000-8000-000000000001',
  roomId: '0193f0c2-0000-7000-8000-000000000002',
  roomCode: 'JX-101',
  roomName: '研讨室 101',
  roomNameEn: 'Seminar Room 101',
  day: '2026-12-08',
  start: 480,
  end: 570,
};

const emails = new Map<string, string>();

/** Someone with an address in the allowed domain (unless given another). */
async function person(email?: string | null) {
  const id = await seedUser(t.ctx.db);
  const address = email === undefined ? `p${id.slice(-12)}@example.edu` : email;
  await t.ctx.db.query(sql`update users set email = ${address}, name = '王小明' where id = ${id}`);
  if (address) emails.set(id, address);
  return id;
}

async function queue(userId: string, event: Partial<NotifyEvent> = {}) {
  await t.ctx.db.tx((tx) =>
    notify(tx, { mail: true }, uuidv7(), [
      { userId, type: 'booking_approved', items: [ITEM], ...event },
    ]),
  );
}

async function digestOf(userId: string) {
  const row = await t.ctx.db.one<{
    id: string;
    status: string;
    attempts: number;
    send_after: Date;
    last_error: string | null;
  }>(sql`
    select id, status, attempts, send_after, last_error from email_outbox
    where user_id = ${userId} order by id desc limit 1`);
  if (!row) throw new Error('no digest');
  return row;
}

const drain = (m: Mailer | null = mailer) => drainOutbox(t.ctx, m);
const mailTo = (userId: string) =>
  smtp.received.filter((m) => m.envelope.to.includes(emails.get(userId) ?? '?'));

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await sleep(50);
  }
}

describe('mail digests', () => {
  it('sends each recipient one digest per debounce window, over SMTP, escaped', async () => {
    const roomId = await w.room();
    const manager = await signIn(t, { grants: [roomId], name: '房间管理员' });
    const student = await signIn(t, { name: '李<同学>' });
    emails.set(student.userId, `${student.username}@example.edu`);
    emails.set(manager.userId, `${manager.username}@example.edu`);
    const batch = await book(student.client, [
      { roomId, day: '2026-12-08', start: 480, end: 570 },
      { roomId, day: '2026-12-09', start: 480, end: 570 },
    ]);
    expect(batch.pending).toBe(2);
    const [first = '', second = ''] = batch.bookingIds;
    await decide(manager.client, 'approve', [first]);
    await decide(manager.client, 'reject', [second], '<b>设备维修</b>');

    // Debounced: nothing is due yet.
    expect(await drain()).toEqual({ sent: 0, skipped: 0, retry: 0, failed: 0 });
    await advance(61);
    expect(await drain()).toEqual({ sent: 1, skipped: 0, retry: 0, failed: 0 });

    const digest = await digestOf(student.userId);
    expect(digest).toMatchObject({ status: 'sent', attempts: 1 });
    const [mail] = mailTo(student.userId);
    expect(mail?.subject).toBe('【校园资源预约系统】你有 2 条新通知');
    expect(mail?.headers.get('message-id')).toBe(`<${digest.id}@rooms.test>`);
    expect(mail?.headers.get('auto-submitted')).toBe('auto-generated');
    expect(mail?.envelope.from).toBe('rooms@rooms.test');
    const text = mail?.text ?? '';
    expect(text).toContain('李<同学>，你好：');
    expect(text).toContain('■ 预约已批准');
    expect(text).toContain('■ 预约未通过');
    expect(text).toContain('说明：<b>设备维修</b>');
    expect(text).toMatch(/2026年12月8日（周二） 08:00–09:30 · R\d+-[\w-]+ 测试房间\d+/);
    expect(text).toContain('2026年12月9日（周三） 08:00–09:30');
    expect(text).toContain('打开校园资源预约系统：https://rooms.test/rooms/notifications');
    expect(text).not.toContain('原因：'); // a manager's decision needs no reason line
    const html = mail?.html ?? '';
    expect(html).toContain('李&lt;同学&gt;，你好：');
    expect(html).toContain('&lt;b&gt;设备维修&lt;/b&gt;');
    expect(html).not.toContain('<b>设备维修');

    // Approvers get a calmer digest: ten minutes.
    expect(mailTo(manager.userId)).toEqual([]);
    await advance(540);
    expect(await drain()).toMatchObject({ sent: 1 });
    const [review] = mailTo(manager.userId);
    expect(review?.subject).toBe('【校园资源预约系统】有新的预约待审批');
    expect(review?.text).toContain('共 2 个新场次等待你审批。');
  });

  it('decides language, preferences and recipients when sending, not when queueing', async () => {
    const english = await person();
    const subdomain = await person(`x${uuidv7().slice(-8)}@mail.example.edu`);
    const optedOut = await person();
    const outsider = await person('someone@other.org');
    const disabled = await person();
    for (const id of [english, subdomain, optedOut, outsider, disabled]) await queue(id);
    await t.ctx.db.query(sql`update users set locale = 'en' where id = ${english}`);
    await t.ctx.db.query(sql`update users set email_decisions = false where id = ${optedOut}`);
    await t.ctx.db.query(sql`update users set enabled = false where id = ${disabled}`);

    await advance(61);
    expect(await drain()).toEqual({ sent: 2, skipped: 3, retry: 0, failed: 0 });
    expect(await digestOf(optedOut)).toMatchObject({ status: 'skipped', last_error: 'opted_out' });
    expect(await digestOf(outsider)).toMatchObject({
      status: 'skipped',
      last_error: 'domain_not_allowed',
    });
    expect(await digestOf(disabled)).toMatchObject({
      status: 'skipped',
      last_error: 'account_disabled',
    });
    expect(mailTo(subdomain)).toHaveLength(1);
    const [mail] = mailTo(english);
    expect(mail?.subject).toBe('[Campus Resource Booking] Booking approved');
    expect(mail?.text).toContain('Hello 王小明,');
    expect(mail?.text).toContain('Tue, Dec 8, 2026 08:00–09:30 · JX-101 Seminar Room 101');
  });

  it('retries temporary failures with backoff and gives up on refusals', async () => {
    const flaky = await person();
    await queue(flaky);
    await advance(61);
    smtp.refuseRecipients(451);
    expect(await drain()).toMatchObject({ retry: 1, sent: 0 });
    let digest = await digestOf(flaky);
    expect(digest).toMatchObject({ status: 'retry', attempts: 1 });
    expect(digest.last_error).toContain('451');
    expect(digest.send_after.toISOString()).toBe(at(121).toISOString());
    expect(await drain()).toMatchObject({ retry: 0, sent: 0 }); // not due yet
    await advance(60);
    expect(await drain()).toMatchObject({ sent: 1 });
    expect(await digestOf(flaky)).toMatchObject({ status: 'sent', attempts: 2, last_error: null });

    // The server refuses the mailbox: no point in trying again.
    const refused = await person();
    await queue(refused);
    await advance(61);
    smtp.refuseRecipients(550);
    expect(await drain()).toMatchObject({ failed: 1 });
    expect(await digestOf(refused)).toMatchObject({ status: 'failed', attempts: 1 });

    // Temporary failures end too, after MAX_ATTEMPTS.
    const unlucky = await person();
    await queue(unlucky);
    await advance(61);
    digest = await digestOf(unlucky);
    await t.ctx.db.query(
      sql`update email_outbox set attempts = ${MAX_ATTEMPTS - 1} where id = ${digest.id}`,
    );
    smtp.refuseRecipients(451);
    expect(await drain()).toMatchObject({ failed: 1 });
    expect(await digestOf(unlucky)).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS });

    // Wrong credentials are a configuration problem: retried, not dropped.
    const config = t.ctx.config.mail;
    const misconfigured = createSmtpMailer(
      { ...config, smtp: config.smtp && { ...config.smtp, pass: 'wrong' } },
      { pool: false },
    );
    const patient = await person();
    await queue(patient);
    await advance(61);
    expect(await drain(misconfigured)).toMatchObject({ retry: 1 });
    expect((await digestOf(patient)).last_error).toMatch(/^EAUTH 535/);
    misconfigured.close();
  });

  it('takes over a digest whose worker died after claiming it, under the same Message-ID', async () => {
    const id = await person();
    await queue(id);
    await advance(61);
    const crashed = await claimDigest(t.ctx.db);
    expect(crashed).toMatchObject({ user_id: id, attempts: 1 });
    expect(await drain()).toMatchObject({ sent: 0 }); // the lease still holds
    await advance(LEASE_SECONDS);
    expect(await drain()).toMatchObject({ sent: 1 });
    const digest = await digestOf(id);
    expect(digest).toMatchObject({ status: 'sent', attempts: 2 });

    // The first worker comes back late: its outcome does not overwrite the takeover's.
    if (!crashed) throw new Error('unreachable');
    await t.ctx.db.query(sql`update users set email_decisions = false where id = ${id}`);
    expect(await deliverDigest(t.ctx, mailer, crashed)).toEqual({
      status: 'skipped',
      reason: 'opted_out',
    });
    expect(await digestOf(id)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(mailTo(id).map((m) => m.headers.get('message-id'))).toEqual([
      `<${digest.id}@rooms.test>`,
    ]);
  });

  it('starts a new digest for notifications that arrive while one is being sent', async () => {
    const id = await person();
    await queue(id);
    await advance(61);
    const claimed = await claimDigest(t.ctx.db);
    if (!claimed) throw new Error('nothing claimed');
    await queue(id, { type: 'booking_rejected' });
    const rows = await t.ctx.db.query<{ status: string }>(sql`
      select status from email_outbox where user_id = ${id} order by id`);
    expect(rows.map((r) => r.status)).toEqual(['sending', 'open']);

    expect(await deliverDigest(t.ctx, mailer, claimed)).toEqual({ status: 'sent' });
    await advance(61);
    expect(await drain()).toMatchObject({ sent: 1 });
    expect(mailTo(id).map((m) => m.subject)).toEqual([
      '【校园资源预约系统】预约已批准',
      '【校园资源预约系统】预约未通过',
    ]);
  });

  it('skips digests while mail is turned off', async () => {
    const id = await person();
    await queue(id);
    await advance(61);
    expect(await drain(null)).toMatchObject({ skipped: 1 });
    expect(await digestOf(id)).toMatchObject({ status: 'skipped', last_error: 'mail_disabled' });
  });
});

describe('pending expiry', () => {
  it('expires requests still pending at their start; approval refuses them from then on', async () => {
    const roomA = await w.room();
    const roomB = await w.room();
    const manager = await signIn(t, { grants: [roomA, roomB] });
    const early = await signIn(t);
    const late = await signIn(t);
    const [a = ''] = (
      await book(early.client, [{ roomId: roomA, day: '2026-12-08', start: 480, end: 570 }])
    ).bookingIds;
    const [b = ''] = (
      await book(late.client, [{ roomId: roomB, day: '2026-12-08', start: 480, end: 570 }])
    ).bookingIds;

    // 2026-12-08 08:00 campus time is 00:00Z.
    await t.tdb.setClock('2026-12-07T23:59:59.999Z');
    expect(await expirePending(t.ctx)).toEqual({ expired: 0 });
    expect((await decide(manager.client, 'approve', [a])).succeeded).toBe(1);

    await t.tdb.setClock('2026-12-08T00:00:00Z');
    const refused = await decide(manager.client, 'approve', [b]);
    expect(refused.results).toEqual([{ id: b, ok: false, code: 'BOOKING_STARTED' }]);
    expect(await expirePending(t.ctx)).toEqual({ expired: 1 });
    expect(await statusOf(t, b)).toMatchObject({ status: 'expired', reason: 'expired' });
    expect(await statusOf(t, a)).toMatchObject({ status: 'approved' });
    expect((await notificationsOf(t, late.userId)).map((n) => n.type)).toEqual(['booking_expired']);
    const entries = await t.ctx.db.query<{ actor_id: string | null }>(sql`
      select actor_id from audit_log where action = 'booking.expired' and target_id = ${b}`);
    expect(entries).toEqual([{ actor_id: null }]);
    expect(await expirePending(t.ctx)).toEqual({ expired: 0 });
  });
});

describe('cleanup', () => {
  it('removes expired sign-in state, idle sessions, stale counters, old mail and unused photos', async () => {
    const db = t.ctx.db;
    const userId = await person();
    await db.query(sql`
      insert into auth_requests (id, binding_hash, nonce, code_verifier, return_to, expires_at)
      values ('cleanup-old', 'b', 'n', 'v', '/', ${at(-60)}),
             ('cleanup-new', 'b', 'n', 'v', '/', ${at(600)})`);
    const sessions = { expired: uuidv7(), idle: uuidv7(), live: uuidv7() };
    await db.query(sql`
      insert into sessions (id, token_hash, user_id, csrf_token, method, expires_at, last_seen_at)
      values (${sessions.expired}, ${uuidv7()}, ${userId}, 'c', 'local', ${at(-1)}, ${at(-3600)}),
             (${sessions.idle}, ${uuidv7()}, ${userId}, 'c', 'local', ${at(86_400)}, ${at(-31 * 86_400)}),
             (${sessions.live}, ${uuidv7()}, ${userId}, 'c', 'local', ${at(86_400)}, ${at(-3600)})`);
    await db.query(sql`
      insert into rate_limits (key, window_start, count)
      values ('cleanup:old', ${at(-2 * 86_400)}, 3), ('cleanup:new', ${at(-600)}, 3)`);
    await db.query(sql`
      insert into email_outbox (id, user_id, status, send_after, created_at, updated_at)
      values (${uuidv7()}, ${userId}, 'sent', ${at(-91 * 86_400)}, ${at(-91 * 86_400)},
              ${at(-91 * 86_400)})`);

    const dir = join(t.ctx.config.uploads.dir, 'photos');
    await mkdir(dir, { recursive: true });
    const photo = async (id: string, createdAt: Date | null) => {
      if (createdAt) {
        await db.query(sql`
          insert into files (id, kind, sha256, width, height, bytes, created_at)
          values (${id}, 'room_photo', 'x', 1, 1, 1, ${createdAt})`);
      }
      for (const v of ['large', 'thumb']) await writeFile(join(dir, `${id}-${v}.webp`), 'x');
    };
    const ids = {
      orphan: uuidv7(),
      shown: uuidv7(),
      gallery: uuidv7(),
      recent: uuidv7(),
      stray: uuidv7(),
      new: uuidv7(),
    };
    await photo(ids.orphan, at(-2 * 86_400));
    await photo(ids.shown, at(-30 * 86_400));
    await photo(ids.gallery, at(-30 * 86_400));
    await photo(ids.recent, at(-3600));
    await photo(ids.stray, null);
    await photo(ids.new, null);
    const roomId = await w.room();
    await db.query(sql`update rooms set photo_id = ${ids.shown} where id = ${roomId}`);
    await db.query(sql`
      insert into room_photos (room_id, file_id, position) values (${roomId}, ${ids.gallery}, 0)`);
    await writeFile(join(dir, 'abc.webp.x1.tmp'), 'x');
    await writeFile(join(dir, 'notes.txt'), 'not ours');
    const old = new Date(Date.now() - 2 * 86_400_000);
    for (const name of [
      `${ids.shown}-large.webp`,
      `${ids.stray}-large.webp`,
      `${ids.stray}-thumb.webp`,
      'abc.webp.x1.tmp',
      'notes.txt',
    ]) {
      await utimes(join(dir, name), old, old);
    }

    expect(await cleanup(t.ctx)).toEqual({
      authRequests: 1,
      sessions: 2,
      rateLimits: 1,
      mail: 1,
      photos: 1,
      attachments: 0,
      strayFiles: 3,
    });
    const exists = (name: string) =>
      access(join(dir, name)).then(
        () => true,
        () => false,
      );
    expect(await exists(`${ids.orphan}-large.webp`)).toBe(false);
    expect(await exists(`${ids.shown}-large.webp`)).toBe(true);
    expect(await exists(`${ids.gallery}-large.webp`)).toBe(true);
    expect(await exists(`${ids.recent}-thumb.webp`)).toBe(true);
    expect(await exists(`${ids.stray}-large.webp`)).toBe(false);
    expect(await exists(`${ids.new}-large.webp`)).toBe(true);
    expect(await exists('abc.webp.x1.tmp')).toBe(false);
    expect(await exists('notes.txt')).toBe(true);
    const left = await db.query<{ id: string }>(sql`
      select id from sessions where user_id = ${userId}`);
    expect(left).toEqual([{ id: sessions.live }]);
  });
});

describe('worker process', () => {
  it('wakes on NOTIFY, records heartbeats and stops cleanly', async () => {
    const id = await person();
    const worker = new Worker(t.ctx, mailer, [
      { name: HEARTBEAT_JOB, everyMs: 60_000, run: async () => undefined },
    ]);
    worker.start();
    try {
      await waitFor(async () => (await workerHeartbeat(t.ctx.db)).alive);
      await waitFor(async () => {
        const row = await t.ctx.db.one<{ listening: boolean }>(sql`
          select exists (select 1 from pg_stat_activity
                         where application_name = 'rooms-worker-listen'
                           and datname = current_database() and query ilike 'LISTEN%') as listening`);
        return row?.listening ?? false;
      });
      await queue(id);
      await t.ctx.db.query(sql`
        update email_outbox set send_after = app_now() where user_id = ${id} and status = 'open'`);
      await t.ctx.db.query(sql`select pg_notify('rooms_outbox', '')`);
      await waitFor(() => mailTo(id).length === 1);
    } finally {
      await worker.stop();
    }
    const runs = await t.ctx.db.query<{ name: string; last_status: string }>(sql`
      select name, last_status from job_runs where name in ('heartbeat', 'mail') order by name`);
    expect(runs).toEqual([
      { name: 'heartbeat', last_status: 'ok' },
      { name: 'mail', last_status: 'ok' },
    ]);
  });
});

describe('system status', () => {
  it('shows mail and job status to university administrators and requeues failed mail', async () => {
    const id = await person();
    await queue(id);
    await advance(61);
    smtp.refuseRecipients(550);
    await drain();
    const digest = await digestOf(id);
    await recordRun(t.ctx.db, HEARTBEAT_JOB, async () => undefined);

    const res = await w.school.client.get(`${API}/admin/system/status`);
    expect(res.statusCode, res.body).toBe(200);
    const status = res.json<SystemStatus>();
    expect(status.mail).toMatchObject({
      enabled: true,
      from: '校园资源预约系统 <rooms@rooms.test>',
      recipientDomains: ['example.edu'],
    });
    expect(status.mail.counts.failed).toBeGreaterThanOrEqual(1);
    expect(status.mail.problems.find((p) => p.id === digest.id)).toMatchObject({
      status: 'failed',
      notifications: 1,
      user: { id },
    });
    expect(status.worker.alive).toBe(true);
    expect(status.jobs.map((j) => j.name)).toContain(HEARTBEAT_JOB);

    const other = await signIn(t);
    expect((await other.client.get(`${API}/admin/system/status`)).statusCode).toBe(403);
    expect(
      (await other.client.post(`${API}/admin/system/mail/retry`, { ids: [digest.id] })).statusCode,
    ).toBe(403);

    const retry = await w.school.client.post(`${API}/admin/system/mail/retry`, {
      ids: [digest.id],
    });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toEqual({ requeued: 1 });
    expect(await digestOf(id)).toMatchObject({ status: 'retry', attempts: 0 });
    expect(await drain()).toMatchObject({ sent: 1 });
  });

  it('sends a test e-mail to an allowed address', async () => {
    const res = await w.school.client.post(`${API}/admin/system/mail/test`, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ to: `${w.school.username}@example.edu` });
    const [mail] = smtp.received;
    expect(mail?.subject).toBe('【校园资源预约系统】测试邮件');
    expect(mail?.text).toContain('发送人：校管理员');

    const outside = await w.school.client.post(`${API}/admin/system/mail/test`, {
      to: 'someone@other.org',
    });
    expect(outside.statusCode).toBe(409);
    expect(errorCode(outside)).toBe('RECIPIENT_NOT_ALLOWED');
    const other = await signIn(t);
    expect((await other.client.post(`${API}/admin/system/mail/test`, {})).statusCode).toBe(403);
  });

  it('does not suggest resending test mail when its audit write times out', async () => {
    const { db } = t.ctx;
    await db.query(sql`create function busy_mail_audit() returns trigger language plpgsql as $$
      begin raise lock_not_available; end $$`);
    await db.query(sql`create trigger busy_mail_audit before insert on audit_log
      for each row when (new.action = 'mail.test') execute function busy_mail_audit()`);
    try {
      const res = await w.school.client.post(`${API}/admin/system/mail/test`, {});
      expect(smtp.received).toHaveLength(1);
      expect(res.statusCode).toBe(500);
      expect(errorCode(res)).toBe('MAIL_SENT_AUDIT_FAILED');
      expect(res.headers['retry-after']).toBeUndefined();
    } finally {
      await db.query(sql`drop trigger busy_mail_audit on audit_log`);
      await db.query(sql`drop function busy_mail_audit()`);
    }
  });
});
