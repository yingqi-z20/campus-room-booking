/** Arithmetic of the statistics charts: plain functions, tested in Node without a DOM. */

/** The smallest of 1, 2, 4, 6 and 8 times a power of ten that is at least `value`. */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const exp = Math.floor(Math.log10(value));
  // log10 may land a hair below a whole number: the next power of ten is a candidate too.
  for (const k of [exp, exp + 1]) {
    for (const m of [1, 2, 4, 6, 8]) {
      const n = k >= 0 ? m * 10 ** k : m / 10 ** -k;
      if (n >= value * (1 - 1e-9)) return n;
    }
  }
  return 10 ** (exp + 2);
}

/** Top of a utilization axis: a nice share of at least 1%, at most 100%. */
export const shareAxisMax = (peak: number) => Math.min(1, niceMax(Math.max(peak, 0.01)));

/** Top of a count axis: a nice number of at least 2, so that its middle is a whole number. */
export const countAxisMax = (peak: number) => niceMax(Math.max(peak, 2));

/**
 * The positions of at most `max` labels along `count` buckets: the first, the last and others
 * spread evenly between them.
 */
export function tickIndexes(count: number, max: number): number[] {
  if (count <= 0) return [];
  if (count <= max) return Array.from({ length: count }, (_, i) => i);
  if (max <= 1) return [0];
  const step = (count - 1) / (max - 1);
  return [...new Set(Array.from({ length: max }, (_, i) => Math.round(i * step)))];
}

/**
 * The colours of the hour table, lightest first: the brand colour laid over the card at
 * `share` per cent, and the text colour that stays readable on it (test/theme.node.test.ts).
 */
export const HEAT_STEPS = [
  { share: 10, text: 'ink', className: 'bg-brand/10 text-ink' },
  { share: 25, text: 'ink', className: 'bg-brand/25 text-ink' },
  { share: 45, text: 'ink', className: 'bg-brand/45 text-ink' },
  { share: 75, text: 'on-brand', className: 'bg-brand/75 text-on-brand' },
  { share: 100, text: 'on-brand', className: 'bg-brand text-on-brand' },
] as const;

/**
 * Columns of the trend chart after today: approved, not yet used. Lighter than the past ones,
 * yet a graphical object that stands out from the card (test/theme.node.test.ts).
 */
export const FUTURE_BAR = { share: 55, className: 'bg-brand/55' } as const;

/**
 * The step of `value` on a scale up to `max` (the busiest cell): five equal bands, the top
 * one ending at `max`. −1 for nothing at all, so that an unused hour stays plain.
 */
export function heatStep(value: number, max: number): number {
  if (!(value > 0) || !(max > 0)) return -1;
  const steps = HEAT_STEPS.length;
  return Math.min(steps - 1, Math.max(0, Math.ceil((value / max) * steps) - 1));
}

/** The first `keep` rows, and the rest merged into one when there are more than one. */
export function foldRest<T>(rows: readonly T[], keep: number, merge: (rest: T[]) => T): T[] {
  if (rows.length <= keep + 1) return [...rows];
  return [...rows.slice(0, keep), merge(rows.slice(keep))];
}

/** A share of `whole`, 0 when there is no whole. */
export const shareOf = (part: number, whole: number) => (whole > 0 ? part / whole : 0);
