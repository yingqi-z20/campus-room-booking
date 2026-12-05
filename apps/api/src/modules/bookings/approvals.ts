import { overlaps, type Span } from '@rooms/shared';
import { sql, type Tx } from '../../db/client.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import {
  arbitrate,
  spanKey,
  type ApproveFailure,
  type ArbiterRoom,
  type PendingCandidate,
} from './arbiter.ts';
import { approveBookings, closeBookings, lockBookings, type ChangedBooking } from './engine.ts';

export const PENDING_COLUMNS = sql`b.id, b.user_id, b.room_id, b.day, b.start_min, b.end_min,
  b.attendees, b.starts_at, b.created_at`;

export interface ApprovalOutcome {
  approved: ChangedBooking[];
  /** Pending requests that lost to an approval (rejected as `superseded`). */
  superseded: ChangedBooking[];
  failures: Map<string, ApproveFailure>;
}

/** Approved spans on the given room-days. */
export async function approvedSpans(
  tx: Tx,
  pairs: readonly { room_id: string; day: string }[],
): Promise<Map<string, Span[]>> {
  const map = new Map<string, Span[]>();
  if (pairs.length === 0) return map;
  const rows = await tx.query<{ room_id: string; day: string; start_min: number; end_min: number }>(
    sql`
      select b.room_id, b.day, b.start_min, b.end_min from bookings b
      join unnest(${sql.param(pairs.map((p) => p.room_id))}::uuid[],
                  ${sql.param(pairs.map((p) => p.day))}::date[]) as k(room_id, day)
        on b.room_id = k.room_id and b.day = k.day
      where b.status = 'approved'`,
  );
  for (const r of rows) {
    const key = spanKey(r.room_id, r.day);
    const list = map.get(key) ?? [];
    list.push({ start: r.start_min, end: r.end_min });
    map.set(key, list);
  }
  return map;
}

const uniquePairs = (rows: readonly { room_id: string; day: string }[]) => {
  const seen = new Map<string, { room_id: string; day: string }>();
  for (const r of rows) seen.set(spanKey(r.room_id, r.day), { room_id: r.room_id, day: r.day });
  return [...seen.values()];
};

/**
 * Approves `targets` first come first served and rejects the pending requests that
 * overlap the new approvals (`superseded`). With `supersedeAll`, requests overlapping any
 * approved booking are rejected too (used when a room switches to automatic approval and
 * nobody will review leftovers). The caller holds the room locks.
 */
export async function approveInOrder(
  tx: Tx,
  candidates: readonly PendingCandidate[],
  actorId: string | null,
  options: { supersedeAll?: boolean } = {},
): Promise<ApprovalOutcome> {
  if (candidates.length === 0) return { approved: [], superseded: [], failures: new Map() };
  // Lock the targets (id order) and drop those withdrawn or expired since they were read.
  const candidateIds = candidates.map((t) => t.id);
  await lockBookings(tx, candidateIds);
  const live = await tx.query<{ id: string }>(sql`
    select id from bookings where id = any(${sql.param(candidateIds)}::uuid[]) and status = 'pending'`);
  const liveIds = new Set(live.map((r) => r.id));
  const targets = candidates.filter((t) => liveIds.has(t.id));
  if (targets.length === 0) return { approved: [], superseded: [], failures: new Map() };
  const roomIds = [...new Set(targets.map((t) => t.room_id))];
  const pairs = uniquePairs(targets);
  const days = pairs.map((p) => p.day).sort();
  const [roomRows, existing, book] = await Promise.all([
    tx.query<{ id: string } & ArbiterRoom>(
      sql`select id, enabled, capacity from rooms where id = any(${sql.param(roomIds)}::uuid[])`,
    ),
    approvedSpans(tx, pairs),
    loadScheduleBook(tx, roomIds, days[0] ?? '1970-01-01', days.at(-1) ?? '1970-01-01'),
  ]);
  const now = await tx.now();
  const { approve, failures } = arbitrate({
    targets,
    approved: existing,
    rooms: new Map(roomRows.map((r) => [r.id, r])),
    slots: (roomId, day) => book.day(roomId, day).slots,
    now,
  });
  const approved = await approveBookings(
    tx,
    approve.map((b) => b.id),
    actorId,
  );

  // Pending requests overlapping what was just approved can never be approved now.
  const fresh = new Map<string, Span[]>();
  for (const b of approve) {
    const key = spanKey(b.room_id, b.day);
    fresh.set(key, [...(fresh.get(key) ?? []), { start: b.start_min, end: b.end_min }]);
  }
  const blocking = options.supersedeAll ? existing : fresh;
  const approvedIds = new Set(approve.map((b) => b.id));
  const competitors = await tx.query<PendingCandidate>(sql`
    select ${PENDING_COLUMNS} from bookings b
    join unnest(${sql.param(pairs.map((p) => p.room_id))}::uuid[],
                ${sql.param(pairs.map((p) => p.day))}::date[]) as k(room_id, day)
      on b.room_id = k.room_id and b.day = k.day
    where b.status = 'pending'`);
  const losers = competitors.filter(
    (c) =>
      !approvedIds.has(c.id) &&
      (blocking.get(spanKey(c.room_id, c.day)) ?? []).some((s) =>
        overlaps(s, { start: c.start_min, end: c.end_min }),
      ),
  );
  const superseded = await closeBookings(
    tx,
    losers.map((l) => ({ id: l.id, status: 'rejected', reason: 'superseded', note: null })),
    actorId,
  );
  return { approved, superseded, failures };
}
