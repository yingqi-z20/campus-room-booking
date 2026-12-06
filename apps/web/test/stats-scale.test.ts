import { describe, expect, it } from 'vitest';
import {
  countAxisMax,
  foldRest,
  FUTURE_BAR,
  HEAT_STEPS,
  heatStep,
  niceMax,
  shareAxisMax,
  shareOf,
  tickIndexes,
} from '../src/features/admin/stats/scale.ts';
import { choiceOf, SORT_CHOICES, sortOf, sortParams } from '../src/features/admin/stats/sort.ts';

const paramsOf = (patch: Record<string, string | null>) =>
  new URLSearchParams(Object.entries(patch).flatMap(([k, v]) => (v === null ? [] : [[k, v]])));

describe('statistics chart scales', () => {
  it('rounds the top of an axis up to 1, 2, 4, 6 or 8 times a power of ten', () => {
    const values = [0, -3, NaN, 0.3, 0.6, 1, 1.5, 3, 5, 7, 9, 10, 11, 0.07, 0.81, 1000, 2501];
    expect(values.map(niceMax)).toEqual([
      1, 1, 1, 0.4, 0.6, 1, 2, 4, 6, 8, 10, 10, 20, 0.08, 1, 1000, 4000,
    ]);
  });

  it('keeps a utilization axis between 1% and 100%, and a count axis halving to whole numbers', () => {
    expect([0, 0.0667, 0.35, 0.95, 1.2].map(shareAxisMax)).toEqual([0.01, 0.08, 0.4, 1, 1]);
    expect([0, 1, 3, 5, 9, 13, 41].map(countAxisMax)).toEqual([2, 2, 4, 6, 10, 20, 60]);
  });

  it('labels the first and last bucket and spreads the others between them', () => {
    expect(tickIndexes(0, 6)).toEqual([]);
    expect(tickIndexes(3, 6)).toEqual([0, 1, 2]);
    expect(tickIndexes(7, 6)).toEqual([0, 1, 2, 4, 5, 6]);
    expect(tickIndexes(30, 6)).toEqual([0, 6, 12, 17, 23, 29]);
    expect(tickIndexes(10, 1)).toEqual([0]);
  });

  it('shades an hour relative to the busiest one, and leaves an unused hour plain', () => {
    expect([0, 0.05, 0.3, 0.5, 0.7, 0.95, 1, 2].map((v) => heatStep(v, 1))).toEqual([
      -1, 0, 1, 2, 3, 4, 4, 4,
    ]);
    // Low figures still spread over the whole scale.
    expect(heatStep(0.045, 0.05)).toBe(4);
    expect(heatStep(0.001, 0.05)).toBe(0);
    expect(heatStep(0.1, 0)).toBe(-1);
  });

  it('names the shades it is checked by (test/theme.node.test.ts)', () => {
    expect(HEAT_STEPS.map((s) => s.share)).toEqual([10, 25, 45, 75, 100]);
    for (const { share, text, className } of HEAT_STEPS) {
      expect(className).toBe(`${share === 100 ? 'bg-brand' : `bg-brand/${share}`} text-${text}`);
    }
    expect(FUTURE_BAR.className).toBe(`bg-brand/${FUTURE_BAR.share}`);
  });

  it('folds the rows after the first few into one, unless only one is left', () => {
    const sum = (rest: number[]) => rest.reduce((a, b) => a + b, 0);
    expect(foldRest([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 8, sum)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 19]);
    expect(foldRest([1, 2, 3, 4, 5, 6, 7, 8, 9], 8, sum)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(foldRest([1, 2], 8, sum)).toEqual([1, 2]);
    expect([shareOf(1, 4), shareOf(1, 0)]).toEqual([0.25, 0]);
  });
});

describe('statistics room order', () => {
  it('reads the order from the address, falling back to the catalog order', () => {
    expect(sortOf(paramsOf({}))).toEqual({ sort: 'room', order: 'asc' });
    expect(sortOf(paramsOf({ sort: 'utilization' }))).toEqual({
      sort: 'utilization',
      order: 'desc',
    });
    expect(sortOf(paramsOf({ sort: 'utilization', order: 'asc' }))).toEqual({
      sort: 'utilization',
      order: 'asc',
    });
    expect(sortOf(paramsOf({ sort: 'rating', order: 'sideways' }))).toEqual({
      sort: 'rating',
      order: 'desc',
    });
    expect(sortOf(paramsOf({ sort: 'popularity', order: 'asc' }))).toEqual({
      sort: 'room',
      order: 'asc',
    });
  });

  it('writes each menu entry with its defaults left out, and reads it back', () => {
    expect(sortParams(SORT_CHOICES[0])).toEqual({ sort: null, order: null });
    expect(SORT_CHOICES.map((c) => sortParams(c))).toContainEqual({
      sort: 'utilization',
      order: 'asc',
    });
    expect(new Set(SORT_CHOICES.map((c) => c.key)).size).toBe(SORT_CHOICES.length);
    for (const choice of SORT_CHOICES) {
      expect(choiceOf(sortOf(paramsOf(sortParams(choice))))).toBe(choice);
    }
  });

  it('uses the same menu choice for the data and the control on unsupported sort URLs', () => {
    for (const sort of ['room', 'requests', 'approved', 'decision', 'noShow'] as const) {
      const order = sort === 'room' ? 'desc' : 'asc';
      const parsed = sortOf(paramsOf({ sort, order }));
      expect(parsed).toEqual({ sort, order: sort === 'room' ? 'asc' : 'desc' });
      expect(choiceOf(parsed)).toMatchObject(parsed);
    }
  });
});
