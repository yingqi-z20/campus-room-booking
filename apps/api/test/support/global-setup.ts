import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { MIGRATIONS_DIR, runMigrations } from '../../src/db/migrate.ts';
import { databaseUrl, maintenanceUrl, TEST_CAMPUS_TZ } from './env.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    templateDb: string;
  }
}

const CLOCK_SQL = new URL('./test-clock.sql', import.meta.url);
// Exercise Unicode room-code matching even when the database uses ASCII-only casing by default.
const TEMPLATE_OPTIONS = "template template0 encoding 'UTF8' locale_provider libc locale 'C'";

function migrationsHash(): string {
  const h = createHash('sha256');
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((x) => x.endsWith('.sql'))
    .sort()) {
    h.update(f).update(readFileSync(join(MIGRATIONS_DIR, f)));
  }
  h.update(readFileSync(CLOCK_SQL)).update(TEST_CAMPUS_TZ).update(TEMPLATE_OPTIONS);
  return h.digest('hex').slice(0, 12);
}

/**
 * Builds (or reuses) a migrated template database; each test file clones it.
 * Also removes clones left behind by crashed runs.
 */
export default async function setup(project: TestProject): Promise<void> {
  const template = `rooms_test_tpl_${migrationsHash()}`;
  const admin = new pg.Client({ connectionString: maintenanceUrl() });
  await admin.connect();
  try {
    const existing = await admin.query<{ datname: string }>(
      "select datname from pg_database where datname like 'rooms\\_test\\_%'",
    );
    const staleBefore = Math.floor(Date.now() / 1000) - 3600;
    for (const { datname } of existing.rows) {
      const clone = /^rooms_test_(\d+)_[0-9a-f]+$/.exec(datname);
      const staleTemplate = datname.startsWith('rooms_test_tpl_') && datname !== template;
      if (staleTemplate || (clone && Number(clone[1]) < staleBefore)) {
        await admin.query(`drop database if exists "${datname}" with (force)`);
      }
    }
    if (!existing.rows.some((r) => r.datname === template)) {
      const building = `${template}_building`;
      await admin.query(`drop database if exists "${building}" with (force)`);
      await admin.query(`create database "${building}" ${TEMPLATE_OPTIONS}`);
      const pool = new pg.Pool({ connectionString: databaseUrl(building), max: 2 });
      try {
        await runMigrations(pool, TEST_CAMPUS_TZ);
        await pool.query(readFileSync(CLOCK_SQL, 'utf8'));
      } finally {
        await pool.end();
      }
      await admin.query(`alter database "${building}" rename to "${template}"`);
    }
  } finally {
    await admin.end();
  }
  project.provide('templateDb', template);
}
