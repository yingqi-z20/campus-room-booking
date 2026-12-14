import { addDays } from '@rooms/shared';
import type pg from 'pg';

export function checkDatabaseName(name: string): void {
  if (!/^rooms_test_[a-z0-9_]+$/.test(name)) {
    throw new Error(`refusing to use database "${name}": expected ^rooms_test_[a-z0-9_]+$`);
  }
}

/** Check the maintenance database before disconnecting anyone or dropping the previous run. */
export async function rebuildDatabase(
  admin: Pick<pg.Client, 'query'>,
  name: string,
): Promise<void> {
  checkDatabaseName(name);
  const { rows } = await admin.query<{
    version: number;
    max_length: number;
    can_create: boolean;
    icu: boolean;
    btree_gist: boolean;
    pg_trgm: boolean;
  }>(`
    select current_setting('server_version_num')::int as version,
           current_setting('max_identifier_length')::int as max_length,
           rolsuper or rolcreatedb as can_create,
           exists (select from pg_collation where collprovider = 'i') as icu,
           exists (select from pg_available_extensions where name = 'btree_gist') as btree_gist,
           exists (select from pg_available_extensions where name = 'pg_trgm') as pg_trgm
    from pg_roles where rolname = current_user`);
  const server = rows[0];
  if (!server) throw new Error('could not verify the current PostgreSQL role');
  if (name.length > server.max_length) throw new Error('capacity database name too long');
  if (server.version < 180000) throw new Error('capacity checks require PostgreSQL 18 or newer');
  if (!server.can_create) throw new Error('capacity checks require CREATEDB');
  if (!server.icu) throw new Error('no ICU collations found in the maintenance database');
  for (const ext of ['btree_gist', 'pg_trgm'] as const) {
    if (!server[ext]) throw new Error(`missing PostgreSQL extension: ${ext}`);
  }
  await admin.query(`drop database if exists "${name}" with (force)`);
  await admin.query(`create database "${name}" template template0 encoding 'UTF8'`);
}

/** Both dates are inclusive. Keep the original benchmark's extra day for historical comparisons. */
export function reportPeriod(today: string, days: 30 | 31) {
  const range = { from: addDays(today, 1 - days), to: today };
  return { range, label: `近 ${days} 天` };
}
