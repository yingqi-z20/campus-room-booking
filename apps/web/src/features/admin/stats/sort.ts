import { defaultOrder, type SortOrder, type StatsSort } from '@rooms/shared/contracts';

/** The orders offered for the room list, as the sort menu lists them. */
export const SORT_CHOICES = [
  { key: 'room', sort: 'room', order: 'asc' },
  { key: 'utilizationDesc', sort: 'utilization', order: 'desc' },
  { key: 'utilizationAsc', sort: 'utilization', order: 'asc' },
  { key: 'requests', sort: 'requests', order: 'desc' },
  { key: 'approved', sort: 'approved', order: 'desc' },
  { key: 'noShow', sort: 'noShow', order: 'desc' },
  { key: 'decision', sort: 'decision', order: 'desc' },
  { key: 'ratingDesc', sort: 'rating', order: 'desc' },
  { key: 'ratingAsc', sort: 'rating', order: 'asc' },
] as const satisfies readonly { key: string; sort: StatsSort; order: SortOrder }[];

export type SortChoice = (typeof SORT_CHOICES)[number];

/** The first menu entry for each figure is its default direction. */
export function choiceOf(s: { sort: string | null; order: string | null }): SortChoice {
  const choices = SORT_CHOICES.filter((c) => c.sort === s.sort);
  return choices.find((c) => c.order === s.order) ?? choices[0] ?? SORT_CHOICES[0];
}

/**
 * Read a supported menu order from the address, so the list is sorted as the control shows.
 */
export function sortOf(params: URLSearchParams): { sort: StatsSort; order: SortOrder } {
  const { sort, order } = choiceOf({ sort: params.get('sort'), order: params.get('order') });
  return { sort, order };
}

/** The address parameters of a menu entry: defaults are left out. */
export const sortParams = (c: SortChoice) => ({
  sort: c.sort === 'room' ? null : c.sort,
  order: c.order === defaultOrder(c.sort) ? null : c.order,
});
