import type {
  ApprovalPage,
  BatchResult,
  BookingOut,
  BookingPage,
  StagedAttachment,
} from '@rooms/shared/contracts';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { IncomingMessage, request } from 'node:http';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { json } from 'node:stream/consumers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql, Tx } from '../src/db/client.ts';
import { contentDisposition } from '../src/http/download.ts';
import { discardRejectedUpload } from '../src/http/request.ts';
import { AppError } from '../src/lib/errors.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import {
  BOOKING_ATTACHMENT_UPLOADS_PER_DAY,
  claimAttachment,
} from '../src/modules/bookings/attachments.ts';
import {
  attachmentName,
  attachmentPath,
  removeAttachment,
  storeAttachment,
} from '../src/modules/files/attachments.ts';
import * as uploads from '../src/modules/files/uploads.ts';
import {
  cleanup,
  deleteUnclaimedAttachments,
  sweepAttachmentFiles,
} from '../src/modules/system/cleanup.ts';
import {
  API,
  TEST_BASE,
  TEST_ORIGIN,
  errorCode,
  lockWaiters,
  multipart,
  signIn,
  type SignedIn,
  type TestApp,
} from './support/app.ts';
import {
  book,
  bookRaw,
  createBookingApp,
  createWorld,
  NOW,
  newKey,
  preview,
  submitBody,
  type Row,
  type World,
} from './support/world.ts';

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

const TOMORROW = '2026-12-08';
const session = (roomId: string, day = TOMORROW, start = 480): Row => ({
  roomId,
  day,
  start,
  end: start + 90,
});

function stage(
  who: SignedIn,
  data: string | Buffer,
  filename: string | null = 'plan.pdf',
  type = 'application/pdf',
) {
  const form = multipart(type, Buffer.from(data), filename);
  return who.client.post(`${API}/bookings/attachments`, form.payload, form.headers);
}

async function staged(who: SignedIn, data: string | Buffer = '%PDF-1.4 plan', filename?: string) {
  const res = await stage(who, data, filename);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<StagedAttachment>();
}

const download = (who: SignedIn, booking: BookingOut) =>
  who.client.get(
    `${TEST_BASE}/${booking.attachment?.url ?? `api/v1/bookings/${booking.id}/attachment`}`,
  );

const onDisk = (id: string) =>
  access(attachmentPath(t.ctx.config.uploads.dir, id)).then(
    () => true,
    () => false,
  );

