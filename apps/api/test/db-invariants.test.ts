import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '../src/db/client.ts';
import { pgCode } from '../src/db/errors.ts';
import { assertSchemaReady, runMigrations } from '../src/db/migrate.ts';
import { AppError } from '../src/lib/errors.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { databaseUrl } from './support/env.ts';
import { insertBooking, seedBatch, seedCatalog, seedRoom, seedUser } from './support/fixtures.ts';

let t: TestDb;
let roomId: string;
let userId: string;
let batchId: string;

async function sqlState(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return pgCode(err);
  }
}

beforeAll(async () => {
  t = await createTestDb();
  const catalog = await seedCatalog(t.db);
  roomId = await seedRoom(t.db, catalog);
  userId = await seedUser(t.db);
  batchId = await seedBatch(t.db, userId);
});

afterAll(async () => {
  await t?.drop();
});

const book = (day: string, start: number, end: number, status = 'pending') =>
  insertBooking(t.db, { batchId, userId, roomId, day, start, end, status });

describe('migrations', () => {
  it('are already applied and re-running them is a no-op', async () => {
    await expect(assertSchemaReady(t.db.pool, 'Asia/Shanghai')).resolves.toBeUndefined();
    await expect(runMigrations(t.db.pool, 'Asia/Shanghai')).resolves.toEqual({ applied: 0 });
  });

  it('refuse a different campus time zone', async () => {
    await expect(assertSchemaReady(t.db.pool, 'Europe/Berlin')).rejects.toThrow(/CAMPUS_TZ/);
    await expect(runMigrations(t.db.pool, 'Europe/Berlin')).rejects.toThrow(/CAMPUS_TZ/);
  });

  it('refuse a non-UTF8 database before applying any migrations or starting the server', async () => {
    const name = `${t.name}_ascii`;
    await t.db.pool.query(
      `create database "${name}" template template0 encoding 'SQL_ASCII' locale_provider libc locale 'C'`,
    );
    const pool = new pg.Pool({ connectionString: databaseUrl(name) });
    try {
      const message = /server_encoding must be UTF8 \(found SQL_ASCII\)/;
      await expect(runMigrations(pool, 'Asia/Shanghai')).rejects.toThrow(message);
      await expect(assertSchemaReady(pool, 'Asia/Shanghai')).rejects.toThrow(message);
      const { rows } = await pool.query("select to_regnamespace('drizzle') as schema");
      expect(rows).toEqual([{ schema: null }]);
    } finally {
      await pool.end();
      await t.db.pool.query(`drop database "${name}"`);
    }
  });
});

describe('bookings', () => {
  it('derive instants from campus wall time', async () => {
    const id = await book('2030-09-02', 480, 575);
    const row = await t.db.one<{ starts_at: Date; ends_at: Date }>(
      sql`select starts_at, ends_at from bookings where id = ${id}`,
    );
    expect(row?.starts_at.toISOString()).toBe('2030-09-02T00:00:00.000Z');
    expect(row?.ends_at.toISOString()).toBe('2030-09-02T01:35:00.000Z');
  });

  it('allow overlapping requests but never overlapping approvals', async () => {
    await book('2030-09-03', 480, 600, 'approved');
    await book('2030-09-03', 600, 660, 'approved'); // touching is fine
    await book('2030-09-03', 500, 560, 'pending'); // competing request is fine
    expect(await sqlState(book('2030-09-03', 590, 610, 'approved'))).toBe('23P01');
    const pending = await book('2030-09-03', 540, 570, 'pending');
    expect(
      await sqlState(
        t.db.query(sql`update bookings set status = 'approved' where id = ${pending}`),
      ),
    ).toBe('23P01');
  });

  it('only move along the status machine', async () => {
    const id = await book('2030-09-04', 480, 540);
    const move = (status: string) =>
      sqlState(t.db.query(sql`update bookings set status = ${status} where id = ${id}`));
    expect(await move('approved')).toBeNull();
    expect(await move('pending')).toBe('RM002');
    expect(await move('expired')).toBe('RM002');
    expect(await move('revoked')).toBeNull();
    expect(await move('approved')).toBe('RM002');

    const other = await book('2030-09-04', 600, 660);
    expect(
      await sqlState(t.db.query(sql`update bookings set status = 'rejected' where id = ${other}`)),
    ).toBeNull();
    expect(
      await sqlState(t.db.query(sql`update bookings set status = 'approved' where id = ${other}`)),
    ).toBe('RM002');
  });

  it('keep identity columns immutable and are never deleted', async () => {
    const id = await book('2030-09-05', 480, 540);
    expect(
      await sqlState(t.db.query(sql`update bookings set start_min = 500 where id = ${id}`)),
    ).toBe('RM003');
    expect(
      await sqlState(t.db.query(sql`update bookings set day = '2030-09-06' where id = ${id}`)),
    ).toBe('RM003');
    expect(await sqlState(t.db.query(sql`delete from bookings where id = ${id}`))).toBe('RM006');
  });

  it('check spans and check-in consistency', async () => {
    expect(await sqlState(book('2030-09-06', 600, 600))).toBe('23514');
    expect(await sqlState(book('2030-09-06', 1400, 1441))).toBe('23514');
    const id = uuidv7();
    expect(
      await sqlState(
        t.db.query(sql`
          insert into bookings (id, batch_id, user_id, room_id, day, start_min, end_min, status,
                                attendees, checkin_mode, attendance)
          values (${id}, ${batchId}, ${userId}, ${roomId}, '2030-09-06', 480, 540, 'pending', 1,
                  'app', 'expected')`),
      ),
    ).toBe('23514'); // check-in requires a closing time
  });
});

