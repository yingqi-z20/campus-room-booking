import type { ReactNode } from 'react';
import { cn } from '../../../ui/button.tsx';
import { shareOf } from './scale.ts';

/** A row of a bar list: a name, the figure printed for it and the value its bar shows. */
export interface BarRow {
  key: string;
  label: ReactNode;
  figure: ReactNode;
  value: number;
}

/**
 * Named rows, each with its figure and a thin bar of its value against `max` (the whole, or
 * the largest row). The figures are printed: the bars only show them.
 */
export function BarList({
  rows,
  max,
  label,
}: {
  rows: readonly BarRow[];
  max: number;
  label: string;
}) {
  return (
    <ul aria-label={label} className="flex flex-col gap-3">
      {rows.map((r) => (
        <li key={r.key} className="min-w-0">
          <div className="flex items-center justify-between gap-3 text-sm">
            <span className="min-w-0 wrap-anywhere text-ink">{r.label}</span>
            <span className="shrink-0 text-xs text-muted tabular-nums">{r.figure}</span>
          </div>
          <div aria-hidden className="mt-1.5 h-2 overflow-hidden rounded-full bg-brand-soft">
            <div
              className={cn('h-full rounded-full bg-brand', r.value > 0 && 'min-w-0.5')}
              style={{ width: `${Math.min(100, shareOf(r.value, max) * 100)}%` }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
