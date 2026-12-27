import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { AppError } from '../lib/errors.ts';
import { isInvariantViolation, mapDbError, pgCode, RETRYABLE } from './errors.ts';

// Result types for hand-written SQL: dates stay ISO strings ("2026-09-07"), bigint
// counts and numeric aggregates become numbers, timestamptz becomes Date (default).
pg.types.setTypeParser(pg.types.builtins.DATE, (v: string) => v);
pg.types.setTypeParser(pg.types.builtins.INT8, (v: string) => Number(v));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v: string) => Number(v));

export const dialect = new PgDialect({ casing: 'snake_case' });
export type Orm = NodePgDatabase;

export interface DbLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface TxOptions {
  /** Synchronous admission check after pool checkout, before the first BEGIN only. */
  beforeBegin?: (() => void) | undefined;
  /** lock_timeout; exceeding it yields 503 BUSY. Default 3 s (use 10 s for bulk admin work). */
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  /** Whole-transaction retries on deadlock / serialization failure. Default 2. */
  retries?: number;
  readOnly?: boolean;
  isolation?: 'read committed' | 'repeatable read';
}

export interface Queryable {
  query<T extends object>(q: SQL): Promise<T[]>;
  one<T extends object>(q: SQL): Promise<T | undefined>;
}

function compile(q: SQL): { text: string; values: unknown[] } {
  const { sql: text, params } = dialect.sqlToQuery(q);
  return { text, values: params };
}

// pg-pool removes its idle error listener at checkout. A socket failure rejects
// the active query AND emits an error on the client, including during rollback.
function guardClient(client: pg.PoolClient) {
  let broken = false;
  const onError = () => {
    broken = true;
  };
  client.on('error', onError);
  return {
    client,
    release: (discard = false) => {
      client.off('error', onError);
      client.release(broken || discard);
    },
  };
}

/** A transaction on one connection; exposes both raw SQL and the Drizzle builder. */
export class Tx implements Queryable {
  readonly orm: Orm;
  private clock: Date | undefined;
  private readonly afterCommitHooks: (() => void)[] = [];

  readonly client: pg.PoolClient;

  constructor(client: pg.PoolClient) {
    this.client = client;
    this.orm = drizzle({ client, casing: 'snake_case' });
  }

  /**
   * One connection runs one statement at a time: statements issued concurrently (for
   * example with Promise.all) are queued here in call order.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private run<T extends object>(q: SQL): Promise<pg.QueryResult<T>> {
    const query = compile(q);
    const next = this.queue.then(async () => {
      if (this.closed) throw new Error('Transaction has ended');
      try {
        return await this.client.query<T>(query);
      } catch (err) {
        // Already queued statements inherit this failure. Calls made after the error
        // (e.g. ROLLBACK TO SAVEPOINT) can run as soon as those statements have settled.
        this.queue = this.queue.catch(() => undefined);
        throw err;
      }
    });
    this.queue = next;
    return next.finally(() => {
      if (this.queue === next) this.queue = Promise.resolve();
    });
  }

  /** Stop dispatching queries and wait for any statement already on the connection. */
  async finish(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  async query<T extends object>(q: SQL): Promise<T[]> {
    return (await this.run<T>(q)).rows;
  }

  async one<T extends object>(q: SQL): Promise<T | undefined> {
    return (await this.run<T>(q)).rows[0];
  }

  /** Executes a statement and returns the affected row count. */
  async exec(q: SQL): Promise<number> {
    return (await this.run(q)).rowCount ?? 0;
  }

  /**
   * The transaction's "now" (app_now()), read once. Call it after taking row locks so
   * that time spent waiting for locks is not counted in the past.
   */
  async now(): Promise<Date> {
    if (!this.clock) {
      const row = await this.one<{ now: Date }>(sql`select app_now() as now`);
      if (!row) throw new Error('app_now() returned no row');
      this.clock = row.now;
    }
    return this.clock;
  }

  /** Runs after a successful COMMIT (never on rollback or retry). */
  afterCommit(fn: () => void): void {
    this.afterCommitHooks.push(fn);
  }

  runAfterCommit(log: DbLogger): void {
    for (const fn of this.afterCommitHooks) {
      try {
        fn();
      } catch (err) {
        log.error({ err }, 'after-commit hook failed');
      }
    }
  }
}

export interface DatabaseOptions {
  url: string;
  max: number;
  applicationName: string;
  log: DbLogger;
}

export interface DbStats {
  retries: number;
  busy: number;
  poolTimeouts: number;
  invariantViolations: number;
}

export class Database implements Queryable {
  readonly pool: pg.Pool;
  readonly orm: Orm;
  readonly stats: DbStats = { retries: 0, busy: 0, poolTimeouts: 0, invariantViolations: 0 };
  private readonly log: DbLogger;