describe('nonexistent local times', () => {
  it('are rejected under a DST time zone', async () => {
    const dst = await createTestDb({ poolMax: 2 });
    try {
      await dst.db.query(sql`update instance set campus_tz = 'America/New_York'`);
      const c = await seedCatalog(dst.db);
      const room = await seedRoom(dst.db, c);
      const user = await seedUser(dst.db);
      const batch = await seedBatch(dst.db, user);
      const make = (day: string, start: number, end: number) =>
        sqlState(
          insertBooking(dst.db, { batchId: batch, userId: user, roomId: room, day, start, end }),
        );
      expect(await make('2031-03-09', 120, 180)).toBe('RM001'); // 02:00 skipped
      expect(await make('2031-03-09', 60, 150)).toBe('RM001'); // ends 02:30, skipped
      expect(await make('2031-03-09', 180, 240)).toBeNull();
      expect(await make('2031-11-02', 60, 120)).toBeNull(); // repeated hour is valid
    } finally {
      await dst.drop();
    }
  });
});

describe('append-only and immutable tables', () => {
  it('audit_log rejects updates and deletes outside a purge', async () => {
    const id = uuidv7();
    await t.db.query(sql`insert into audit_log (id, action) values (${id}, 'test.action')`);
    expect(
      await sqlState(t.db.query(sql`update audit_log set action = 'x' where id = ${id}`)),
    ).toBe('RM004');
    expect(await sqlState(t.db.query(sql`delete from audit_log where id = ${id}`))).toBe('RM004');
    await t.db.tx(async (tx) => {
      await tx.exec(sql`set local rooms.audit_purge = 'on'`);
      expect(await tx.exec(sql`delete from audit_log where id = ${id}`)).toBe(1);
    });
  });

  it('time template versions change only their archive flag', async () => {
    const id = uuidv7();
    await t.db.query(sql`
      insert into time_templates (id, family_id, version, name, weekly)
      values (${id}, ${id}, 1, '模板', ${JSON.stringify([[], [], [], [], [], [], []])}::jsonb)`);
    expect(
      await sqlState(t.db.query(sql`update time_templates set name = '改名' where id = ${id}`)),
    ).toBe('RM005');
    expect(
      await sqlState(
        t.db.query(sql`update time_templates set archived_at = app_now() where id = ${id}`),
      ),
    ).toBeNull();
  });

  it('maintain updated_at from the database clock', async () => {
    await t.setClock('2030-01-01T00:00:00Z');
    try {
      await t.db.query(sql`update rooms set capacity = 31 where id = ${roomId}`);
      const row = await t.db.one<{ updated_at: Date }>(
        sql`select updated_at from rooms where id = ${roomId}`,
      );
      expect(row?.updated_at.toISOString()).toBe('2030-01-01T00:00:00.000Z');
    } finally {
      await t.setClock(null);
    }
  });
});

