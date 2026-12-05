import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { AppContext } from '../context.ts';
import { sql, type Queryable } from '../db/client.ts';
import { drainOutbox, nextDueInMs } from '../modules/mail/outbox.ts';
import type { Mailer } from '../modules/mail/transport.ts';

export interface PeriodicJob {
  name: string;
  everyMs: number;
  run(signal: AbortSignal): Promise<object | void>;
}

/** Mail is looked at least this often, even without a NOTIFY. */
const MAIL_POLL_MS = 30_000;
const RETRY_PAUSE_MS = 5_000;

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 500);

/** Runs `fn` as job `name`, recording start, end and outcome in `job_runs`. */
export async function recordRun<T>(q: Queryable, name: string, fn: () => Promise<T>): Promise<T> {
  await q.query(sql`
    insert into job_runs (name, last_started_at, runs) values (${name}, app_now(), 1)
    on conflict (name) do update set last_started_at = excluded.last_started_at,
                                     runs = job_runs.runs + 1`);
  try {
    const result = await fn();
    await q.query(sql`
      update job_runs set last_finished_at = app_now(), last_status = 'ok', last_error = null
      where name = ${name}`);
    return result;
  } catch (err) {
    await q
      .query(
        sql`
        update job_runs set last_finished_at = app_now(), last_status = 'error',
          last_error = ${errorText(err)}
        where name = ${name}`,
      )
      .catch(() => undefined);
    throw err;
  }
}

/** Resolves after `ms`, on abort, or when woken (whichever comes first). */
class Alarm {
  private wakeUp: (() => void) | null = null;
  private pending = false;

  wake(): void {
    if (this.wakeUp) this.wakeUp();
    else this.pending = true;
  }

  async wait(ms: number, signal: AbortSignal): Promise<void> {
    if (this.pending || signal.aborted) {
      this.pending = false;
      return;
    }
    const inner = new AbortController();
    const woken = new Promise<void>((resolve) => {
      this.wakeUp = resolve;
    });
    const onAbort = () => inner.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([
        sleep(ms, undefined, { signal: inner.signal }).catch(() => undefined),
        woken,
      ]);
    } finally {
      this.wakeUp = null;
      inner.abort();
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * The background process: periodic jobs, the mail outbox (woken by NOTIFY rooms_outbox
 * and polled as a fallback) and a heartbeat. Several workers may run at once; every job
 * is safe under concurrency (row locks, SKIP LOCKED, leases).
 */
export class Worker {
  private readonly ctx: AppContext;
  private readonly mailer: Mailer | null;
  private readonly jobs: PeriodicJob[];
  private readonly controller = new AbortController();
  private readonly mailAlarm = new Alarm();
  private running: Promise<unknown> | null = null;

  constructor(ctx: AppContext, mailer: Mailer | null, jobs: PeriodicJob[]) {
    this.ctx = ctx;
    this.mailer = mailer;
    this.jobs = jobs;
  }

  start(): void {
    const signal = this.controller.signal;
    this.running = Promise.all([
      ...this.jobs.map((job) => this.every(job, signal)),
      this.mailLoop(signal),
      this.listen(signal),
    ]);
  }

  /** Lets running work finish (an e-mail being sent, a job's current transaction). */
  async stop(): Promise<void> {
    this.controller.abort();
    await this.running;
    this.mailer?.close();
  }

  private async every(job: PeriodicJob, signal: AbortSignal): Promise<void> {
    const log = this.ctx.log.child({ job: job.name });
    while (!signal.aborted) {
      const started = Date.now();
      try {
        const result = await recordRun(this.ctx.db, job.name, () => job.run(signal));
        if (result && Object.values(result).some((v) => typeof v === 'number' && v > 0)) {
          log.info({ result }, 'job done');
        }
      } catch (err) {
        log.error({ err }, 'job failed');
      }
      const wait = Math.max(1_000, job.everyMs - (Date.now() - started));
      await sleep(wait, undefined, { signal }).catch(() => undefined);
    }
  }

  private async mailLoop(signal: AbortSignal): Promise<void> {
    const log = this.ctx.log.child({ job: 'mail' });
    while (!signal.aborted) {
      let wait = MAIL_POLL_MS;
      try {
        await recordRun(this.ctx.db, 'mail', () => drainOutbox(this.ctx, this.mailer, { signal }));
        const due = await nextDueInMs(this.ctx.db);
        if (due !== null) wait = Math.min(Math.max(due, 200), MAIL_POLL_MS);
      } catch (err) {
        log.error({ err }, 'mail delivery failed');
        wait = RETRY_PAUSE_MS;
      }
      await this.mailAlarm.wait(wait, signal);
    }
  }

  /** A dedicated connection for LISTEN, reconnected when it drops. */
  private async listen(signal: AbortSignal): Promise<void> {
    const log = this.ctx.log.child({ module: 'listen' });
    while (!signal.aborted) {
      const client = new pg.Client({
        connectionString: this.ctx.config.db.url,
        application_name: 'rooms-worker-listen',
      });
      let onAbort = () => undefined as void;
      const closed = new Promise<void>((resolve) => {
        onAbort = resolve;
        client.on('error', (err) => {
          log.warn({ err }, 'listen connection error');
          resolve();
        });
        client.on('end', () => resolve());
      });
      signal.addEventListener('abort', onAbort, { once: true });
      client.on('notification', () => this.mailAlarm.wake());
      try {
        await client.connect();
        await client.query('LISTEN rooms_outbox');
        // Catch up on anything queued while not listening.
        this.mailAlarm.wake();
        await closed;
      } catch (err) {
        log.warn({ err }, 'listen connection failed');
      } finally {
        signal.removeEventListener('abort', onAbort);
        await client.end().catch(() => undefined);
      }
      if (!signal.aborted)
        await sleep(RETRY_PAUSE_MS, undefined, { signal }).catch(() => undefined);
    }
  }
}