  constructor(options: DatabaseOptions) {
    this.log = options.log;
    this.pool = new pg.Pool({
      connectionString: options.url,
      max: options.max,
      application_name: options.applicationName,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    this.pool.on('error', (err) => this.log.error({ err }, 'idle database client error'));
    this.orm = drizzle({ client: this.pool, casing: 'snake_case' });
  }

  private poolError(err: unknown): unknown {
    // pg-pool 3 emits a plain Error only for expiry on its checkout queue. New
    // connection failures, SQL errors and failures at COMMIT are different cases.
    if (
      err instanceof Error &&
      err.message === 'timeout exceeded when trying to connect' &&
      !('code' in err) &&
      !err.cause
    ) {
      this.stats.poolTimeouts++;
      return new AppError('BUSY', { cause: err });
    }
    return err;
  }

  private async checkout(check?: () => void) {
    // Install the listener in the checkout callback, before yielding to another event.
    const connection = await new Promise<ReturnType<typeof guardClient>>((resolve, reject) => {
      this.pool.connect((err, client) => {
        if (err || !client) reject(err ?? new Error('Pool returned no client'));
        else resolve(guardClient(client));
      });
    }).catch((err: unknown) => {
      throw this.poolError(err);
    });
    try {
      check?.();
      return connection;
    } catch (err) {
      connection.release();
      throw err;
    }
  }

  /** Check admission after each checkout without adding a transaction to a single query. */
  withCheckoutCheck(check: () => void): Queryable {
    const query = async <T extends object>(q: SQL): Promise<T[]> => {
      const statement = compile(q);
      const { client, release } = await this.checkout(check);
      // Like pool.query, discard the connection on any query failure.
      let discard = false;
      try {
        return (await client.query<T>(statement)).rows;
      } catch (err) {
        discard = true;
        throw mapDbError(err);
      } finally {
        release(discard);
      }
    };
    return { query, one: async <T extends object>(q: SQL) => (await query<T>(q))[0] };
  }

  async query<T extends object>(q: SQL): Promise<T[]> {
    try {
      return (await this.pool.query<T>(compile(q))).rows;
    } catch (err) {
      throw mapDbError(this.poolError(err));
    }
  }

  async one<T extends object>(q: SQL): Promise<T | undefined> {
    return (await this.query<T>(q))[0];
  }

  /** All queries in this read share one committed version of the data. */
  readSnapshot<T>(read: (q: Queryable) => Promise<T>, beforeBegin?: () => void): Promise<T> {
    return this.tx(read, { readOnly: true, isolation: 'repeatable read', beforeBegin });
  }

  /**
   * Runs `fn` in a transaction (READ COMMITTED by default) with lock and statement timeouts.
   * Deadlocks are retried as a whole (so `fn` must not keep state across attempts).
   */
  async tx<T>(fn: (tx: Tx) => Promise<T>, options: TxOptions = {}): Promise<T> {
    const lockTimeout = options.lockTimeoutMs ?? 3_000;
    const statementTimeout = options.statementTimeoutMs ?? 30_000;
    const retries = options.retries ?? 2;
    const isolation =
      options.isolation === 'repeatable read' ? 'REPEATABLE READ' : 'READ COMMITTED';
    for (let attempt = 0; ; attempt++) {
      const { client, release } = await this.checkout(
        attempt === 0 ? options.beforeBegin : undefined,
      );
      let discard = false;
      const tx = new Tx(client);
      let result: T;
      let command: string;
      try {
        await client.query(
          `BEGIN ISOLATION LEVEL ${isolation}${options.readOnly ? ' READ ONLY' : ''};` +
            `SET LOCAL lock_timeout = ${Math.round(lockTimeout)};` +
            `SET LOCAL statement_timeout = ${Math.round(statementTimeout)}`,
        );
        result = await fn(tx);
        await tx.finish();
        command = (await client.query('COMMIT')).command;
      } catch (err) {
        // Promise.all can reject while other branches still have queued work.
        // Keep the original error for retry and error mapping.
        await tx.finish().catch(() => undefined);
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
        release(discard);
        const code = pgCode(err);
        if (code && RETRYABLE.has(code) && attempt < retries) {
          this.stats.retries++;
          this.log.warn({ code, attempt }, 'transaction retried');
          await sleep(5 + Math.random() * 20 * (attempt + 1));
          continue;
        }
        if (isInvariantViolation(err)) {
          this.stats.invariantViolations++;
          this.log.error({ err }, 'database invariant violation');
        }
        const mapped = mapDbError(err);
        if (code === '55P03' || code === '57014' || (code && RETRYABLE.has(code)))
          this.stats.busy++;
        throw mapped;
      }
      release();
      // PostgreSQL replies to COMMIT with ROLLBACK if the callback swallowed a statement error.
      if (command !== 'COMMIT') throw new Error(`Transaction failed to commit (${command})`);
      tx.runAfterCommit(this.log);
      return result;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export { sql };
