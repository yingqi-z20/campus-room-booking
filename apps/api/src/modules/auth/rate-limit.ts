import { sql, type Queryable } from '../../db/client.ts';

/** Fixed-window counters stored in PostgreSQL (shared by all API replicas). */
export async function rateHit(q: Queryable, key: string, windowMs: number): Promise<number> {
  const row = await q.one<{ count: number }>(sql`
    insert into rate_limits (key, window_start, count) values (${key}, app_now(), 1)
    on conflict (key) do update set
      count = case when rate_limits.window_start < app_now() - make_interval(secs => ${windowMs / 1000})
                   then 1 else rate_limits.count + 1 end,
      window_start = case when rate_limits.window_start < app_now() - make_interval(secs => ${windowMs / 1000})
                          then app_now() else rate_limits.window_start end
    returning count`);
  return row?.count ?? 1;
}

export async function rateCount(q: Queryable, key: string, windowMs: number): Promise<number> {
  const row = await q.one<{ count: number }>(sql`
    select count from rate_limits
    where key = ${key} and window_start >= app_now() - make_interval(secs => ${windowMs / 1000})`);
  return row?.count ?? 0;
}

export async function rateReset(q: Queryable, key: string): Promise<void> {
  await q.query(sql`delete from rate_limits where key = ${key}`);
}
