import {
  compareStrings,
  normalizeRows,
  overlaps,
  ScheduleError,
  type Candidate,
} from '@rooms/shared';
import type {
  BatchResult,
  PreviewRequest,
  PreviewResponse,
  PreviewRow,
  SubmitRequest,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex, uuidv7 } from '../../lib/ids.ts';
import { allowedRooms } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { notify } from '../notifications/notify.ts';
import { runDirect, type RunBooking } from './admission.ts';
import { PENDING_COLUMNS } from './approvals.ts';
import type { PendingCandidate } from './arbiter.ts';
import { spanKey } from './arbiter.ts';
import { claimAttachment } from './attachments.ts';
import { loadEvalContext } from './context.ts';
import {
  approvalRequestEvents,
  closeBookings,
  closePending,
  outcomeEvents,
  type ChangedBooking,
} from './engine.ts';
import { evaluateRows, stampOf, type EvaluatedRow } from './evaluate.ts';

function normalized(rows: readonly Candidate[]): Candidate[] {
  try {
    return normalizeRows(rows);
  } catch (err) {
    if (err instanceof ScheduleError) {
      throw new AppError('VALIDATION_FAILED', { issues: [{ path: 'rows', code: err.code }] });
    }
    throw err;
  }
}

function toPreviewRow(r: EvaluatedRow): PreviewRow {
  return {
    roomId: r.roomId,
    day: r.day,
    start: r.start,
    end: r.end,
    class: r.class,
    reasons: r.reasons,
    bypassed: r.bypassed,
    competing: r.competing,
    stamp: r.stamp,
  };
}

function summarize(rows: readonly EvaluatedRow[]): PreviewResponse {
  return {
    rows: rows.map(toPreviewRow),
    summary: {
      total: rows.length,
      blocked: rows.filter((r) => r.class === 'blocked').length,
      pending: rows.filter((r) => r.class === 'pending').length,
      auto: rows.filter((r) => r.class === 'auto').length,
    },
  };
}

/** Row by row: can these sessions be booked, and how (pending approval or at once)? */
export async function previewBooking(
  ctx: AppContext,
  userId: string,
  input: z.output<typeof PreviewRequest>,
  beforeBegin?: () => void,
): Promise<PreviewResponse> {
  const rows = normalized(input.rows);
  // Charge one connection per preview even though the evaluator requests several reads.
  return ctx.db.readSnapshot(async (q) => {
    const clock = await q.one<{ now: Date }>(sql`select app_now() as now`);
    if (!clock) throw new Error('app_now() returned no row');
    const c = await loadEvalContext(
      q,
      ctx.config.campusTz,
      userId,
      rows,
      input.attendees,
      clock.now,
    );
    return summarize(evaluateRows(rows, c));
  }, beforeBegin);
}

type SubmitInput = z.output<typeof SubmitRequest>;

/** Canonical request hash for idempotent replays (stamps excluded: they are derived). */
function requestHash(input: SubmitInput): string {
  const rows = input.rows
    .map((r) => `${r.roomId}|${r.day}|${r.start}|${r.end}`)
    .sort(compareStrings);
  const parts: unknown[] = [input.purpose, input.attendees, input.onlyAvailable, rows];
  // Left out when absent, so batches submitted before attachments existed still replay.
  if (input.attachmentId) parts.push(input.attachmentId);
  return sha256Hex(JSON.stringify(parts));
}

/** Piggyback a read on each replay check. An existing key always takes precedence. */
async function replay<T>(
  q: Pick<Tx, 'one'>,
  userId: string,
  key: string,
  hash: string,
  probe: SQL<T>,
) {
  const row = await q.one<{
    request_hash: string | null;
    result: BatchResult | null;
    probe: T;
  }>(sql`
    select b.request_hash, b.result, p.probe from (select ${probe} as probe) p
    left join booking_batches b on b.user_id = ${userId} and b.idempotency_key = ${key}`);
  if (!row) throw new Error('Batch lookup returned no row');
  if (row.request_hash !== null && row.request_hash !== hash)
    throw new AppError('IDEMPOTENCY_MISMATCH');
  return row;
}

