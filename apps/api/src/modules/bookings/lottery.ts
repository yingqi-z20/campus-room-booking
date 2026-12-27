import type {
  LotteryApplyRequest,
  LotteryEntry,
  LotteryPlan,
  LotteryResult,
} from '@rooms/shared/contracts';
import type { AppContext } from '../../context.ts';
import { sql, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex, uuidv7 } from '../../lib/ids.ts';
import { assertRoomAccess, recheckRoomAccess } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { notify } from '../notifications/notify.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import { PENDING_COLUMNS, spansByRoomDay, uniquePairs } from './approvals.ts';
import {
  arbitrateInOrder,
  isOccupied,
  type ApprovalContext,
  type PendingCandidate,
} from './arbiter.ts';
import { approveBookings, closePending, outcomeEvents } from './engine.ts';
import { lotteryGroups, shuffle } from './lottery-draw.ts';

interface Candidate extends PendingCandidate {
  status: 'pending' | 'approved';
}

interface Room {
  id: string;
  code: string;
  name: string;
  name_en: string | null;
  enabled: boolean;
  capacity: number;
}

/** Read from one snapshot for preview, or recompute after locking the whole batch for apply. */
async function computePlan(tx: Tx, actor: Actor, ids: readonly string[], lock: boolean) {
  const selected = new Set(ids.map((id) => id.toLowerCase()).sort());
  const seeds = await tx.query<{ room_id: string; day: string }>(sql`
    select room_id, day from bookings where id = any(${sql.param([...selected])}::uuid[])`);
  if (seeds.length !== selected.size) throw new AppError('NOT_FOUND');
  const pairs = uniquePairs(seeds);
  const roomIds = [...new Set(pairs.map((p) => p.room_id))].sort();
  await assertRoomAccess(tx, actor.userId, roomIds, 'manage');
  const rooms = await tx.query<Room>(sql`
    select id, code, name, name_en, enabled, capacity from rooms
    where id = any(${sql.param(roomIds)}::uuid[])
    order by id ${lock ? sql`for no key update` : sql``}`);
  const byRoom = new Map(rooms.map((r) => [r.id, r]));

  // Cancellations don't lock the room. Take all relevant booking locks in one ID order,
  // including approved bookings whose cancellation can change eligibility.
  const rows = await tx.query<Candidate>(sql`
    select ${PENDING_COLUMNS}, b.status
    from bookings b
    join unnest(${sql.param(pairs.map((p) => p.room_id))}::uuid[],
                ${sql.param(pairs.map((p) => p.day))}::date[]) as k(room_id, day)
      on b.room_id = k.room_id and b.day = k.day
    where b.status in ('pending', 'approved')
    order by b.id ${lock ? sql`for no key update of b` : sql``}`);
  if (lock) await assertRoomAccess(tx, actor.userId, roomIds, 'manage');
  const days = pairs.map((p) => p.day).sort();
  const book = await loadScheduleBook(tx, roomIds, days[0]!, days[days.length - 1]!);
  const context: ApprovalContext = {
    approved: spansByRoomDay(rows.filter((b) => b.status === 'approved')),
    rooms: byRoom,
    slots: (roomId, day) => book.slots(roomId, day),
    now: await tx.now(),
  };
  const { groups, affected } = lotteryGroups(
    rows.filter((b) => b.status === 'pending'),
    selected,
    context,
  );
  // A join in the locking statement would see names from before the wait. Read the
  // displayed applicants in one fresh statement after all booking locks are held.
  const userIds = new Set([...groups.flat(), ...affected].map((b) => b.user_id));
  const applicants = await tx.query<LotteryEntry['applicant']>(sql`
    select id, name, username from users where id = any(${sql.param([...userIds])}::uuid[])`);
  const byUser = new Map(applicants.map((u) => [u.id, u]));
  const toEntry = (b: Candidate): LotteryEntry => {
    const room = byRoom.get(b.room_id)!;
    return {
      id: b.id,
      room: { id: room.id, code: room.code, name: room.name, nameEn: room.name_en },
      day: b.day,
      start: b.start_min,
      end: b.end_min,
      applicant: byUser.get(b.user_id)!,
      attendees: b.attendees,
    };
  };
  const participants = new Set(groups.flatMap((group) => group.map((b) => b.id)));
  const skipped = [...selected].filter((id) => !participants.has(id));
  // Bind the whole displayed roster, including group boundaries, not just its size.
  const preview = {
    groups: groups.map((group) => group.map(toEntry)),
    affected: affected.map(toEntry),
    skipped,
  };
  const token = sha256Hex(JSON.stringify(['lottery-v1', actor.userId, [...selected], preview]));
  return { plan: { token, ...preview }, groups, affected, context, roomIds };
}

export function planLottery(
  ctx: AppContext,
  actor: Actor,
  ids: readonly string[],
): Promise<LotteryPlan> {
  return ctx.db.tx(async (tx) => (await computePlan(tx, actor, ids, false)).plan, {
    readOnly: true,
    isolation: 'repeatable read',
  });
}

export function applyLottery(
  ctx: AppContext,
  actor: Actor,
  input: LotteryApplyRequest,
): Promise<LotteryResult> {
  return ctx.db.tx(async (tx) => {
    const { plan, groups, affected, context, roomIds } = await computePlan(
      tx,
      actor,
      input.ids,
      true,
    );
    if (!groups.length || input.token !== plan.token) throw new AppError('STALE_PLAN');

    const drawId = uuidv7();
    const ranks = new Map<string, { group: number; rank: number; size: number }>();
    const order = groups.flatMap((group, index) => {
      const drawn = shuffle(group);
      drawn.forEach((b, i) =>
        ranks.set(b.id, { group: index + 1, rank: i + 1, size: group.length }),
      );
      return drawn;
    });
    const { approve, failures } = arbitrateInOrder(context, order);
    const winners = approve.map((b) => b.id);
    const taken = spansByRoomDay(approve);
    const superseded = affected.filter((b) => isOccupied(b, taken)).map((b) => b.id);
    const losers = [...failures.keys(), ...superseded];
    const approved = await approveBookings(tx, winners, actor.userId);
    const rejected = await closePending(
      tx,
      losers.map((id) => ({ id, status: 'rejected', reason: 'superseded', note: null })),
      actor.userId,
    );
    if (approved.length !== winners.length || rejected.length !== losers.length) {
      throw new AppError('STALE_PLAN');
    }

    await audit(
      tx,
      actor,
      [...approved, ...rejected].map((b) => ({
        action: b.status === 'approved' ? 'booking.approve' : 'booking.superseded',
        targetType: 'booking',
        targetId: b.id,
        roomId: b.room_id,
        departmentId: b.department_id,
        data: {
          applicant: b.user_id,
          day: b.day,
          start: b.start_min,
          end: b.end_min,
          self: b.user_id === actor.userId,
          drawId,
          ...ranks.get(b.id),
          result:
            b.status === 'approved' ? 'approved' : ranks.has(b.id) ? 'rejected' : 'superseded',
        },
      })),
    );
    await notify(tx, { mail: ctx.config.mail.enabled }, drawId, [
      ...outcomeEvents(approved, null, actor.userId),
      ...outcomeEvents(rejected),
    ]);
    await recheckRoomAccess(tx, actor.userId, roomIds, 'manage');
    return {
      drawId,
      groups: groups.map((group) => ({
        approved: group.filter((b) => !failures.has(b.id)).map((b) => b.id),
        rejected: group.filter((b) => failures.has(b.id)).map((b) => b.id),
      })),
      superseded,
    };
  });
}
