import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import { removeImage } from '../files/images.ts';

/** Files younger than this are left alone (an upload may be between disk and database). */
const FILE_GRACE_MS = 24 * 3_600_000;
const PHOTO_NAME =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(?:large|thumb)\.webp$/;

async function deleted(q: Queryable, statement: SQL): Promise<number> {
  const row = await q.one<{ n: number }>(sql`
    with gone as (${statement} returning 1) select count(*)::int as n from gone`);
  return row?.n ?? 0;
}

/**
 * Photo files on disk that no `files` row knows about (a crash between writing and
 * committing, or a row removed below) and stale temporary files.
 */
async function sweepPhotos(q: Queryable, dir: string): Promise<number> {
  const photos = join(dir, 'photos');
  let names: string[];
  try {
    names = await readdir(photos);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  const cutoff = Date.now() - FILE_GRACE_MS;
  const old: { name: string; id: string | null }[] = [];
  for (const name of names) {
    const id = PHOTO_NAME.exec(name)?.[1] ?? null;
    if (!id && !name.endsWith('.tmp')) continue; // not ours
    const info = await stat(join(photos, name)).catch(() => null);
    if (info?.isFile() && info.mtimeMs < cutoff) old.push({ name, id });
  }
  const ids = [...new Set(old.flatMap((f) => (f.id ? [f.id] : [])))];
  const known = new Set(
    ids.length === 0
      ? []
      : (
          await q.query<{ id: string }>(
            sql`select id from files where id = any(${sql.param(ids)}::uuid[])`,
          )
        ).map((r) => r.id),
  );
  let removed = 0;
  for (const f of old) {
    if (f.id && known.has(f.id)) continue;
    await rm(join(photos, f.name), { force: true });
    removed++;
  }
  return removed;
}

/**
 * Housekeeping: expired sign-in state, sessions and counters; photos no room shows any
 * more; delivered mail older than 90 days. Notifications, bookings and the audit log
 * are kept.
 */
export async function cleanup(ctx: AppContext): Promise<Record<string, number>> {
  const db = ctx.db;
  const idleSeconds = Math.round(ctx.config.auth.sessionIdleMs / 1000);
  const authRequests = await deleted(
    db,
    sql`delete from auth_requests where expires_at < app_now()`,
  );
  const sessions = await deleted(
    db,
    sql`delete from sessions
        where expires_at < app_now() or last_seen_at < app_now() - make_interval(secs => ${idleSeconds})`,
  );
  // The longest counter window is the daily review photo allowance.
  const rateLimits = await deleted(
    db,
    sql`delete from rate_limits where window_start < app_now() - interval '24 hours'`,
  );
  const mail = await deleted(
    db,
    sql`delete from email_outbox
        where status in ('sent', 'skipped', 'failed') and updated_at < app_now() - interval '90 days'`,
  );
  // Staged or detached photos. A review edit starts a new grace period for its removed files.
  const orphans = await db.query<{ id: string }>(sql`
    delete from files f
    where coalesce(f.review_link_changed_at, f.created_at) < app_now() - interval '1 day'
      and not exists (select 1 from rooms r where r.photo_id = f.id)
      and not exists (select 1 from room_photos p where p.file_id = f.id)
      and not exists (select 1 from review_photos p where p.file_id = f.id)
    returning f.id`);
  for (const f of orphans) await removeImage(ctx.config.uploads.dir, f.id);
  const strayFiles = await sweepPhotos(db, ctx.config.uploads.dir);
  return {
    authRequests,
    sessions,
    rateLimits,
    mail,
    photos: orphans.length,
    strayFiles,
  };
}