/** A positive probe only permits a fresh, read-only conflict evaluation. */
function occupiedAt(userId: string, input: SubmitInput): SQL<Date | null> {
  const [r] = input.rows;
  if (
    !r ||
    input.rows.length !== 1 ||
    input.attachmentId ||
    input.onlyAvailable ||
    r.stamp !== stampOf(userId, r, 'auto')
  )
    return sql`null::timestamptz`;
  return sql`(select app_now() from bookings
    where room_id = ${r.roomId} and day = ${r.day} and status = 'approved'
      and start_min < ${r.end} and end_min > ${r.start} limit 1)`;
}

/** A row bypassed a room's rules, and the applicant no longer manages that room. */
class ExemptionLost extends Error {}

/**
 * Submits a batch. Protocol: replay and classify → wait without a connection → lock the
 * applicant → replay again and check for a confirmed single-slot conflict → lock all
 * rooms (id order) → evaluate and compare stamps → reject the requests
 * that auto-approved rows displace → lock and check the staged attachment, if any →
 * insert every row in one statement → audit and notify → check once more that the
 * applicant still manages the rooms whose rules their rows bypassed → commit. If not,
 * nothing is booked and the reply shows the rows as they stand now.
 */
export async function submitBooking(
  ctx: AppContext,
  actor: Actor,
  input: SubmitInput,
  run: RunBooking = runDirect,
): Promise<BatchResult> {
  const hash = requestHash(input);
  const ids = [...new Set(input.rows.map((r) => r.roomId))];
  // Classify the entire batch, including rows that onlyAvailable may later skip.
  // Do not trust a preview stamp for priority or hold a connection while waiting.
  const hasManual = sql<boolean>`exists(
    select from rooms where id = any(${sql.param(ids)}::uuid[]) and approval_mode = 'manual'
  )`;
  const { result, probe: manual } = await run('classify', (check) =>
    replay(ctx.db.withCheckoutCheck(check), actor.userId, input.idempotencyKey, hash, hasManual),
  );
  if (result) return result;
  return run(manual ? 'manual' : 'auto', (beforeBegin) =>
    writeBooking(ctx, actor, input, hash, beforeBegin),
  );
}

