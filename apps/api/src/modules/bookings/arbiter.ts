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

export interface ApprovalContext {
  /** Approved spans per room and day (`spanKey`); extended with the new approvals. */
  approved: Map<string, Span[]>;
  rooms: ReadonlyMap<string, ArbiterRoom>;
  slots: (roomId: string, day: string) => readonly Slot[];
  now: Date;
}

/** Recheck physical constraints only. Booking rules applied at submission time. */
export function approvalFailure(
  b: PendingCandidate,
  input: ApprovalContext,
): ApproveFailure | null {
  const room = input.rooms.get(b.room_id);
  if (!room?.enabled) return 'ROOM_UNAVAILABLE';
  if (b.starts_at.getTime() <= input.now.getTime()) return 'BOOKING_STARTED';
  if (b.attendees > room.capacity) return 'CAPACITY_EXCEEDED';
  const slots = input.slots(b.room_id, b.day);
  if (slots.length === 0) return 'DAY_CLOSED';
  if (!aligned(slots, b.start_min, b.end_min)) return 'NOT_ALIGNED';
  return isOccupied(b, input.approved) ? 'CONFLICT_APPROVED' : null;
}

export function isOccupied(b: PendingCandidate, spans: ReadonlyMap<string, Span[]>): boolean {
  const span = { start: b.start_min, end: b.end_min };
  return spans.get(spanKey(b.room_id, b.day))?.some((t) => overlaps(t, span)) ?? false;
}

/** Each approval blocks subsequent overlapping requests in the supplied order. */
export function arbitrateInOrder(
  input: ApprovalContext,
  targets: readonly PendingCandidate[],
): { approve: PendingCandidate[]; failures: Map<string, ApproveFailure> } {
  const approve: PendingCandidate[] = [];
  const failures = new Map<string, ApproveFailure>();
  for (const b of targets) {
    const failure = approvalFailure(b, input);
    if (failure) {
      failures.set(b.id, failure);
    } else {
      approve.push(b);
      const key = spanKey(b.room_id, b.day);
      const taken = input.approved.get(key) ?? [];
      taken.push({ start: b.start_min, end: b.end_min });
      input.approved.set(key, taken);
    }
  }
  return { approve, failures };
}

/** Ordinary approvals always follow submission order, regardless of selection order. */
export function arbitrate(input: ApprovalContext & { targets: readonly PendingCandidate[] }) {
  return arbitrateInOrder(input, [...input.targets].sort(firstCome));
}
