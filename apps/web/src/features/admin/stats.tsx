import { addDays, diffDays } from '@rooms/shared';
import {
  MAX_STATS_DAYS,
  type RoomStats,
  type TermEntry,
  type UsageFigures,
} from '@rooms/shared/contracts';
import { Download } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useCapabilities, useUser } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { apiUrl } from '../../lib/base.ts';
import { dayParam, pageParam, useDraft, useSearchPatch, useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { useCampusNow } from '../../lib/now.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, buttonClass, cn } from '../../ui/button.tsx';
import { Input, Select } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { Pager, Table, Td, Th } from '../../ui/table.tsx';
import { useCatalog } from '../rooms/api.ts';
import { useAdminStats, type Query } from './api.ts';
import { RoomCombobox } from './room-combobox.tsx';

const PAGE_SIZE = 50;
const PRESETS = [7, 30, 90] as const;
const DEFAULT_DAYS = 30;
const CONTROL = 'flex min-w-0 flex-col gap-1 text-xs text-muted';
const HALF = 'w-[calc(50%-0.375rem)]';

type Period =
  | { kind: 'days'; days: number; from: string; to: string }
  | { kind: 'term'; term: TermEntry; from: string; to: string }
  | { kind: 'custom'; from: string; to: string };

/**
 * The period in the URL: `from`/`to` (custom; a missing end is filled in), else a term, else
 * the last `days` up to today (30 by default). Null while a term's dates are still loading.
 */
function periodOf(
  params: URLSearchParams,
  terms: readonly TermEntry[] | undefined,
  today: string,
): Period | null {
  if (params.has('from') || params.has('to')) {
    const to = dayParam(params, 'to') ?? today;
    const from = dayParam(params, 'from') ?? addDays(to, -(DEFAULT_DAYS - 1));
    return { kind: 'custom', from, to };
  }
  const termId = params.get('termId');
  if (termId) {
    if (!terms) return null;
    const term = terms.find((x) => x.id === termId);
    if (term) return { kind: 'term', term, from: term.firstDay, to: term.lastDay };
  }
  const days = PRESETS.find((d) => String(d) === params.get('days')) ?? DEFAULT_DAYS;
  return { kind: 'days', days, from: addDays(today, -(days - 1)), to: today };
}

const periodValue = (p: Period) =>
  p.kind === 'days' ? `d${p.days}` : p.kind === 'term' ? `t${p.term.id}` : 'custom';

function rangeIssue(p: Period): 'order' | 'span' | null {
  if (p.from > p.to) return 'order';
  if (diffDays(p.from, p.to) >= MAX_STATS_DAYS) return 'span';
  return null;
}

const idParam = (params: URLSearchParams, key: string) => {
  const value = params.get(key);
  return value && isId(value) ? value : undefined;
};

export function StatsPage() {
  const { t } = useI18n();
  const format = useFormat();
  useTitle(t('stats.title'));
  const [params, patch] = useSearchPatch();
  const today = useCampusNow().day;
  const caps = useCapabilities();
  const user = useUser();
  const catalog = useCatalog();
  const terms = [...(catalog.data?.terms ?? [])].sort((a, b) =>
    b.firstDay.localeCompare(a.firstDay),
  );
  const period = periodOf(params, catalog.isError ? [] : catalog.data?.terms, today);
  const issue = period ? rangeIssue(period) : null;
  const campusId = idParam(params, 'campusId');
  const departmentId = idParam(params, 'departmentId');
  const roomId = idParam(params, 'roomId');
  const page = pageParam(params);
  const filtered = Boolean(campusId || departmentId || roomId);

  // Department administrators choose among their own departments only.
  const allDepartments = catalog.data?.departments ?? [];
  const departments = caps.schoolAdmin
    ? allDepartments
    : allDepartments.filter(
        (d) => d.id === departmentId || user?.roles.departments.some((x) => x.id === d.id),
      );
  const campuses = catalog.data?.campuses ?? [];
  const showDepartments = departments.length > 1 || departmentId !== undefined;
  const showCampuses = (caps.administrator && campuses.length > 1) || campusId !== undefined;
  const scopeWidth = showDepartments && showCampuses ? HALF : 'w-full';

  const filter = period
    ? { from: period.from, to: period.to, campusId, departmentId, roomId }
    : undefined;

  // The custom period's dates are edited here and reach the address after a pause.
  const fromField = useDraft(period?.from ?? '', (v) => patch({ from: v }));
  const toField = useDraft(period?.to ?? '', (v) => patch({ to: v }));

  const choosePeriod = (value: string) => {
    fromField.reset(period?.from ?? '');
    toField.reset(period?.to ?? '');
    const cleared = { days: null, termId: null, from: null, to: null };
    if (value === 'custom') patch({ ...cleared, from: period?.from, to: period?.to });
    else if (value.startsWith('t')) patch({ ...cleared, termId: value.slice(1) });
    else patch({ ...cleared, days: value === `d${DEFAULT_DAYS}` ? null : value.slice(1) });
  };

  return (
    <>
      <PageHeader
        title={t('stats.title')}
        description={t('stats.description')}
        actions={
          filter && !issue ? (
            <a
              href={apiUrl('/admin/stats.csv', filter)}
              download
              title={t('stats.exportHint')}
              className={buttonClass('secondary', 'md')}
            >
              <Download className="size-4" aria-hidden />
              {t('admin.common.export')}
            </a>
          ) : (
            <Button disabled>
              <Download className="size-4" aria-hidden />
              {t('admin.common.export')}
            </Button>
          )
        }
      />
      <Card padded={false} className="mb-5">
        <div className="flex flex-wrap items-end gap-3 px-4 py-3 sm:px-5">
          <label className={cn(CONTROL, 'w-full sm:w-44')}>
            {t('stats.period')}
            <Select
              value={period ? periodValue(period) : `t${params.get('termId') ?? ''}`}
              onChange={(e) => choosePeriod(e.target.value)}
            >
              {PRESETS.map((d) => (
                <option key={d} value={`d${d}`}>
                  {t(`stats.last${d}`)}
                </option>
              ))}
              {terms.length > 0 ? (
                <optgroup label={t('stats.terms')}>
                  {terms.map((term) => (
                    <option key={term.id} value={`t${term.id}`}>
                      {format.name(term)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              <option value="custom">{t('stats.custom')}</option>
            </Select>
          </label>
          {period?.kind === 'custom' ? (
            <>
              <label className={cn(CONTROL, HALF, 'sm:w-40')}>
                {t('admin.common.from')}
                <Input
                  type="date"
                  value={fromField.value}
                  max={period.to}
                  aria-invalid={issue ? true : undefined}
                  onChange={(e) => fromField.onChange(e.target.value)}
                />
              </label>
              <label className={cn(CONTROL, HALF, 'sm:w-40')}>
                {t('admin.common.to')}
                <Input
                  type="date"
                  value={toField.value}
                  min={period.from}
                  aria-invalid={issue ? true : undefined}
                  onChange={(e) => toField.onChange(e.target.value)}
                />
              </label>
            </>
          ) : null}
          {showCampuses ? (
            <label className={cn(CONTROL, scopeWidth, 'sm:w-40')}>
              {t('admin.common.campus')}
              <Select value={campusId ?? ''} onChange={(e) => patch({ campusId: e.target.value })}>
                <option value="">{t('stats.allCampuses')}</option>
                {campuses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {format.name(c)}
                  </option>
                ))}
              </Select>
            </label>
          ) : null}
          {showDepartments ? (
            <label className={cn(CONTROL, scopeWidth, 'sm:w-44')}>
              {t('admin.common.department')}
              <Select
                value={departmentId ?? ''}
                onChange={(e) => patch({ departmentId: e.target.value })}
              >
                <option value="">{t('stats.allDepartments')}</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {format.name(d)}
                  </option>
                ))}
              </Select>
            </label>
          ) : null}
          <label className={cn(CONTROL, 'w-full sm:w-auto sm:min-w-60 sm:flex-1')}>
            {t('admin.common.room')}
            <RoomCombobox value={roomId ?? null} onChange={(id) => patch({ roomId: id })} />
          </label>
        </div>
        {period ? (
          <p
            className={cn(
              'border-t border-line px-4 py-2 text-xs sm:px-5',
              issue ? 'text-danger' : 'text-muted',
            )}
            role={issue ? 'alert' : undefined}
          >
            {issue === 'order'
              ? t('stats.rangeOrder')
              : issue === 'span'
                ? t('stats.rangeSpan', { max: MAX_STATS_DAYS })
                : t('stats.range', {
                    from: format.day(period.from),
                    to: format.day(period.to),
                    count: diffDays(period.from, period.to) + 1,
                  })}
          </p>
        ) : null}
        {filtered ? (
          <div className="border-t border-line px-4 py-1.5 sm:px-5">
            <Button
              size="sm"
              variant="quiet"
              onClick={() => patch({ campusId: null, departmentId: null, roomId: null })}
            >
              {t('admin.common.clearFilters')}
            </Button>
          </div>
        ) : null}
      </Card>
      {!filter ? (
        <Loading />
      ) : issue ? null : (
        <StatsBody
          query={{ ...filter, page, pageSize: PAGE_SIZE }}
          page={page}
          filtered={filtered}
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
        />
      )}
    </>
  );
}

function StatsBody({
  query,
  page,
  filtered,
  onPage,
}: {
  query: Query;
  page: number;
  filtered: boolean;
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  const stats = useAdminStats(query, { enabled: true });
  if (stats.isPending) return <Loading />;
  if (stats.isError) return <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />;
  const { items, total, totals } = stats.data;
  if (total === 0) {
    return <EmptyState title={filtered ? t('stats.emptyFiltered') : t('stats.empty')} />;
  }
  const stale = stats.isPlaceholderData;
  return (
    <div aria-busy={stale || undefined} className={cn('transition-opacity', stale && 'opacity-60')}>
      <Totals figures={totals} />
      <Card title={t('stats.byRoom')} padded={false}>
        <RoomFigures items={items} />
        <p className="border-t border-line px-4 py-2 text-xs text-muted sm:px-5">
          {t('stats.tableNote')}
        </p>
        <div className="border-t border-line">
          <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={onPage} />
        </div>
      </Card>
    </div>
  );
}

/** Hours in the unit that reads best: minutes below an hour, days from two days on. */
function useDuration() {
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

/** Sessions whose attendance was settled: the base of the no-show rate. */
const dueOf = (f: UsageFigures) =>
  f.attendance.checkedIn + f.attendance.noShow + f.attendance.excused;

function Totals({ figures }: { figures: UsageFigures }) {
  const { t } = useI18n();
  const format = useFormat();
  const duration = useDuration();
  const { bookings: b, attendance: a, rating } = figures;
  const due = dueOf(figures);
  const decision = figures.decisionHours === null ? null : duration(figures.decisionHours);
  const hours = (minutes: number) => format.number(Math.round(minutes / 6) / 10);
  return (
    <dl
      aria-label={t('stats.figures')}
      className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5"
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
        value={figures.utilization === null ? '—' : format.percentTenths(figures.utilization)}
        detail={
          figures.utilization === null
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
function Meter({ ratio, wide = false }: { ratio: number; wide?: boolean }) {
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

/** The figures of one room, as printed in both layouts. */
function useRoomFigures(r: RoomStats) {
  const format = useFormat();
  const duration = useDuration();
  const due = dueOf(r);
  return {
    requests: format.number(r.bookings.total),
    approved: format.number(r.bookings.approved),
    noShow: due > 0 ? { count: format.number(r.attendance.noShow), of: format.number(due) } : null,
    decision: r.decisionHours === null ? null : duration(r.decisionHours).text,
    rating:
      r.rating.average === null
        ? null
        : { average: format.tenths(r.rating.average), count: format.number(r.rating.count) },
  };
}

function RoomName({ room }: { room: RoomStats['room'] }) {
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

/** A table on wide screens; on narrow ones a list, so that utilization stays in view. */
function RoomFigures({ items }: { items: readonly RoomStats[] }) {
  const { t } = useI18n();
  return (
    <>
      <ul aria-label={t('stats.byRoom')} className="divide-y divide-line lg:hidden">
        {items.map((r) => (
          <RoomItem key={r.room.id} stats={r} />
        ))}
      </ul>
      <Table className="hidden lg:block">
        <thead>
          <tr>
            <Th>{t('admin.common.room')}</Th>
            <Th className="text-right">{t('stats.colRequests')}</Th>
            <Th className="text-right">{t('stats.colApproved')}</Th>
            <Th>{t('stats.colUtilization')}</Th>
            <Th className="text-right">{t('stats.colNoShow')}</Th>
            <Th className="text-right">{t('stats.colDecision')}</Th>
            <Th className="text-right">{t('stats.colRating')}</Th>
          </tr>
        </thead>
        <tbody>
          {items.map((r) => (
            <RoomRow key={r.room.id} stats={r} />
          ))}
        </tbody>
      </Table>
    </>
  );
}

function RoomRow({ stats: r }: { stats: RoomStats }) {
  const f = useRoomFigures(r);
  return (
    <tr>
      <Td className="min-w-48">
        <RoomName room={r.room} />
      </Td>
      <Td className="text-right tabular-nums">{f.requests}</Td>
      <Td className="text-right tabular-nums">{f.approved}</Td>
      <Td>{r.utilization === null ? NONE : <Meter ratio={r.utilization} />}</Td>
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

function RoomItem({ stats: r }: { stats: RoomStats }) {
  const { t } = useI18n();
  const f = useRoomFigures(r);
  const facts: [string, ReactNode][] = [
    [t('stats.colRequests'), f.requests],
    [t('stats.colApproved'), f.approved],
    [t('stats.colNoShow'), f.noShow ? `${f.noShow.count} / ${f.noShow.of}` : '—'],
    [t('stats.colDecision'), f.decision ?? '—'],
    [t('stats.colRating'), f.rating ? `${f.rating.average} (${f.rating.count})` : '—'],
  ];
  return (
    <li className="px-4 py-3 sm:px-5">
      <RoomName room={r.room} />
      <div className="mt-2 flex items-center gap-3 text-sm">
        <span className="shrink-0 text-xs text-muted">{t('stats.colUtilization')}</span>
        <div className="min-w-0 flex-1">
          {r.utilization === null ? NONE : <Meter ratio={r.utilization} wide />}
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