async function writeBooking(
  ctx: AppContext,
  actor: Actor,
  input: SubmitInput,
  hash: string,
  beforeBegin: () => void,
) {
  const write = async (tx: Tx) => {
    const user = await tx.one<{ enabled: boolean }>(
      sql`select enabled from users where id = ${actor.userId} for no key update`,
    );
    if (!user?.enabled) throw new AppError('ACCOUNT_DISABLED');
    const { result: again, probe: occupied } = await replay(
      tx,
      actor.userId,
      input.idempotencyKey,
      hash,
      occupiedAt(actor.userId, input),
    );
    if (again) return again;

    const rows = normalized(input.rows);
    if (occupied) {
      // Never cache tx.now() before the room locks. Cancellation or a mode change
      // may require us to fall through and evaluate again after waiting for them.
      const c = await loadEvalContext(
        tx,
        ctx.config.campusTz,
        actor.userId,
        rows,
        input.attendees,
        occupied,
      );
      const evaluated = evaluateRows(rows, c);
      const [row] = evaluated;
      if (
        row &&
        c.rooms.get(row.roomId)?.rules.approvalMode === 'auto' &&
        row.stamp !== input.rows[0]?.stamp &&
        row.reasons.some((r) => r.code === 'CONFLICT_APPROVED')
      ) {
        ctx.metrics.bookingEarlyConflicts.inc();
        throw new AppError('STALE_PREVIEW', { data: summarize(evaluated) });
      }
    }
    const roomIds = [...new Set(rows.map((r) => r.roomId))].sort();
    await tx.query(sql`
      select id from rooms where id = any(${sql.param(roomIds)}::uuid[])
      order by id for no key update`);
    const now = await tx.now();
    const c = await loadEvalContext(
      tx,
      ctx.config.campusTz,
      actor.userId,
      rows,
      input.attendees,
      now,
    );
    const evaluated = evaluateRows(rows, c);

    // Every normalized row must carry the stamp of its current outcome.
    const stamps = new Map(
      input.rows.map((r) => [`${spanKey(r.roomId, r.day)}|${r.start}|${r.end}`, r.stamp]),
    );
    const stale = evaluated.some(
      (r) => stamps.get(`${spanKey(r.roomId, r.day)}|${r.start}|${r.end}`) !== r.stamp,
    );
    if (stale || stamps.size !== evaluated.length) {
      throw new AppError('STALE_PREVIEW', { data: summarize(evaluated) });
    }
    const blocked = evaluated.filter((r) => r.class === 'blocked');
    if (blocked.length > 0 && !input.onlyAvailable) {
      throw new AppError('CONFLICTS_UNRESOLVED', { data: summarize(evaluated) });
    }
    const accepted = evaluated.filter((r) => r.class !== 'blocked');
    if (accepted.length === 0) throw new AppError('NO_BOOKABLE_ROWS');

    // Rows approved at once displace other people's overlapping requests.
    const auto = accepted.filter((r) => r.class === 'auto');
    let superseded: ChangedBooking[] = [];
    if (auto.length > 0) {
      const competitors = await tx.query<PendingCandidate>(sql`
        select ${PENDING_COLUMNS} from bookings b
        join unnest(${sql.param(auto.map((r) => r.roomId))}::uuid[],
                    ${sql.param(auto.map((r) => r.day))}::date[]) as k(room_id, day)
          on b.room_id = k.room_id and b.day = k.day
        where b.status = 'pending'`);
      const losers = competitors.filter((p) =>
        auto.some(
          (r) =>
            r.roomId === p.room_id &&
            r.day === p.day &&
            overlaps(r, { start: p.start_min, end: p.end_min }),
        ),
      );
      superseded = await closePending(
        tx,
        [...new Map(losers.map((l) => [l.id, l])).values()].map((l) => ({
          id: l.id,
          status: 'rejected',
          reason: 'superseded',
          note: null,
        })),
        null,
      );
    }

    // Files are locked after bookings, as when a review claims its photos.
    if (input.attachmentId) await claimAttachment(tx, actor.userId, input.attachmentId);
    const batchId = uuidv7();
    const items = accepted.map((r) => ({
      id: uuidv7(),
      room_id: r.roomId,
      day: r.day,
      start_min: r.start,
      end_min: r.end,
      status: r.class === 'auto' ? 'approved' : 'pending',
    }));
    const result: BatchResult = {
      batchId,
      bookingIds: items.map((i) => i.id),
      approved: items.filter((i) => i.status === 'approved').length,
      pending: items.filter((i) => i.status === 'pending').length,
    };
    await tx.query(sql`
      insert into booking_batches (id, user_id, idempotency_key, request_hash, purpose, attendees,
                                   attachment_id, result)
      values (${batchId}, ${actor.userId}, ${input.idempotencyKey}, ${hash}, ${input.purpose},
              ${input.attendees}, ${input.attachmentId ?? null}, ${JSON.stringify(result)}::jsonb)`);
    const inserted = await tx.query<ChangedBooking>(sql`
      with ins as (
        insert into bookings (id, batch_id, user_id, room_id, day, start_min, end_min, status,
                              attendees, decided_at, checkin_mode, checkin_opens_at,
                              checkin_closes_at, attendance)
        select v.id, ${batchId}, ${actor.userId}, v.room_id, v.day, v.start_min, v.end_min,
               v.status, ${input.attendees},
               case when v.status = 'approved' then app_now() end,
               case when v.status = 'approved' then r.checkin_mode else 'none' end,
               case when v.status = 'approved' and r.checkin_mode <> 'none'
                    then ((v.day + make_interval(mins => v.start_min)) at time zone ${ctx.config.campusTz})
                         - make_interval(mins => r.checkin_open_before) end,
               case when v.status = 'approved' and r.checkin_mode <> 'none'
                    then ((v.day + make_interval(mins => v.start_min)) at time zone ${ctx.config.campusTz})
                         + make_interval(mins => r.checkin_close_after) end,
               case when v.status = 'approved' and r.checkin_mode <> 'none' then 'expected' end
        from jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
               as v(id uuid, room_id uuid, day date, start_min int, end_min int, status text)
        join rooms r on r.id = v.room_id
        returning id, user_id, room_id, day, start_min, end_min, status
      )
      select ins.id, ins.user_id, ins.room_id, r.department_id, ins.day, ins.start_min,
             ins.end_min, ins.status, null as reason, r.code as room_code, r.name as room_name,
             r.name_en as room_name_en
      from ins join rooms r on r.id = ins.room_id`);

    const departments = new Map(inserted.map((b) => [b.room_id, b.department_id]));
    await audit(tx, actor, [
      ...roomIds
        .map((roomId) => {
          const mine = inserted.filter((b) => b.room_id === roomId);
          return {
            action: 'booking.submit',
            targetType: 'batch',
            targetId: batchId,
            roomId,
            departmentId: departments.get(roomId) ?? null,
            data: {
              count: mine.length,
              approved: mine.filter((b) => b.status === 'approved').length,
              overridden: evaluated.some((r) => r.roomId === roomId && r.bypassed.length > 0),
            },
          };
        })
        .filter((e) => e.data.count > 0),
      ...superseded.map((b) => ({
        action: 'booking.superseded',
        targetType: 'booking',
        targetId: b.id,
        roomId: b.room_id,
        departmentId: b.department_id,
        data: { by: batchId },
      })),
    ]);
    await notify(tx, { mail: ctx.config.mail.enabled }, batchId, [
      ...(await approvalRequestEvents(
        tx,
        inserted.filter((b) => b.status === 'pending'),
      )),
      ...outcomeEvents(superseded),
    ]);
    // Rejecting displaced requests and queueing e-mail may have waited for other locks.
    const exempted = [
      ...new Set(accepted.filter((r) => r.bypassed.length > 0).map((r) => r.roomId)),
    ];
    if ((await allowedRooms(tx, actor.userId, exempted, 'manage')).size < exempted.length) {
      throw new ExemptionLost();
    }
    return result;
  };
  return ctx.db.tx(write, { beforeBegin }).catch(async (err: unknown) => {
    if (!(err instanceof ExemptionLost)) throw err;
    const rows = input.rows.map(({ roomId, day, start, end }) => ({ roomId, day, start, end }));
    const fresh = await previewBooking(ctx, actor.userId, { rows, attendees: input.attendees });
    throw new AppError('STALE_PREVIEW', { data: fresh });
  });
}

