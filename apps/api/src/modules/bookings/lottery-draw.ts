import { randomInt } from 'node:crypto';
import type { Span } from '@rooms/shared';
import {
  approvalFailure,
  isOccupied,
  spanKey,
  type ApprovalContext,
  type PendingCandidate,
} from './arbiter.ts';

/** Fisher–Yates. Only the server supplies randomness, after the entire plan is checked. */
export function shuffle<T>(group: readonly T[], pick: (limit: number) => number = randomInt): T[] {
  const order = [...group];
  for (let i = order.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}

/**
 * Find connected components of eligible intervals. A disqualified request can be
 * displaced by a winner but must not connect otherwise independent draws.
 */
export function lotteryGroups<T extends PendingCandidate>(
  pending: readonly T[],
  selected: ReadonlySet<string>,
  context: ApprovalContext,
) {
  const days = new Map<string, T[]>();
  const excluded: T[] = [];
  for (const b of pending) {
    if (b.starts_at <= context.now) continue;
    if (approvalFailure(b, context)) {
      excluded.push(b);
      continue;
    }
    const key = spanKey(b.room_id, b.day);
    const items = days.get(key) ?? [];
    items.push(b);
    days.set(key, items);
  }

  const groups: T[][] = [];
  const covered = new Map<string, Span[]>();
  for (const [key, items] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    items.sort((a, b) => a.start_min - b.start_min || a.id.localeCompare(b.id));
    let i = 0;
    while (i < items.length) {
      const first = items[i]!;
      let end = first.end_min;
      let j = i + 1;
      // Adjacent sessions do not conflict. A long interval may span several shorter ones.
      while (j < items.length && items[j]!.start_min < end) {
        end = Math.max(end, items[j]!.end_min);
        j++;
      }
      const group = items.slice(i, j);
      if (group.length > 1 && group.some((item) => selected.has(item.id))) {
        groups.push(group);
        const spans = covered.get(key) ?? [];
        spans.push({ start: first.start_min, end });
        covered.set(key, spans);
      }
      i = j;
    }
  }
  return { groups, affected: excluded.filter((b) => isOccupied(b, covered)) };
}
