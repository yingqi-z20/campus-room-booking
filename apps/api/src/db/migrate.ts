import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const MIGRATION_LOCK = 72_000_301;

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}

function journal(): Journal {
  return JSON.parse(readFileSync(`${MIGRATIONS_DIR}/meta/_journal.json`, 'utf8')) as Journal;
}

export class SchemaError extends Error {
  override name = 'SchemaError';
}

/**
 * Applies pending migrations (serialised across processes by an advisory lock) and
 * records the campus time zone on first run. Refuses to continue if the database was
 * initialised with a different time zone, since stored instants depend on it.
 */
export async function runMigrations(pool: pg.Pool, campusTz: string): Promise<{ applied: number }> {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await assertUtf8(client);
    const before = await appliedCount(client);
    await migrate(drizzle({ client, casing: 'snake_case' }), { migrationsFolder: MIGRATIONS_DIR });
    const after = await appliedCount(client);
    await client.query(
      'insert into instance (id, campus_tz) values (true, $1) on conflict (id) do nothing',
      [campusTz],
    );
    await assertInstance(client, campusTz);
    return { applied: after - before };
  } finally {
    await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => undefined);
    client.release();
  }
}

async function assertUtf8(client: pg.PoolClient | pg.Pool): Promise<void> {
  const { rows } = await client.query<{ server_encoding: string }>('show server_encoding');
  const encoding = rows[0]?.server_encoding;
  if (encoding !== 'UTF8') {
    throw new SchemaError(
      `PostgreSQL server_encoding must be UTF8 (found ${encoding}). ` +
        'Create a new database with createdb -T template0 -E UTF8 <name>.',
    );
  }
}

async function appliedCount(client: pg.PoolClient | pg.Pool): Promise<number> {
  const exists = await client.query<{ ok: boolean }>(
    "select to_regclass('drizzle.__drizzle_migrations') is not null as ok",
  );
  if (!exists.rows[0]?.ok) return 0;
  const r = await client.query<{ n: number }>(
    'select count(*)::int as n from drizzle.__drizzle_migrations',
  );
  return r.rows[0]?.n ?? 0;
}

async function assertInstance(client: pg.PoolClient | pg.Pool, campusTz: string): Promise<void> {
  const r = await client.query<{ campus_tz: string }>('select campus_tz from instance');
  const stored = r.rows[0]?.campus_tz;
  if (!stored) throw new SchemaError('database is not initialised; run `pnpm cli migrate`');
  if (stored !== campusTz) {
    throw new SchemaError(
      `CAMPUS_TZ is ${campusTz} but the database was initialised with ${stored}; ` +
        'stored booking instants depend on it, so the setting cannot change',
    );
  }
}

/** Startup checks for the database encoding, applied migrations and campus time zone. */
export async function assertSchemaReady(pool: pg.Pool, campusTz: string): Promise<void> {
  await assertUtf8(pool);
  const expected = journal().entries.length;
  const applied = await appliedCount(pool);
  if (applied < expected) {
    throw new SchemaError(
      `database schema is behind (${applied}/${expected} migrations); run \`pnpm cli migrate\``,
    );
  }
  await assertInstance(pool, campusTz);
}
