import { utilizationOf, type TrendPoint } from '@rooms/shared/contracts';
import { useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { cn } from '../../../ui/button.tsx';
import { Table, Td, Th } from '../../../ui/table.tsx';
import { useHours } from './figures.tsx';
import { countAxisMax, FUTURE_BAR, shareAxisMax, tickIndexes } from './scale.ts';

/** One stacked column: its parts from the baseline up, as shares of the axis. */
interface Column {
  parts: { share: number; className: string }[];
}

const MIXED_WEEK_BAR = `${FUTURE_BAR.className} bg-[repeating-linear-gradient(135deg,transparent_0_3px,var(--color-brand)_3px_6px)]`;

/**
 * Utilization and requests over the period, one column per day or week, in two charts on the
 * same time axis (their scales differ). Pointing at, tapping or arrowing to a column shows its
 * figures above the charts; the table under them lists every figure.
 */
export function TrendChart({
  points,
  interval,
  today,
}: {
  points: readonly TrendPoint[];
  interval: 'day' | 'week';
  today: string;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const hours = useHours();
  const [active, setActive] = useState<number | null>(null);
  const bars = useRef<HTMLDivElement>(null);
  const period = `${points[0]?.from ?? ''}/${points.at(-1)?.to ?? ''}`;
  const [previousPeriod, setPreviousPeriod] = useState(period);
  if (previousPeriod !== period) {
    setPreviousPeriod(period);
    setActive(null);
  }

  const shares = points.map(utilizationOf);
  const peak = shares.reduce<number | null>(
    (best, s, i) => (s !== null && s > 0 && (best === null || s > (shares[best] ?? 0)) ? i : best),
    null,
  );
  const shareTop = shareAxisMax(Math.max(0, ...shares.map((s) => s ?? 0)));
  const countTop = countAxisMax(Math.max(0, ...points.map((p) => p.requests)));
  const mixedWeek = points.find((p) => p.from <= today && p.to > today);
  const anyFuture = points.some((p) => p.from > today);
  const approvedColor = (p: TrendPoint) => {
    if (p === mixedWeek) return MIXED_WEEK_BAR;
    return p.from > today ? FUTURE_BAR.className : 'bg-brand';
  };

  const when = (p: TrendPoint) => {
    if (interval === 'day') return format.shortDay(p.from);
    const range = t('stats.weekRange', {
      from: format.monthDay(p.from),
      to: format.monthDay(p.to),
    });
    return p === mixedWeek ? `${range} · ${t('stats.weekIncludesFuture')}` : range;
  };

  // An approved session can be kept when its opening hours are removed.
  const shown = active ?? peak ?? points.findIndex((p) => p.approved > 0);
  const point = points[shown];

  const indexAt = (e: PointerEvent<HTMLDivElement>) => {
    const rect = bars.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || points.length === 0) return null;
    const i = Math.floor(((e.clientX - rect.left) / rect.width) * points.length);
    return i < 0 || i >= points.length ? null : i;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const last = points.length - 1;
    const from = shown;
    const next =
      e.key === 'ArrowRight'
        ? Math.min(last, from + 1)
        : e.key === 'ArrowLeft'
          ? Math.max(0, from < 0 ? last : from - 1)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : e.key === 'Escape'
                ? null
                : undefined;
    if (next === undefined) return;
    e.preventDefault();
    setActive(next);
  };

  const utilizationColumns: Column[] = points.map((p, i) => {
    const s = shares[i];
    return {
      parts:
        s === null || s === undefined
          ? []
          : [
              {
                share: Math.min(1, s / shareTop),
                className: approvedColor(p),
              },
            ],
    };
  });
  const requestColumns: Column[] = points.map((p) => ({
    parts: [
      { share: p.approved / countTop, className: approvedColor(p) },
      { share: (p.requests - p.approved) / countTop, className: 'bg-faint' },
    ],
  }));
  const ticks = tickIndexes(points.length, 6);

  return (
    <div>
      <p aria-live="polite" className="min-h-10 text-sm text-muted">
        {point ? (
          <>
            <span className="font-medium text-ink">
              {active === null && peak !== null
                ? t('stats.trendPeak', { when: when(point) })
                : when(point)}
            </span>
            <br />
            {point.openMinutes > 0
              ? t('stats.trendUtilization', {
                  utilization: format.percentTenths(shares[shown] ?? 0),
                  used: hours(point.approvedMinutes),
                  open: hours(point.openMinutes),
                })
              : t('stats.trendClosed')}
            {' · '}
            {t('stats.trendRequests', {
              count: point.requests,
              approved: format.number(point.approved),
            })}
          </>
        ) : (
          t('stats.trendNone')
        )}
      </p>
      <div
        role="group"
        tabIndex={0}
        aria-label={t('stats.trendKeys')}
        onPointerMove={(e) => setActive(indexAt(e))}
        onPointerDown={(e) => setActive(indexAt(e))}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setActive(null);
        }}
        onKeyDown={onKeyDown}
        className="mt-3 touch-pan-y rounded-md select-none"
      >
        <Plot
          title={t('stats.trendUtilizationAxis')}
          top={shareTop}
          tick={(v) => format.percent(v)}
          columns={utilizationColumns}
          active={active}
          height="h-28"
          barsRef={bars}
        />
        <Plot
          className="mt-5"
          title={t('stats.trendRequestsAxis')}
          top={countTop}
          tick={(v) => format.number(v)}
          columns={requestColumns}
          active={active}
          height="h-20"
        />
        <div aria-hidden className="relative mt-1.5 ml-10 h-4 text-[11px] text-muted">
          {ticks.map((i) => {
            const p = points[i];
            if (!p) return null;
            const edge = i === 0 ? 'start' : i === points.length - 1 ? 'end' : null;
            return (
              <span
                key={i}
                className="absolute top-0 whitespace-nowrap tabular-nums"
                style={
                  edge === 'start'
                    ? { left: 0 }
                    : edge === 'end'
                      ? { right: 0 }
                      : {
                          left: `${((i + 0.5) / points.length) * 100}%`,
                          transform: 'translateX(-50%)',
                        }
                }
              >
                {format.dayNumber(p.from)}
              </span>
            );
          })}
        </div>
      </div>
      <ul
        aria-hidden
        className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted"
      >
        <Key className="bg-brand">{t('stats.legendApproved')}</Key>
        <Key className="bg-faint">{t('stats.legendOther')}</Key>
        {mixedWeek ? <Key className={MIXED_WEEK_BAR}>{t('stats.weekIncludesFuture')}</Key> : null}
        {anyFuture ? <Key className={FUTURE_BAR.className}>{t('stats.legendFuture')}</Key> : null}
      </ul>
      <details className="mt-4 text-sm">
        <summary className="w-fit cursor-pointer text-muted hover:text-ink">
          {t('stats.trendTable')}
        </summary>
        <Table className="mt-2">
          <thead>
            <tr>
              <Th>{interval === 'day' ? t('stats.colDay') : t('stats.colWeek')}</Th>
              <Th className="text-right">{t('stats.colOpenHours')}</Th>
              <Th className="text-right">{t('stats.colApprovedHours')}</Th>
              <Th className="text-right">{t('stats.colUtilization')}</Th>
              <Th className="text-right">{t('stats.colRequests')}</Th>
              <Th className="text-right">{t('stats.colApproved')}</Th>
            </tr>
          </thead>
          <tbody>
            {points.map((p, i) => (
              <tr key={p.from}>
                <Td className="whitespace-nowrap">{when(p)}</Td>
                <Td className="text-right tabular-nums">{hours(p.openMinutes)}</Td>
                <Td className="text-right tabular-nums">{hours(p.approvedMinutes)}</Td>
                <Td className="text-right tabular-nums">
                  {shares[i] === null || shares[i] === undefined
                    ? '—'
                    : format.percentTenths(shares[i])}
                </Td>
                <Td className="text-right tabular-nums">{format.number(p.requests)}</Td>
                <Td className="text-right tabular-nums">{format.number(p.approved)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </details>
    </div>
  );
}

function Key({ className, children }: { className: string; children: string }) {
  return (
    <li className="flex items-center gap-1.5">
      <span className={cn('size-2.5 rounded-xs', className)} />
      {children}
    </li>
  );
}

/** Columns from a baseline, a hairline at the top and the middle of the axis. */
function Plot({
  title,
  top,
  tick,
  columns,
  active,
  height,
  barsRef,
  className,
}: {
  title: string;
  top: number;
  tick: (value: number) => string;
  columns: readonly Column[];
  active: number | null;
  height: string;
  barsRef?: RefObject<HTMLDivElement | null>;
  className?: string;
}) {
  const gap = columns.length > 40 ? 'gap-px' : columns.length > 14 ? 'gap-0.5' : 'gap-1.5';
  return (
    <div aria-hidden className={className}>
      <p className="mb-2 text-xs font-medium text-muted">{title}</p>
      <div className="flex">
        <div className="relative w-10 shrink-0 text-[11px] text-muted tabular-nums">
          <span className="absolute top-0 right-2 -translate-y-1/2">{tick(top)}</span>
          <span className="absolute top-1/2 right-2 -translate-y-1/2">{tick(top / 2)}</span>
          <span className="absolute right-2 bottom-0 translate-y-1/2">{tick(0)}</span>
        </div>
        <div ref={barsRef} className={cn('relative flex min-w-0 flex-1', height, gap)}>
          <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-line" />
          <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-line" />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-line-strong" />
          {columns.map((c, i) => {
            const parts = c.parts.filter((p) => p.share > 0);
            return (
              <div
                key={i}
                className={cn(
                  'relative flex h-full min-w-0 flex-1 flex-col-reverse items-center gap-0.5',
                  i === active && 'bg-pale',
                )}
              >
                {parts.map((p, j) => {
                  // A part above another gives up the gap between them; any part stays visible.
                  const percent = `${Math.min(1, p.share) * 100}%`;
                  return (
                    <div
                      key={j}
                      className={cn(
                        'w-full max-w-6 shrink-0',
                        j === parts.length - 1 && 'rounded-t-xs',
                        p.className,
                      )}
                      style={{
                        height:
                          j === 0 ? `max(2px, ${percent})` : `max(1px, calc(${percent} - 2px))`,
                      }}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
