import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { rebuildDatabase, reportPeriod } from '../scripts/capacity/inputs.ts';
import { createTestDb } from './support/db.ts';

describe('capacity database prerequisites', () => {
  const ready = {
    version: 180000,
    max_length: 63,
    can_create: true,
    icu: true,
    btree_gist: true,
    pg_trgm: true,
  };

  it.each([
    [{ version: 170000 }, 'PostgreSQL 18'],
    [{ max_length: 12 }, 'too long'],
    [{ can_create: false }, 'CREATEDB'],
    [{ icu: false }, 'ICU'],
    [{ btree_gist: false }, 'btree_gist'],
    [{ pg_trgm: false }, 'pg_trgm'],
  ] as const)('keeps the old database on a failed check (%o)', async (missing, message) => {
    const query = vi.fn().mockResolvedValue({ rows: [{ ...ready, ...missing }] });
    await expect(rebuildDatabase({ query }, 'rooms_test_capacity')).rejects.toThrow(message);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\s*select /i));
  });

  it('rejects non-test names before issuing SQL', async () => {
    const query = vi.fn();
    await expect(rebuildDatabase({ query }, 'rooms_dev')).rejects.toThrow('refusing');
    expect(query).not.toHaveBeenCalled();
  });
});

it('keeps the original 31-day workload separate from the dashboard including leap day', () => {
  expect(reportPeriod('2024-03-29', 31)).toEqual({
    label: '近 31 天',
    range: { from: '2024-02-28', to: '2024-03-29' },
  });
  expect(reportPeriod('2024-03-29', 30)).toEqual({
    label: '近 30 天',
    range: { from: '2024-02-29', to: '2024-03-29' },
  });
});

it('seeds a small run and preserves every digit at the largest account numbers', async () => {
  const t = await createTestDb({ poolMax: 1 });
  try {
    const seed = readFileSync(new URL('../scripts/capacity/seed.sql', import.meta.url), 'utf8');
    await t.db.pool.query(`
      set cap.rooms = '10';
      set cap.users = '20';
      set cap.bookings = '50';
      set cap.today = '2026-12-13';
      set cap.past_days = '150';
      set cap.future_days = '35';
      ${seed}`);
    const accounts = await t.db.pool.query(`
      select username, email from users where username in ('u000001', 'cap.mgr0001')
      order by username`);
    expect(accounts.rows).toEqual([
      { username: 'cap.mgr0001', email: 'mgr1@example.edu' },
      { username: 'u000001', email: 'u000001@example.edu' },
    ]);
    // Exercise the seed's actual formatter without creating a million users.
    const numbers = await t.db.pool.query(`
      select pg_temp.cap_number(n, digits) as suffix from (values
        (1000, 4), (9999, 4), (10000, 4), (20000, 4),
        (100000, 6), (999999, 6), (1000000, 6)) as v(n, digits)
      order by n`);
    expect(numbers.rows.map((r: { suffix: string }) => r.suffix)).toEqual([
      '1000',
      '9999',
      '10000',
      '20000',
      '100000',
      '999999',
      '1000000',
    ]);
  } finally {
    await t.drop();
  }
});
