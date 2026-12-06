import { utilizationOf, type HourCell } from '@rooms/shared/contracts';
import { useMemo } from 'react';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { cn } from '../../../ui/button.tsx';
import { useHours } from './figures.tsx';
import { HEAT_STEPS, heatStep } from './scale.ts';

const ratioOf = (c: HourCell) => utilizationOf(c) ?? 0;

/**
 * Utilization by weekday (columns, as in the booking calendar) and hour of the day (rows).
 * Each cell prints its utilization; its shade is relative to the busiest cell, so the pattern
 * shows however low the figures are. Hours without opening hours stay blank.
 */
export function HourHeat({ cells }: { cells: readonly HourCell[] }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const hours = useHours();
  const percent = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumSignificantDigits: 2 }),
    [locale],
  );
  if (cells.length === 0) return <p className="text-sm text-muted">{t('stats.hoursEmpty')}</p>;

  const grid = new Map(cells.map((c) => [c.weekday * 24 + c.hour, c]));
  const first = Math.min(...cells.map((c) => c.hour));
  const last = Math.max(...cells.map((c) => c.hour));
  // The working week at least; the weekend when anything opens then.
  const days = Math.max(5, ...cells.map((c) => c.weekday));
  const weekdays = Array.from({ length: days }, (_, i) => i + 1);
  const rows = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const max = Math.max(...cells.map(ratioOf));

  return (
    <>
      <div className="relative max-w-full overflow-x-auto">
        <table className="w-full min-w-max border-separate border-spacing-0.5 text-xs">
          <caption className="sr-only">{t('stats.hoursCaption')}</caption>
          <thead>
            <tr>
              <th className="w-12">
                <span className="sr-only">{t('stats.hourColumn')}</span>
              </th>
              {weekdays.map((d) => (
                <th key={d} scope="col" className="pb-1 font-medium text-muted">
                  {format.weekdayAt(d - 1)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((h) => (
              <tr key={h}>
                <th
                  scope="row"
                  className="pr-1.5 text-right font-normal whitespace-nowrap text-muted tabular-nums"
                >
                  {format.clock(h * 60)}
                </th>
                {weekdays.map((d) => {
                  const c = grid.get(d * 24 + h);
                  if (!c) {
                    return (
                      <td key={d} className="h-7 rounded-xs bg-paper">
                        <span className="sr-only">{t('stats.hourClosed')}</span>
                      </td>
                    );
                  }
                  const ratio = ratioOf(c);
                  const step = HEAT_STEPS[heatStep(ratio, max)];
                  return (
                    <td
                      key={d}
                      title={t('stats.hourCell', {
                        weekday: format.weekdayAt(d - 1),
                        from: format.clock(h * 60),
                        to: format.clock(h * 60 + 60),
                        used: hours(c.approvedMinutes),
                        open: hours(c.openMinutes),
                      })}
                      className={cn(
                        'h-7 rounded-xs text-center whitespace-nowrap tabular-nums',
                        step ? step.className : 'text-muted ring-1 ring-line ring-inset',
                      )}
                    >
                      {percent.format(ratio)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div
        aria-hidden
        className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted"
      >
        {max > 0 ? (
          <span className="flex items-center gap-1.5">
            {t('stats.heatLow')}
            <span className="flex gap-0.5">
              {HEAT_STEPS.map((s) => (
                <span key={s.share} className={cn('size-3.5 rounded-xs', s.className)} />
              ))}
            </span>
            {t('stats.heatHigh', { max: percent.format(max) })}
          </span>
        ) : null}
        <span className="flex items-center gap-1.5">
          <span className="size-3.5 rounded-xs bg-paper ring-1 ring-line ring-inset" />
          {t('stats.hourClosed')}
        </span>
      </div>
    </>
  );
}
