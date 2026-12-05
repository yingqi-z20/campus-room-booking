import {
  diffDays,
  overlaps,
  zonedClock,
  zonedInstant,
  type BookingReason,
  type Candidate,
  type PhysicalReason,
  type RuleReason,
  type Slot,
  aligned,
} from '@rooms/shared';
import type { RoomRules, RowClass } from '@rooms/shared/contracts';
import { sha256Hex } from '../../lib/ids.ts';
import { spanKey } from './arbiter.ts';

export interface EvalRoom {
  id: string;
  enabled: boolean;
  capacity: number;
  departmentId: string;
  rules: RoomRules;
  /** The applicant manages this room and may bypass its rules. */
  canManage: boolean;
}

export interface EvalUser {
  id: string;
  departmentId: string | null;
  restrictedUntil: Date | null;
}

export interface ActiveBooking {
  id: string;
  userId: string;
  status: 'pending' | 'approved';
  start: number;
  end: number;
}

export interface EvalContext {
  user: EvalUser;
  rooms: ReadonlyMap<string, EvalRoom>;
  slots: (roomId: string, day: string) => readonly Slot[];
  /** Pending and approved bookings per room-day (`spanKey`). */
  active: ReadonlyMap<string, readonly ActiveBooking[]>;
  /** The applicant's upcoming pending or approved bookings per room (for quotas). */
  activeCounts: ReadonlyMap<string, number>;
  now: Date;
  tz: string;
  attendees: number;
}

export interface ReasonOut<C extends BookingReason = BookingReason> {
  code: C;
  params?: Record<string, string | number>;
}

export interface EvaluatedRow extends Candidate {
  class: RowClass;
  reasons: ReasonOut[];
  bypassed: ReasonOut<RuleReason>[];
  competing: number;
  stamp: string;
}

/**
 * Preview stamp: binds a row's outcome class (not room versions), so concurrent
 * requests for the same time do not invalidate each other's previews.
 */
export function stampOf(userId: string, row: Candidate, cls: RowClass): string {
  return sha256Hex(`s1|${userId}|${row.roomId}|${row.day}|${row.start}|${row.end}|${cls}`).slice(
    0,
    24,
  );
}

/**
 * Evaluates normalized rows for one applicant. Physical constraints block everyone;
 * booking rules block applicants who do not manage the room. Quotas count earlier
 * bookable rows of the same batch.
 */
export function evaluateRows(rows: readonly Candidate[], c: EvalContext): EvaluatedRow[] {
  const nowMs = c.now.getTime();
  const today = zonedClock(nowMs, c.tz).day;
  const taken = new Map<string, number>();
  return rows.map((row) => {
    const physical: ReasonOut<PhysicalReason>[] = [];
    const rules: ReasonOut<RuleReason>[] = [];
    const room = c.rooms.get(row.roomId);
    const span = { start: row.start, end: row.end };
    const active = c.active.get(spanKey(row.roomId, row.day)) ?? [];
    let competing = 0;

    if (!room?.enabled) physical.push({ code: 'ROOM_UNAVAILABLE' });
    const startMs = zonedInstant(row.day, row.start, c.tz);
    const endMs = zonedInstant(row.day, row.end, c.tz);
    if (startMs === null || endMs === null) physical.push({ code: 'NONEXISTENT_LOCAL_TIME' });
    else if (startMs <= nowMs) physical.push({ code: 'START_PASSED' });
    if (room) {
      if (c.attendees > room.capacity) {
        physical.push({ code: 'CAPACITY_EXCEEDED', params: { capacity: room.capacity } });
      }
      const slots = c.slots(row.roomId, row.day);
      if (slots.length === 0) physical.push({ code: 'DAY_CLOSED' });
      else if (!aligned(slots, row.start, row.end)) physical.push({ code: 'NOT_ALIGNED' });
    }
    for (const b of active) {
      if (!overlaps(b, span)) continue;
      if (b.status === 'approved') {
        if (!physical.some((p) => p.code === 'CONFLICT_APPROVED')) {
          physical.push({ code: 'CONFLICT_APPROVED' });
        }
      } else if (b.userId === c.user.id) {
        if (!physical.some((p) => p.code === 'ALREADY_REQUESTED')) {
          physical.push({ code: 'ALREADY_REQUESTED' });
        }
      } else {
        competing++;
      }
    }

    if (room) {
      const r = room.rules;
      if (r.maxAdvanceDays !== null && diffDays(today, row.day) > r.maxAdvanceDays) {
        rules.push({ code: 'RULE_TOO_FAR_AHEAD', params: { days: r.maxAdvanceDays } });
      }
      if (
        r.minLeadMinutes !== null &&
        startMs !== null &&
        startMs > nowMs &&
        startMs - nowMs < r.minLeadMinutes * 60_000
      ) {
        rules.push({ code: 'RULE_TOO_LATE', params: { minutes: r.minLeadMinutes } });
      }
      if (r.maxDurationMinutes !== null && row.end - row.start > r.maxDurationMinutes) {
        rules.push({ code: 'RULE_MAX_DURATION', params: { minutes: r.maxDurationMinutes } });
      }
      if (r.maxActiveBookings !== null) {
        const used = (c.activeCounts.get(row.roomId) ?? 0) + (taken.get(row.roomId) ?? 0);
        if (used >= r.maxActiveBookings) {
          rules.push({ code: 'RULE_QUOTA', params: { limit: r.maxActiveBookings } });
        }
      }
      if (r.departmentOnly && c.user.departmentId !== room.departmentId) {
        rules.push({ code: 'RULE_DEPARTMENT_ONLY' });
      }
    }
    if (c.user.restrictedUntil && c.user.restrictedUntil.getTime() > nowMs) {
      rules.push({
        code: 'USER_RESTRICTED',
        params: { until: c.user.restrictedUntil.toISOString() },
      });
    }

    const bypass = room?.canManage ?? false;
    const blocked = physical.length > 0 || (rules.length > 0 && !bypass);
    const cls: RowClass = blocked
      ? 'blocked'
      : room?.rules.approvalMode === 'auto'
        ? 'auto'
        : 'pending';
    if (cls !== 'blocked') taken.set(row.roomId, (taken.get(row.roomId) ?? 0) + 1);
    return {
      roomId: row.roomId,
      day: row.day,
      start: row.start,
      end: row.end,
      class: cls,
      reasons: bypass ? physical : [...physical, ...rules],
      bypassed: bypass ? rules : [],
      competing,
      stamp: stampOf(c.user.id, row, cls),
    };
  });
}
