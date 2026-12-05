import { aligned, overlaps, type Slot, type Span } from '@rooms/shared';

export interface PendingCandidate {
  id: string;
  user_id: string;
  room_id: string;
  day: string;
  start_min: number;
  end_min: number;
  attendees: number;
  starts_at: Date;
  created_at: Date;
}

export interface ArbiterRoom {
  enabled: boolean;
  capacity: number;
}

/** Why a pending request cannot be approved right now (physical constraints only). */
export type ApproveFailure =
  | 'ROOM_UNAVAILABLE'
  | 'BOOKING_STARTED'
  | 'CAPACITY_EXCEEDED'
  | 'DAY_CLOSED'
  | 'NOT_ALIGNED'
  | 'CONFLICT_APPROVED';

export const spanKey = (roomId: string, day: string) => `${roomId}|${day}`;

const firstCome = (a: PendingCandidate, b: PendingCandidate) =>
  a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Decides which pending requests can be approved, first come first served: requests
 * are taken in (created_at, id) order regardless of the order they were selected in,
 * and each approval blocks the later requests it overlaps. Booking rules are not
 * re-checked (they applied when the request was made); physical constraints are.
 */
export function arbitrate(input: {
  targets: readonly PendingCandidate[];
  /** Approved spans per room and day (`spanKey`); extended with the new approvals. */
  approved: Map<string, Span[]>;
  rooms: ReadonlyMap<string, ArbiterRoom>;
  slots: (roomId: string, day: string) => readonly Slot[];
  now: Date;
}): { approve: PendingCandidate[]; failures: Map<string, ApproveFailure> } {
  const approve: PendingCandidate[] = [];
  const failures = new Map<string, ApproveFailure>();
  for (const b of [...input.targets].sort(firstCome)) {
    const room = input.rooms.get(b.room_id);
    const span = { start: b.start_min, end: b.end_min };
    const key = spanKey(b.room_id, b.day);
    const taken = input.approved.get(key) ?? [];
    const slots = input.slots(b.room_id, b.day);
    let failure: ApproveFailure | null = null;
    if (!room?.enabled) failure = 'ROOM_UNAVAILABLE';
    else if (b.starts_at.getTime() <= input.now.getTime()) failure = 'BOOKING_STARTED';
    else if (b.attendees > room.capacity) failure = 'CAPACITY_EXCEEDED';
    else if (slots.length === 0) failure = 'DAY_CLOSED';
    else if (!aligned(slots, b.start_min, b.end_min)) failure = 'NOT_ALIGNED';
    else if (taken.some((t) => overlaps(t, span))) failure = 'CONFLICT_APPROVED';
    if (failure) {
      failures.set(b.id, failure);
    } else {
      approve.push(b);
      taken.push(span);
      input.approved.set(key, taken);
    }
  }
  return { approve, failures };
}
