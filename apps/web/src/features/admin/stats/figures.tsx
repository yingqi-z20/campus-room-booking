import {
  utilizationOf,
  type RoomStats,
  type SortOrder,
  type StatsSort,
  type UsageFigures,
} from '@rooms/shared/contracts';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { Badge } from '../../../ui/badge.tsx';
import { cn } from '../../../ui/button.tsx';
import { Table, Td, Th } from '../../../ui/table.tsx';

/** Hours in the unit that reads best: minutes below an hour, days from two days on. */
export function useDuration() {
  const { t } = useI18n();
  const format = useFormat();
  return (hours: number) => {
    const [n, unit] =
      hours < 1
        ? ([Math.max(1, Math.round(hours * 60)), 'minutes'] as const)
        : hours < 48
          ? ([Math.round(hours * 10) / 10, 'hours'] as const)
          : ([Math.round(hours / 2.4) / 10, 'days'] as const);
    const value = format.number(n);
    const label = t(`stats.${unit}`, { count: n });
    return { value, unit: label, text: `${value} ${label}` };
  };
}

/** Minutes as hours with one decimal at most: "1.5". */
export function useHours() {
  const format = useFormat();
  return (minutes: number) => format.number(Math.round(minutes / 6) / 10);
}

/** Sessions whose attendance was settled: the base of the no-show rate. */
export const dueOf = (f: UsageFigures) =>
  f.attendance.checkedIn + f.attendance.noShow + f.attendance.excused;

export function Totals({ figures }: { figures: UsageFigures }) {
  const { t } = useI18n();
  const format = useFormat();
  const duration = useDuration();
  const hours = useHours();
  const { bookings: b, attendance: a, rating } = figures;
  const due = dueOf(figures);
  const utilization = utilizationOf(figures);
  const decision = figures.decisionHours === null ? null : duration(figures.decisionHours);
  return (
    <dl
      aria-label={t('stats.figures')}
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5"
    >
      <Tile
        className="col-span-2 sm:col-span-1"
        label={t('stats.requests')}
        value={format.number(b.total)}
        detail={t('stats.requestsDetail', {
          approved: format.number(b.approved),
          pending: format.number(b.pending),
          rejected: format.number(b.rejected),
        })}
      />
      <Tile
        label={t('stats.utilization')}
        value={utilization === null ? '—' : format.percentTenths(utilization)}
        detail={
          utilization === null
            ? t('stats.utilizationNone')
            : t('stats.utilizationDetail', {
                used: hours(figures.approvedMinutes),
                open: hours(figures.openMinutes),
              })
        }
      />
      <Tile
        label={t('stats.noShowRate')}
        value={due > 0 ? format.percentTenths(a.noShow / due) : '—'}
        detail={
          due > 0
            ? t('stats.noShowDetail', { noShow: format.number(a.noShow), due: format.number(due) })
            : t('stats.noShowNone')
        }
      />
      <Tile
        label={t('stats.decision')}
        value={decision?.value ?? '—'}
        unit={decision?.unit}
        detail={
          b.pending > 0 && figures.waitingHours !== null
            ? t('stats.decisionWaiting', {
                count: b.pending,
                waiting: duration(figures.waitingHours).text,
              })
            : t('stats.decisionNoWaiting')
        }
      />
      <Tile
        label={t('stats.rating')}
        value={rating.average === null ? '—' : format.tenths(rating.average)}
        unit={rating.average === null ? undefined : t('stats.outOf')}
        detail={
          rating.count > 0 ? t('stats.ratingCount', { count: rating.count }) : t('stats.ratingNone')
        }
      />
    </dl>
  );
}

function Tile({
  label,
  value,
  unit,
  detail,
  className,
}: {
  label: string;
  value: string;
  unit?: string | undefined;
  detail: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col rounded-xl border border-line bg-surface px-4 py-3.5',
        className,
      )}
    >
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-1.5 flex flex-wrap items-baseline gap-x-1 text-2xl font-semibold tracking-tight text-ink">
        {value}
        {unit ? (
          <span className="text-sm font-normal tracking-normal text-muted">{unit}</span>
        ) : null}
      </dd>
      <dd className="mt-1 text-xs leading-relaxed text-muted">{detail}</dd>
    </div>
  );
}

/** A thin bar for a share of capacity, with the figure printed beside it. */
export function Meter({ ratio, wide = false }: { ratio: number; wide?: boolean }) {
  const format = useFormat();
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <div
        aria-hidden
        className={cn(
          'h-2 overflow-hidden rounded-full bg-brand-soft',
          wide ? 'min-w-0 flex-1' : 'w-24 shrink-0',
        )}
      >
        <div
          className={cn('h-full rounded-full bg-brand', ratio > 0 && 'min-w-0.5')}
          style={{ width: `${Math.min(100, ratio * 100)}%` }}
        />
      </div>
      <span className="w-14 shrink-0 text-right tabular-nums">{format.percentTenths(ratio)}</span>
    </div>
  );
}

