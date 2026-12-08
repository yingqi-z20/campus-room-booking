import type { Dir } from 'node:fs';
import { opendir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import { ATTACHMENT_DIR, removeAttachment } from '../files/attachments.ts';
import { removeImage } from '../files/images.ts';

/** Files younger than this are left alone (an upload may be between disk and database). */
const FILE_GRACE_MS = 24 * 3_600_000;
const SWEEP_BATCH_SIZE = 256;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PHOTO_NAME = new RegExp(`^(${UUID})-(?:large|thumb)\\.webp$`);
const ATTACHMENT_NAME = new RegExp(`^(${UUID})$`);

async function deleted(q: Queryable, statement: SQL): Promise<number> {
  const row = await q.one<{ n: number }>(sql`
    with gone as (${statement} returning 1) select count(*)::int as n from gone`);
  return row?.n ?? 0;
}

interface SweepFile {
  name: string;
  id: string | null;
}

async function removeStrayBatch(
  q: Queryable,
  folder: string,
  batch: SweepFile[],
  cutoff: number,
): Promise<number> {
  const ids = [...new Set(batch.flatMap((f) => (f.id ? [f.id] : [])))];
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
  for (const f of batch) {
    if (f.id && known.has(f.id)) continue;
    const path = join(folder, f.name);
    const info = await stat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!info?.isFile() || info.mtimeMs >= cutoff) continue;
    await rm(path, { force: true });
    removed++;
  }
  return removed;
}

/** Look up file IDs in batches. Only unregistered and temporary files need an age check. */
async function sweepFiles(q: Queryable, folder: string, pattern: RegExp): Promise<number> {
  let entries: Dir;
  try {
    entries = await opendir(folder);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  const cutoff = Date.now() - FILE_GRACE_MS;
  const batch: SweepFile[] = [];
  let removed = 0;
  for await (const entry of entries) {
    if (!entry.isFile()) continue;
    const id = pattern.exec(entry.name)?.[1] ?? null;
    if (!id && !entry.name.endsWith('.tmp')) continue;
    batch.push({ name: entry.name, id });
    if (batch.length === SWEEP_BATCH_SIZE) {
      removed += await removeStrayBatch(q, folder, batch, cutoff);
      batch.length = 0;
    }
  }
  return removed + (await removeStrayBatch(q, folder, batch, cutoff));
}

/** Reconcile the attachment volume with all file records, including historical bookings. */
export async function sweepAttachmentFiles(ctx: AppContext): Promise<{ strayAttachments: number }> {
  const folder = join(ctx.config.uploads.dir, ATTACHMENT_DIR);
  return { strayAttachments: await sweepFiles(ctx.db, folder, ATTACHMENT_NAME) };
}

/** Locks expired staged attachments and returns only the rows this transaction removes. */
export async function deleteUnclaimedAttachments(tx: Tx): Promise<{ id: string }[]> {
  const candidates = await tx.query<{ id: string }>(sql`
    select f.id from files f
    where f.kind = 'booking_attachment' and f.created_at < app_now() - interval '24 hours'
      and not exists (select 1 from booking_batches bb where bb.attachment_id = f.id)
    order by f.id for update skip locked`);
  if (!candidates.length) return [];
  // A claim can commit after the SELECT takes its snapshot but before it locks the file.
  // Recheck in a fresh snapshot while holding the candidate locks.
  return tx.query<{ id: string }>(sql`
    delete from files f where f.id = any(${sql.param(candidates.map((f) => f.id))}::uuid[])
      and not exists (select 1 from booking_batches bb where bb.attachment_id = f.id)
    returning f.id`);
}

/**
 * Housekeeping: expired sign-in state, sessions and counters; photos no room shows any
 * more; booking attachments no submission claimed; delivered mail older than 90 days.
 * Notifications, bookings (with their attachments) and the audit log are kept.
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
  // The longest counter windows are the daily review photo and attachment allowances.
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
    where f.kind in ('room_photo', 'review_photo')
      and coalesce(f.review_link_changed_at, f.created_at) < app_now() - interval '1 day'
      and not exists (select 1 from rooms r where r.photo_id = f.id)
      and not exists (select 1 from room_photos p where p.file_id = f.id)
      and not exists (select 1 from review_photos p where p.file_id = f.id)
    returning f.id`);
  for (const f of orphans) await removeImage(ctx.config.uploads.dir, f.id);
  const unclaimed = await db.tx(deleteUnclaimedAttachments);
  for (const f of unclaimed) await removeAttachment(ctx.config.uploads.dir, f.id);
  const dir = ctx.config.uploads.dir;
  const strayFiles = await sweepFiles(db, join(dir, 'photos'), PHOTO_NAME);
  return {
    authRequests,
    sessions,
    rateLimits,
    mail,
    photos: orphans.length,
    attachments: unclaimed.length,
    strayFiles,
  };
}