/** Withdraws the applicant's own requests or upcoming approved bookings. */
export async function cancelBookings(
  ctx: AppContext,
  actor: Actor,
  ids: readonly string[],
): Promise<{ id: string; ok: boolean; code: string | null }[]> {
  const unique = [...new Set(ids)];
  return ctx.db.tx(async (tx) => {
    // Serialize against check-in, attendance corrections and the no-show worker.
    await tx.query(sql`select id from users where id = ${actor.userId} for no key update`);
    const rows = await tx.query<{
      id: string;
      user_id: string;
      status: string;
      starts_at: Date;
      attendance: string | null;
    }>(sql`
      select id, user_id, status, starts_at, attendance from bookings
      where id = any(${sql.param(unique)}::uuid[]) order by id for no key update`);
    const now = await tx.now();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const results = unique.map((id) => {
      const b = byId.get(id);
      if (!b) return { id, ok: false, code: 'NOT_FOUND' };
      if (b.user_id !== actor.userId) return { id, ok: false, code: 'FORBIDDEN' };
      if (
        b.starts_at <= now ||
        b.attendance === 'checked_in' ||
        (b.status !== 'pending' && b.status !== 'approved')
      ) {
        return { id, ok: false, code: 'NOT_CANCELLABLE' };
      }
      return { id, ok: true, code: null };
    });
    const { changed, events } = await closeBookings(
      tx,
      results
        .filter((r) => r.ok)
        .map((r) => ({ id: r.id, status: 'cancelled', reason: 'user', note: null })),
      actor,
    );
    await audit(
      tx,
      actor,
      changed.map((b) => ({
        action: 'booking.cancel',
        targetType: 'booking',
        targetId: b.id,
        roomId: b.room_id,
        departmentId: b.department_id,
      })),
    );
    await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), events);
    return results;
  });
}