describe('transactions', () => {
  it('rejects a snapshot and discards its client on a socket error during a read', async () => {
    const reset = new Error('snapshot connection reset');
    const release = vi.fn();
    let reader: pg.PoolClient;
    t.db.pool.once('acquire', (client: pg.PoolClient) => {
      reader = client;
    });
    t.db.pool.once('release', release);
    const snapshot = t.db.readSnapshot((q) => {
      const pending = q.one(sql`select pg_sleep(0.1)`);
      // Tx queues the query in the preceding microtask. Exercise pg's real error event.
      queueMicrotask(() => reader.connection.stream.destroy(reset));
      return pending;
    });
    await expect(snapshot).rejects.toBe(reset);
    expect(release).toHaveBeenCalledWith(true, expect.anything());
    await expect(t.db.readSnapshot((q) => q.one(sql`select 1 as value`))).resolves.toEqual({
      value: 1,
    });
  });

  it('rejects queued reads when a snapshot fails before returning the connection', async () => {
    const queued: Promise<unknown>[] = [];
    const snapshot = t.db.readSnapshot((q) => {
      const failed = q.one(sql`select 1 / 0`);
      for (let i = 0; i < 3; i++)
        queued.push(q.one(sql`select current_setting('transaction_isolation')`));
      return Promise.all([failed, ...queued]);
    });
    await expect(snapshot).rejects.toMatchObject({ code: '22012' });
    expect((await Promise.allSettled(queued)).map((r) => r.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(await t.db.one(sql`select 1 as value`)).toEqual({ value: 1 });
  });

  it('closes the reader to delayed branches when the callback throws', async () => {
    const resume = Promise.withResolvers<void>();
    let late: Promise<unknown> = Promise.resolve();
    await expect(
      t.db.readSnapshot(async (q) => {
        late = resume.promise.then(() => q.one(sql`select 1`));
        throw new Error('report cancelled');
      }),
    ).rejects.toThrow('report cancelled');
    resume.resolve();
    await expect(late).rejects.toThrow('Transaction has ended');
  });

  it('can roll back to a savepoint as soon as the first queued query fails', async () => {
    const value = await t.db.tx(async (tx) => {
      await tx.exec(sql`savepoint before_read`);
      const first = sqlState(tx.one(sql`select 1 / 0`));
      const siblings = Array.from({ length: 8 }, () => sqlState(tx.one(sql`select 2`)));
      expect(await first).toBe('22012');
      await tx.exec(sql`rollback to savepoint before_read`);
      expect(await Promise.all(siblings)).toEqual(Array(siblings.length).fill('22012'));
      return tx.one(sql`select 3 as value`);
    });
    expect(value).toEqual({ value: 3 });
  });

  it('turn lock waits beyond lock_timeout into BUSY', async () => {
    const holder = await t.db.pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from rooms where id = $1 for update', [roomId]);
      const err = await t.db
        .tx(
          async (tx) => {
            await tx.query(sql`select id from rooms where id = ${roomId} for no key update`);
          },
          { lockTimeoutMs: 200 },
        )
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('BUSY');
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  it('retry deadlock victims as a whole', async () => {
    const c = await seedCatalog(t.db);
    const a = await seedRoom(t.db, c);
    const b = await seedRoom(t.db, c);
    const retriesBefore = t.db.stats.retries;
    let attempts = 0;
    const barrier = Promise.withResolvers<void>();
    let waiting = 0;
    const arrive = async () => {
      if (++waiting === 2) barrier.resolve();
      await barrier.promise;
    };
    const lockBoth = (first: string, second: string) =>
      t.db.tx(
        async (tx) => {
          attempts++;
          await tx.query(sql`select id from rooms where id = ${first} for no key update`);
          if (attempts <= 2) await arrive();
          await tx.query(sql`select id from rooms where id = ${second} for no key update`);
          return true;
        },
        { lockTimeoutMs: 5_000 },
      );
    const results = await Promise.all([lockBoth(a, b), lockBoth(b, a)]);
    expect(results).toEqual([true, true]);
    expect(t.db.stats.retries - retriesBefore).toBe(1);
  });

  it('run after-commit hooks only after commit', async () => {
    const calls: string[] = [];
    await t.db.tx(async (tx) => {
      tx.afterCommit(() => calls.push('committed'));
    });
    await t.db
      .tx(async (tx) => {
        tx.afterCommit(() => calls.push('should not run'));
        throw new Error('boom');
      })
      .catch(() => undefined);
    expect(calls).toEqual(['committed']);
  });

  it('rejects the transaction and skips its hooks when COMMIT rolls back', async () => {
    const id = uuidv7();
    const afterCommit = vi.fn();
    await expect(
      t.db.tx(async (tx) => {
        await tx.exec(sql`insert into audit_log (id, action) values (${id}, 'test.action')`);
        tx.afterCommit(afterCommit);
        expect(await sqlState(tx.exec(sql`select 1 / 0`))).toBe('22012');
        return 'done';
      }),
    ).rejects.toThrow('Transaction failed to commit (ROLLBACK)');
    expect(afterCommit).not.toHaveBeenCalled();
    expect(await t.db.one(sql`select id from audit_log where id = ${id}`)).toBeUndefined();
  });

  it('read app_now() once per transaction', async () => {
    await t.setClock('2030-05-01T08:00:00Z');
    try {
      const [first, second] = await t.db.tx(async (tx) => {
        const x = await tx.now();
        await t.setClock('2030-05-01T09:00:00Z');
        return [x, await tx.now()];
      });
      expect(first?.toISOString()).toBe('2030-05-01T08:00:00.000Z');
      expect(second).toBe(first);
    } finally {
      await t.setClock(null);
    }
  });
});
