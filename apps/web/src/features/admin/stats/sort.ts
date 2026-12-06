import {
  defaultOrder,
  SORT_ORDERS,
  STATS_SORTS,
  type SortOrder,
  type StatsSort,
} from '@rooms/shared/contracts';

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

const isSort = (value: string | null): value is StatsSort =>
  (STATS_SORTS as readonly (string | null)[]).includes(value);
const isOrder = (value: string | null): value is SortOrder =>
  (SORT_ORDERS as readonly (string | null)[]).includes(value);

/**
 * The order in the address (`sort`, and `order` when not the default for it), falling back
 * to rooms in catalog order for anything else.
 */
export function sortOf(params: URLSearchParams): { sort: StatsSort; order: SortOrder } {
  const sort = params.get('sort');
  if (!isSort(sort)) return { sort: 'room', order: 'asc' };
  const order = params.get('order');
  return { sort, order: isOrder(order) ? order : defaultOrder(sort) };
}

/** The menu entry of an order; orders the menu lacks (room, descending) show as the first. */
export const choiceOf = (s: { sort: StatsSort; order: SortOrder }): SortChoice =>
  SORT_CHOICES.find((c) => c.sort === s.sort && c.order === s.order) ?? SORT_CHOICES[0];

/** The address parameters of a menu entry: defaults are left out. */
export const sortParams = (c: SortChoice) => ({
  sort: c.sort === 'room' ? null : c.sort,
  order: c.order === defaultOrder(c.sort) ? null : c.order,
});
