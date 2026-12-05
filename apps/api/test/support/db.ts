import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { Database, sql } from '../../src/db/client.ts';
import { databaseUrl, maintenanceUrl } from './env.ts';

export const quietLog = {
  warn: () => undefined,
  error: () => undefined,
};

export interface TestDb {
  name: string;
  url: string;
  db: Database;
  /** Freezes app_now() at `at` (ISO string or Date); null returns to the wall clock. */
  setClock(at: string | Date | null): Promise<void>;
  drop(): Promise<void>;
}

async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: maintenanceUrl() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Clones the migrated template into a fresh database for one test file. */
export async function createTestDb(options: { poolMax?: number } = {}): Promise<TestDb> {
  const template = inject('templateDb');
  const name = `rooms_test_${Math.floor(Date.now() / 1000)}_${randomBytes(4).toString('hex')}`;
  await withAdmin(async (c) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await c.query(`create database "${name}" template "${template}"`);
        return;
      } catch (err) {
        // 55006: template briefly in use by a concurrent clone.
        if ((err as { code?: string }).code !== '55006' || attempt > 20) throw err;
        await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
      }
    }
  });
  const url = databaseUrl(name);
  const db = new Database({
    url,
    max: options.poolMax ?? 20,
    applicationName: 'rooms-test',
    log: quietLog,
  });
  return {
    name,
    url,
    db,
    async setClock(at) {
      const value = at === null ? null : new Date(at);
      await db.query(sql`update _test_clock set at = ${value} where id`);
    },
    async drop() {
      await db.close();
      await withAdmin((c) => c.query(`drop database if exists "${name}" with (force)`));
    },
  };
}