async function mine(who: SignedIn): Promise<BookingOut[]> {
  const res = await who.client.get(`${API}/bookings/mine?when=all&pageSize=100`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<BookingPage>().items;
}

describe('booking attachments', () => {
  it('stages any file and serves it as a download to the applicant and the room managers', async () => {
    const [roomA, roomB] = [await w.room(), await w.room()];
    const applicant = await signIn(t);
    const managerA = await signIn(t, { grants: [roomA] });
    const stranger = await signIn(t);

    const html = '<script>alert(document.cookie)</script>';
    const res = await stage(applicant, html, '活动方案 (定稿).html', 'text/html');
    expect(res.statusCode, res.body).toBe(200);
    const file = res.json<StagedAttachment>();
    expect(file).toEqual({ id: file.id, name: '活动方案 (定稿).html', bytes: html.length });

    const batch = await book(applicant.client, [session(roomA), session(roomB)], {
      attachmentId: file.id,
    });
    expect(batch.pending).toBe(2);
    const bookings = (await mine(applicant)).filter((b) => b.batchId === batch.batchId);
    expect(bookings).toHaveLength(2);
    for (const b of bookings) {
      expect(b.attachment).toEqual({
        name: '活动方案 (定稿).html',
        bytes: html.length,
        url: `api/v1/bookings/${b.id}/attachment`,
      });
    }
    const [inA, inB] = [roomA, roomB].map((id) => bookings.find((b) => b.room.id === id)!);

    const got = await download(applicant, inA!);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.toString()).toBe(html);
    expect(got.headers['content-type']).toBe('application/octet-stream');
    expect(got.headers['content-disposition']).toBe(
      `attachment; filename="____ (__).html"; filename*=UTF-8''` +
        '%E6%B4%BB%E5%8A%A8%E6%96%B9%E6%A1%88%20%28%E5%AE%9A%E7%A8%BF%29.html',
    );
    expect(got.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.headers['cache-control']).toBe('private, no-store');
    expect(got.headers['content-length']).toBe(String(html.length));

    // The room's managers see it with the request; other people do not.
    const queue = await managerA.client.get(`${API}/admin/approvals`);
    expect(queue.statusCode, queue.body).toBe(200);
    const item = queue.json<ApprovalPage>().items.find((b) => b.id === inA!.id);
    expect(item?.attachment?.name).toBe('活动方案 (定稿).html');
    expect((await download(managerA, inA!)).statusCode).toBe(200);
    expect((await download(managerA, inB!)).statusCode).toBe(404);
    expect((await download(stranger, inA!)).statusCode).toBe(404);
    const detail = await managerA.client.get(`${API}/bookings/${inA!.id}`);
    expect(detail.json<BookingOut>().attachment?.url).toBe(inA!.attachment?.url);
    const anonymous = await t.app.inject({
      method: 'GET',
      url: `${TEST_BASE}/${inA!.attachment!.url}`,
    });
    expect(anonymous.statusCode).toBe(401);

    // A submission without one has none.
    const plain = await book(applicant.client, [session(roomA, TOMORROW, 570)]);
    const without = (await mine(applicant)).find((b) => b.id === plain.bookingIds[0]);
    expect(without?.attachment).toBeNull();
    expect((await download(applicant, without!)).statusCode).toBe(404);
  });

  it('reports a storage failure separately from a missing attachment', async () => {
    const applicant = await signIn(t);
    const file = await staged(applicant);
    const batch = await book(applicant.client, [session(await w.room())], {
      attachmentId: file.id,
    });
    const url = `${API}/bookings/${batch.bookingIds[0]}/attachment`;
    const uploads = t.ctx.config.uploads;
    const dir = uploads.dir;
    try {
      // A regular file in place of the upload directory makes the volume unusable.
      uploads.dir = attachmentPath(dir, file.id);
      const failed = await applicant.client.get(url);
      expect(failed.statusCode).toBe(500);
      expect(errorCode(failed)).toBe('INTERNAL');
    } finally {
      uploads.dir = dir;
    }

    await removeAttachment(dir, file.id);
    const missing = await applicant.client.get(url);
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing)).toBe('NOT_FOUND');
  });

  it('accepts a binary file part with no filename', async () => {
    const user = await signIn(t);
    const data = randomBytes(32);
    const res = await stage(user, data, null, 'application/octet-stream');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<StagedAttachment>()).toMatchObject({ name: 'attachment', bytes: data.length });
  });

  it('removes its temporary file when publishing it on disk fails', async () => {
    const dir = join(t.ctx.config.uploads.dir, 'failed-write');
    const id = uuidv7();
    const target = attachmentPath(dir, id);
    await mkdir(target, { recursive: true }); // A file cannot replace a directory.
    await expect(storeAttachment(dir, id, Buffer.from('agenda'))).rejects.toMatchObject({
      syscall: 'rename',
      dest: target,
    });
    expect(await readdir(dirname(target))).toEqual([id]);
  });

  it('lets a submission claim a file once, only its uploader, within a day', async () => {
    const room = await w.room();
    const applicant = await signIn(t);
    const other = await signIn(t);

    const foreign = await staged(other);
    const stolen = await bookRaw(applicant.client, [session(room)], { attachmentId: foreign.id });
    expect(stolen.statusCode).toBe(400);
    expect(errorCode(stolen)).toBe('ATTACHMENT_EXPIRED');
    const unknown = await bookRaw(applicant.client, [session(room)], { attachmentId: uuidv7() });
    expect(errorCode(unknown)).toBe('ATTACHMENT_EXPIRED');

    // A stale preview leaves the file staged for the next attempt.
    const file = await staged(applicant);
    const p = await preview(applicant.client, [session(room)]);
    const body = submitBody(p, { attachmentId: file.id });
    const stale = await applicant.client.post(`${API}/bookings`, {
      ...body,
      rows: body.rows.map((r) => ({ ...r, stamp: 'outdated' })),
    });
    expect(errorCode(stale)).toBe('STALE_PREVIEW');

    // Retries with the same key replay; the key does not fit another attachment.
    const key = newKey();
    const first = await bookRaw(applicant.client, [session(room)], { key, attachmentId: file.id });
    expect(first.statusCode, first.body).toBe(200);
    const again = await bookRaw(applicant.client, [session(room)], { key, attachmentId: file.id });
    expect(again.json<BatchResult>()).toEqual(first.json<BatchResult>());
    const second = await staged(applicant);
    const changed = await bookRaw(applicant.client, [session(room)], {
      key,
      attachmentId: second.id,
    });
    expect(errorCode(changed)).toBe('IDEMPOTENCY_MISMATCH');
    const dropped = await bookRaw(applicant.client, [session(room)], { key });
    expect(errorCode(dropped)).toBe('IDEMPOTENCY_MISMATCH');

    // A claimed file cannot be claimed again.
    const reused = await bookRaw(applicant.client, [session(room, TOMORROW, 570)], {
      attachmentId: file.id,
    });
    expect(errorCode(reused)).toBe('ATTACHMENT_EXPIRED');

    // Nor can one staged more than a day ago.
    await t.tdb.setClock('2026-12-08T01:01:00Z');
    const late = await bookRaw(applicant.client, [session(room, '2026-12-10')], {
      attachmentId: second.id,
    });
    expect(errorCode(late)).toBe('ATTACHMENT_EXPIRED');
    const fresh = await staged(applicant);
    await book(applicant.client, [session(room, '2026-12-10')], { attachmentId: fresh.id });
  });

  it('leaves photos and another applicant’s file available during a rejected claim', async () => {
    const db = t.ctx.db;
    const applicant = await signIn(t);
    const other = await staged(await signIn(t));
    const photo = uuidv7();
    await db.query(sql`
      insert into files (id, kind, sha256, width, height, bytes, created_by)
      values (${photo}, 'room_photo', 'x', 1, 1, 1, ${applicant.userId})`);

    await db.tx(async (tx) => {
      for (const id of [other.id, photo]) {
        await expect(claimAttachment(tx, applicant.userId, id)).rejects.toMatchObject({
          code: 'ATTACHMENT_EXPIRED',
        });
      }
      const available = await db.query<{ id: string }>(sql`
        select id from files where id in (${other.id}, ${photo}) for update skip locked`);
      expect(available).toHaveLength(2);
    });
  });

  it('keeps the connection available when CSRF rejects a completed upload body', async () => {
    const form = multipart('text/plain', Buffer.from('agenda'));
    const res = await w.school.client.post(`${API}/bookings/attachments`, form.payload, {
      ...form.headers,
      'x-csrf-token': 'stale-token',
      connection: 'keep-alive',
    });
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe('CSRF_FAILED');
    expect(res.headers.connection).not.toBe('close');
  });

  it('bounds discarded bytes and releases an unfinished rejected request after a grace period', async () => {
    const raw = new IncomingMessage(new Socket());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      discardRejectedUpload(raw, 1024);
      raw.push(Buffer.alloc(96 * 1024));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(raw.isPaused()).toBe(true);
      expect(raw.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(raw.destroyed).toBe(true);
    } finally {
      raw.destroy();
      vi.useRealTimers();
    }
  });

  it('refuses empty, oversized and non-multipart uploads, and enforces a daily allowance', async () => {
    const user = await signIn(t);
    const empty = await stage(user, '');
    expect(empty.statusCode).toBe(400);
    expect(errorCode(empty)).toBe('BAD_REQUEST');
    const big = await stage(user, randomBytes(20_000));
    expect(big.statusCode).toBe(413);
    expect(errorCode(big)).toBe('PAYLOAD_TOO_LARGE');
    const nonMultipart = await user.client.post(`${API}/bookings/attachments`, { file: 'x' });
    expect(errorCode(nonMultipart)).toBe('UNSUPPORTED_MEDIA_TYPE');

    await t.ctx.db.query(sql`
      insert into rate_limits (key, window_start, count)
      values (${`booking-attachment:${user.userId}`}, app_now(), ${BOOKING_ATTACHMENT_UPLOADS_PER_DAY})`);
    // Send just the headers of an oversized upload. The error and socket close must arrive
    // while the client is still holding the entire body.
    const origin = await t.app.listen({ host: '127.0.0.1', port: 0 });
    const deadline = AbortSignal.timeout(5000);
    const upload = request(new URL(`${API}/bookings/attachments`, origin), {
      method: 'POST',
      signal: deadline,
      headers: {
        origin: TEST_ORIGIN,
        cookie: [...user.client.jar].map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': user.client.csrfToken!,
        'content-type': 'multipart/form-data; boundary=test',
        'content-length': 20_000,
        connection: 'keep-alive',
      },
    });
    try {
      const response = once(upload, 'response');
      upload.flushHeaders();
      const [limited] = (await response) as [IncomingMessage];
      const closed = once(limited.socket, 'close');
      expect(limited.statusCode).toBe(429);
      expect(await json(limited)).toMatchObject({
        error: {
          code: 'ATTACHMENT_UPLOAD_LIMIT',
          params: { max: BOOKING_ATTACHMENT_UPLOADS_PER_DAY },
        },
      });
      await closed;
      expect(deadline.aborted).toBe(false);
    } finally {
      upload.destroy();
    }
    const files = await t.ctx.db.query(sql`select id from files where created_by = ${user.userId}`);
    expect(files).toEqual([]);
  });

  it('limits attachment starts per account and counts only staged files against the day', async () => {
    const user = await signIn(t);
    const attemptKey = `booking-attachment-attempt:${user.userId}`;
    const dailyKey = `booking-attachment:${user.userId}`;
    await t.ctx.db.query(sql`
      insert into rate_limits (key, window_start, count) values (${attemptKey}, app_now(), 7)`);

    const reader = vi
      .spyOn(uploads, 'uploadedFile')
      .mockRejectedValueOnce(new AppError('UPLOAD_TIMEOUT'));
    try {
      expect(errorCode(await stage(user, 'agenda'))).toBe('UPLOAD_TIMEOUT');
      expect(errorCode(await stage(user, 'agenda'))).toBe('RATE_LIMITED');
      expect(reader).toHaveBeenCalledOnce();
    } finally {
      reader.mockRestore();
    }
    expect(
      await t.ctx.db.one(sql`select count from rate_limits where key = ${dailyKey}`),
    ).toBeUndefined();
    await staged(await signIn(t));

    await t.tdb.setClock(new Date(Date.parse(NOW) + 16 * 60_000));
    await staged(user);
    expect(await t.ctx.db.one(sql`select count from rate_limits where key = ${dailyKey}`)).toEqual({
      count: 1,
    });
  });

  it('preserves the last upload when storing the file or registering it fails', async () => {
    const user = await signIn(t);
    const db = t.ctx.db;
    await db.query(sql`
      insert into rate_limits (key, window_start, count)
      values (${`booking-attachment:${user.userId}`}, app_now(), ${BOOKING_ATTACHMENT_UPLOADS_PER_DAY - 1})`);
    const uploads = t.ctx.config.uploads;
    const dir = uploads.dir;
    const blocked = join(dir, 'not-a-directory');
    await writeFile(blocked, '');
    try {
      uploads.dir = blocked;
      expect((await stage(user, 'agenda')).statusCode).toBe(500);
    } finally {
      uploads.dir = dir;
    }

    const folder = join(dir, 'attachments');
    await mkdir(folder, { recursive: true });
    const previous = new Set(await readdir(folder));
    await db.query(
      sql`alter table files add constraint test_reject_upload check (name <> 'reject.pdf')`,
    );
    try {
      expect((await stage(user, 'agenda', 'reject.pdf')).statusCode).toBe(500);
      expect(new Set(await readdir(folder))).toEqual(previous);
    } finally {
      await db.query(sql`alter table files drop constraint test_reject_upload`);
    }

    await staged(user);
    expect(errorCode(await stage(user, 'another'))).toBe('ATTACHMENT_UPLOAD_LIMIT');
  });

  it('reserves the last daily upload once when two uploads pass the precheck', async () => {
    const user = await signIn(t);
    const db = t.ctx.db;
    const key = `booking-attachment:${user.userId}`;
    await db.query(sql`
      insert into rate_limits (key, window_start, count)
      values (${key}, app_now(), ${BOOKING_ATTACHMENT_UPLOADS_PER_DAY - 1})`);
    const holder = await db.pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select key from rate_limits where key = $1 for update', [key]);
      const uploads = Promise.all([stage(user, 'first'), stage(user, 'second')]);
      await lockWaiters(t, 2);
      await holder.query('commit');
      const replies = await uploads;
      expect(replies.map((res) => res.statusCode).sort()).toEqual([200, 429]);
      expect(errorCode(replies.find((res) => res.statusCode === 429)!)).toBe(
        'ATTACHMENT_UPLOAD_LIMIT',
      );
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  it('keeps only the last path segment of a name, without control characters', () => {
    expect(attachmentName('C:\\fakepath\\plan.pdf')).toBe('plan.pdf');
    expect(attachmentName('../../etc/passwd')).toBe('passwd');
    expect(attachmentName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(attachmentName('a\u0000b\u0007.txt')).toBe('ab.txt');
    expect(attachmentName('e\u0301.txt')).toBe('\u00e9.txt');
    expect(attachmentName(' \u0000 ')).toBe('attachment');
    const long = attachmentName(`${'方'.repeat(200)}.docx`);
    expect([...long]).toHaveLength(120);
    expect(long.endsWith('方.docx')).toBe(true);
    expect([...attachmentName('a'.repeat(130))]).toHaveLength(120);

    expect(contentDisposition("it's (draft)*.pdf")).toBe(
      `attachment; filename="it's (draft)*.pdf"; filename*=UTF-8''it%27s%20%28draft%29%2A.pdf`,
    );
    expect(contentDisposition('方"%\\.pdf')).toBe(
      `attachment; filename="____.pdf"; filename*=UTF-8''%E6%96%B9%22%25%5C.pdf`,
    );
  });

  it.each(['2026-03-07T17:00:00Z', '2026-10-31T16:00:00Z'])(
    'uses 24 elapsed hours for claims and cleanup across the clock change after %s',
    async (start) => {
      await t.tdb.setClock(start);
      const user = await signIn(t);
      const file = await staged(user);
      const cutoff = Date.parse(start) + 24 * 3_600_000;
      await t.tdb.setClock(new Date(cutoff));
      await t.ctx.db.tx(async (tx) => {
        await tx.query(sql`set local time zone 'America/New_York'`);
        expect(await deleteUnclaimedAttachments(tx)).not.toContainEqual({ id: file.id });
        await claimAttachment(tx, user.userId, file.id);

        await t.tdb.setClock(new Date(cutoff + 1));
        await expect(claimAttachment(tx, user.userId, file.id)).rejects.toMatchObject({
          code: 'ATTACHMENT_EXPIRED',
        });
        expect(await deleteUnclaimedAttachments(tx)).toContainEqual({ id: file.id });
      });
    },
  );

  it('cleanup removes files no submission claimed within a day, skipping one being claimed', async () => {
    const db = t.ctx.db;
    const room = await w.room();
    const applicant = await signIn(t);
    const claimed = await staged(applicant);
    await book(applicant.client, [session(room, '2026-12-11')], { attachmentId: claimed.id });
    const unclaimed = await staged(applicant);
    const locked = await staged(applicant);
    await t.tdb.setClock('2026-12-08T01:01:00Z');
    const recent = await staged(applicant);

    const dir = join(t.ctx.config.uploads.dir, 'attachments');
    await mkdir(dir, { recursive: true });
    // Enough unregistered files to exercise both a full batch and its remainder.
    const strays = Array.from({ length: 260 }, () => uuidv7());
    await writeFile(join(dir, `${uuidv7()}.x1.tmp`), 'x');
    await writeFile(join(dir, 'notes.txt'), 'not ours');
    const old = new Date(Date.now() - 2 * 86_400_000);
    const temporary = (await readdir(dir)).filter((name) => name.endsWith('.tmp'));
    for (const name of strays) {
      await writeFile(join(dir, name), 'x');
    }
    for (const name of [...strays, claimed.id, 'notes.txt', ...temporary]) {
      await utimes(join(dir, name), old, old);
    }

    // A submission holding the file's lock keeps it from this run.
    const first = await db.tx(async (tx) => {
      await tx.query(sql`select id from files where id = ${locked.id} for no key update`);
      return cleanup(t.ctx);
    });
    expect(first.attachments).toBeGreaterThanOrEqual(1);
    expect(await onDisk(strays[0]!)).toBe(true); // Hourly cleanup only handles staged files.
    expect(await sweepAttachmentFiles(t.ctx)).toEqual({
      strayAttachments: strays.length + temporary.length,
    });
    const left = async (id: string) =>
      Boolean(await db.one<{ id: string }>(sql`select id from files where id = ${id}`));
    expect(await left(unclaimed.id)).toBe(false);
    expect(await onDisk(unclaimed.id)).toBe(false);
    expect(await left(locked.id)).toBe(true);
    expect(await left(claimed.id)).toBe(true);
    expect(await onDisk(claimed.id)).toBe(true);
    expect(await left(recent.id)).toBe(true);
    expect(await onDisk(recent.id)).toBe(true);
    expect(await onDisk(strays[0]!)).toBe(false);
    await expect(access(join(dir, 'notes.txt'))).resolves.toBeUndefined();

    await cleanup(t.ctx);
    expect(await left(locked.id)).toBe(false);
    expect(await onDisk(locked.id)).toBe(false);
    const claim = await bookRaw(applicant.client, [session(room, '2026-12-11', 570)], {
      attachmentId: locked.id,
    });
    expect(errorCode(claim)).toBe('ATTACHMENT_EXPIRED');
  });

  it('rechecks a claim committed after cleanup takes its candidate snapshot', async () => {
    const db = t.ctx.db;
    const user = await signIn(t);
    const claimed = await staged(user);
    const unused = await staged(user);
    const holder = await db.pool.connect();
    try {
      await holder.query('begin');
      const tx = new Tx(holder);
      await claimAttachment(tx, user.userId, claimed.id);
      await tx.query(sql`
        insert into booking_batches (id, user_id, idempotency_key, request_hash, purpose, attendees,
                                     attachment_id, result)
        values (${uuidv7()}, ${user.userId}, ${newKey()}, 'hash', '会议', 1, ${claimed.id}, '{}')`);
      await t.tdb.setClock('2026-12-08T01:00:01Z');
      await holder.query('select pg_advisory_xact_lock(1)');
      const cleaning = db.tx(async (worker) => {
        // Pause expiry evaluation after the worker takes its snapshot, before it locks the files.
        await worker.query(sql`create schema cleanup_test`);
        await worker.query(sql`set local search_path = cleanup_test, public`);
        await worker.query(sql`create function cleanup_test.app_now() returns timestamptz
          language sql volatile as $$ select public.app_now() from pg_advisory_xact_lock(1) $$`);
        const removed = await deleteUnclaimedAttachments(worker);
        await worker.query(sql`drop schema cleanup_test cascade`);
        return removed;
      });
      await lockWaiters(t);
      await holder.query('commit');
      const removed = await cleaning;
      expect(removed).toContainEqual({ id: unused.id });
      expect(removed).not.toContainEqual({ id: claimed.id });
      expect(await db.one(sql`select id from files where id = ${claimed.id}`)).toEqual({
        id: claimed.id,
      });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });
});
