import pg from 'pg';
import { CAMPUS_TZ, databaseName, databaseUrl, type StackName } from './stacks.ts';

pg.types.setTypeParser(pg.types.builtins.DATE, (v: string) => v);
pg.types.setTypeParser(pg.types.builtins.INT8, (v: string) => Number(v));

/** Direct access to a stack's database: its clock, and facts a test cannot see on screen. */
export class StackDb {
  readonly #pool: pg.Pool;

  constructor(stack: StackName) {
    this.#pool = new pg.Pool({ connectionString: databaseUrl(databaseName(stack)), max: 2 });
  }

  async rows<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.#pool.query<T>(text, values)).rows;
  }

  async one<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T> {
    const [row] = await this.rows<T>(text, values);
    if (!row) throw new Error(`no row: ${text}`);
    return row;
  }

  /** Campus date and time of app_now(), e.g. { day: '2026-12-07', time: '09:31' }. */
  async now(): Promise<{ day: string; time: string }> {
    return this.one(
      `select to_char(app_now() at time zone $1, 'YYYY-MM-DD') as day,
              to_char(app_now() at time zone $1, 'HH24:MI') as time`,
      [CAMPUS_TZ],
    );
  }

  /** Moves app_now() to a campus date and time; the clock keeps running from there. */
  async setNow(day: string, time: string): Promise<void> {
    await this.#pool.query(
      `update _e2e_clock set offset_ms = (extract(epoch from
         ((($1 || ' ' || $2)::timestamp at time zone $3) - clock_timestamp())) * 1000)::bigint`,
      [day, time, CAMPUS_TZ],
    );
  }

  async room(code: string): Promise<{ id: string; code: string; name: string; qr_token: string }> {
    return this.one('select id, code, name, qr_token from rooms where code = $1', [code]);
  }

  close(): Promise<void> {
    return this.#pool.end();
  }
}

/** Calendar arithmetic on YYYY-MM-DD strings. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

const ZH_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

/** ISO weekday, Monday = 1. */
export function weekdayOf(day: string): number {
  return ((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
}

/** How the app writes a day in short form: "12月21日 周一". */
export function zhShortDay(day: string): string {
  const [, m, d] = day.split('-').map(Number) as [number, number, number];
  return `${m}月${d}日 周${ZH_WEEKDAYS[weekdayOf(day) - 1] ?? ''}`;
}