/** The figures of one row, as printed in both layouts. */
function useRowFigures(f: UsageFigures) {
  const format = useFormat();
  const duration = useDuration();
  const due = dueOf(f);
  return {
    requests: format.number(f.bookings.total),
    approved: format.number(f.bookings.approved),
    utilization: utilizationOf(f),
    noShow: due > 0 ? { count: format.number(f.attendance.noShow), of: format.number(due) } : null,
    decision: f.decisionHours === null ? null : duration(f.decisionHours).text,
    rating:
      f.rating.average === null
        ? null
        : { average: format.tenths(f.rating.average), count: format.number(f.rating.count) },
  };
}

export function RoomName({ room }: { room: RoomStats['room'] }) {
  const { t } = useI18n();
  const format = useFormat();
  return (
    <>
      <Link
        to={`/admin/rooms/${room.id}`}
        className="font-medium text-ink hover:text-brand hover:underline"
      >
        <span className="mr-1.5 font-mono text-xs font-normal text-muted">{room.code}</span>
        {format.name(room)}
      </Link>
      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
        {format.name(room.department)}
        {!room.enabled ? <Badge tone="muted">{t('admin.common.disabled')}</Badge> : null}
      </div>
    </>
  );
}

const NONE = <span className="text-faint">—</span>;

/** A row of a figure table: what it is about (a room, a department…) and its figures. */
export interface FigureRow {
  key: string;
  head: ReactNode;
  figures: UsageFigures;
}

/** The column each order of the room list sorts by, for `aria-sort`. */
const SORTED_COLUMN: Record<StatsSort, number> = {
  room: 0,
  requests: 1,
  approved: 2,
  utilization: 3,
  noShow: 4,
  decision: 5,
  rating: 6,
};

/**
 * Requests, utilization, no-shows, decision time and rating by row: a table on wide screens;
 * on narrow ones a list, so that utilization stays in view.
 */
export function FigureTable({
  rows,
  label,
  headLabel,
  sorted,
}: {
  rows: readonly FigureRow[];
  /** Names the list (narrow screens). */
  label: string;
  /** Heading of the first column. */
  headLabel: string;
  sorted?: { sort: StatsSort; order: SortOrder } | undefined;
}) {
  const { t } = useI18n();
  const ariaSort = (column: number) =>
    sorted && SORTED_COLUMN[sorted.sort] === column
      ? sorted.order === 'asc'
        ? ('ascending' as const)
        : ('descending' as const)
      : undefined;
  const headings = [
    t('stats.colRequests'),
    t('stats.colApproved'),
    t('stats.colUtilization'),
    t('stats.colNoShow'),
    t('stats.colDecision'),
    t('stats.colRating'),
  ];
  return (
    <>
      <ul aria-label={label} className="divide-y divide-line lg:hidden">
        {rows.map((r) => (
          <FigureItem key={r.key} row={r} />
        ))}
      </ul>
      <Table className="hidden lg:block">
        <thead>
          <tr>
            <Th aria-sort={ariaSort(0)}>{headLabel}</Th>
            {headings.map((heading, i) => (
              <Th
                key={heading}
                aria-sort={ariaSort(i + 1)}
                className={i === 2 ? undefined : 'text-right'}
              >
                {heading}
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <FigureTableRow key={r.key} row={r} />
          ))}
        </tbody>
      </Table>
    </>
  );
}

function FigureTableRow({ row }: { row: FigureRow }) {
  const f = useRowFigures(row.figures);
  return (
    <tr>
      <Td className="min-w-48">{row.head}</Td>
      <Td className="text-right tabular-nums">{f.requests}</Td>
      <Td className="text-right tabular-nums">{f.approved}</Td>
      <Td>{f.utilization === null ? NONE : <Meter ratio={f.utilization} />}</Td>
      <Td className="text-right whitespace-nowrap tabular-nums">
        {f.noShow ? (
          <>
            {f.noShow.count}
            <span className="text-muted"> / {f.noShow.of}</span>
          </>
        ) : (
          NONE
        )}
      </Td>
      <Td className="text-right whitespace-nowrap tabular-nums">{f.decision ?? NONE}</Td>
      <Td className="text-right whitespace-nowrap tabular-nums">
        {f.rating ? (
          <>
            {f.rating.average}
            <span className="text-muted"> ({f.rating.count})</span>
          </>
        ) : (
          NONE
        )}
      </Td>
    </tr>
  );
}

function FigureItem({ row }: { row: FigureRow }) {
  const { t } = useI18n();
  const f = useRowFigures(row.figures);
  const facts: [string, ReactNode][] = [
    [t('stats.colRequests'), f.requests],
    [t('stats.colApproved'), f.approved],
    [t('stats.colNoShow'), f.noShow ? `${f.noShow.count} / ${f.noShow.of}` : '—'],
    [t('stats.colDecision'), f.decision ?? '—'],
    [t('stats.colRating'), f.rating ? `${f.rating.average} (${f.rating.count})` : '—'],
  ];
  return (
    <li className="px-4 py-3 sm:px-5">
      {row.head}
      <div className="mt-2 flex items-center gap-3 text-sm">
        <span className="shrink-0 text-xs text-muted">{t('stats.colUtilization')}</span>
        <div className="min-w-0 flex-1">
          {f.utilization === null ? NONE : <Meter ratio={f.utilization} wide />}
        </div>
      </div>
      <dl className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
        {facts.map(([label, value]) => (
          <div key={label} className="flex gap-1">
            <dt>{label}</dt>
            <dd className="text-ink tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}
