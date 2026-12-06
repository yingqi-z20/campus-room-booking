import { addDays, diffDays } from '@rooms/shared';
import {
  MAX_STATS_DAYS,
  STATS_ROOM_PAGE_SIZE,
  type ApplicantDepartment,
  type BookingStatus,
  type GroupStats,
  type NamedRef,
  type SortOrder,
  type StatsOverview,
  type StatsSort,
  type TermEntry,
} from '@rooms/shared/contracts';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { useCapabilities, useUser } from '../../../app/session.tsx';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { apiUrl } from '../../../lib/base.ts';
import { dayParam, pageParam, useDraft, useSearchPatch, useTitle } from '../../../lib/hooks.ts';
import { isId } from '../../../lib/ids.ts';
import { useCampusNow } from '../../../lib/now.ts';
import { StatusBadge } from '../../../ui/badge.tsx';
import { Button, buttonClass, cn } from '../../../ui/button.tsx';
import { Input, Segmented, Select } from '../../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../../ui/layout.tsx';
import { Pager } from '../../../ui/table.tsx';
import { useCatalog } from '../../rooms/api.ts';
import { useRoomStatsPage, useStatsOverview, type Query } from '../api.ts';
import { RoomCombobox } from '../room-combobox.tsx';
import { BarList, type BarRow } from './bar-list.tsx';
import { FigureTable, RoomName, Totals, useHours } from './figures.tsx';
import { HourHeat } from './heat-table.tsx';
import { foldRest, shareOf } from './scale.ts';
import { choiceOf, SORT_CHOICES, sortOf, sortParams, type SortChoice } from './sort.ts';
import { TrendChart } from './trend-chart.tsx';

const PRESETS = [7, 30, 90] as const;
const DEFAULT_DAYS = 30;
const CONTROL = 'flex min-w-0 flex-col gap-1 text-xs text-muted';
const HALF = 'w-[calc(50%-0.375rem)]';
/** Departments listed by name among those who book; the rest are summed up. */
const APPLICANT_ROWS = 8;
const STATUS_ORDER: readonly BookingStatus[] = [
  'approved',
  'pending',
  'rejected',
  'cancelled',
  'revoked',
  'expired',
];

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
  const sort = sortOf(params);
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
        <div className="flex flex-col gap-5">
          <Overview
            filter={filter}
            today={today}
            onDepartment={(id) => patch({ departmentId: id, roomId: null })}
          />
          <RoomList
            query={{ ...filter, page, pageSize: STATS_ROOM_PAGE_SIZE, ...sort }}
            filtered={filtered}
            page={page}
            sort={sort}
            onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
            onSort={(choice) => patch(sortParams(choice))}
          />
        </div>
      )}
    </>
  );
}

function Overview({
  filter,
  today,
  onDepartment,
}: {
  filter: Query;
  today: string;
  onDepartment: (id: string) => void;
}) {
  const { t } = useI18n();
  const overview = useStatsOverview(filter);
  if (overview.isPending) return <Loading />;
  if (overview.isError) {
    return <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />;
  }
  const data = overview.data;
  if (data.rooms === 0) return null;
  const stale = overview.isPlaceholderData;
  const groups = data.byDepartment.length > 1 || data.byBuilding.length > 1;
  return (
    <div
      aria-busy={stale || undefined}
      className={cn('flex flex-col gap-5 transition-opacity', stale && 'opacity-60')}
    >
      <Totals figures={data.totals} />
      <Card
        title={t('stats.trend')}
        description={data.interval === 'day' ? t('stats.trendByDay') : t('stats.trendByWeek')}
      >
        <TrendChart points={data.trend} interval={data.interval} today={today} />
      </Card>
      <div className="grid gap-5 xl:grid-cols-3">
        <Card
          className="xl:col-span-2"
          title={t('stats.hours')}
          description={t('stats.hoursDescription')}
        >
          <HourHeat cells={data.hours} />
        </Card>
        <div className="flex min-w-0 flex-col gap-5">
          <Outcomes overview={data} />
          <Applicants rows={data.byApplicantDepartment} />
        </div>
      </div>
      {groups ? <Groups overview={data} onDepartment={stale ? undefined : onDepartment} /> : null}
    </div>
  );
}

/** Requests by their status now. */
function Outcomes({ overview }: { overview: StatsOverview }) {
  const { t } = useI18n();
  const format = useFormat();
  const b = overview.totals.bookings;
  const rows: BarRow[] = STATUS_ORDER.map((status) => ({
    key: status,
    label: <StatusBadge status={status} />,
    figure: `${format.number(b[status])} · ${format.percentTenths(shareOf(b[status], b.total))}`,
    value: b[status],
  }));
  return (
    <Card title={t('stats.outcomes')} description={t('stats.outcomesTotal', { count: b.total })}>
      {b.total === 0 ? (
        <p className="text-sm text-muted">{t('stats.outcomesEmpty')}</p>
      ) : (
        <BarList rows={rows} max={b.total} label={t('stats.outcomes')} />
      )}
    </Card>
  );
}

/** Include the code when two groups have the same name in the reader's language. */
function useGroupLabel(groups: readonly (NamedRef | null)[]) {
  const format = useFormat();
  const counts = new Map<string, number>();
  for (const group of groups) {
    if (!group) continue;
    const name = format.name(group);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return (group: NamedRef) => {
    const name = format.name(group);
    return counts.get(name) === 1 ? name : `${name} · ${group.code}`;
  };
}

/** Who books these rooms: approved time by the department of the people who asked. */
function Applicants({ rows }: { rows: readonly ApplicantDepartment[] }) {
  const { t } = useI18n();
  const label = useGroupLabel(rows.map((r) => r.department));
  const hours = useHours();
  const named = rows.filter((r) => r.department !== null);
  const none = rows.find((r) => r.department === null);
  const shown = foldRest(named, APPLICANT_ROWS, (rest) => ({
    department: null,
    requests: rest.reduce((a, r) => a + r.requests, 0),
    approved: rest.reduce((a, r) => a + r.approved, 0),
    bookedMinutes: rest.reduce((a, r) => a + r.bookedMinutes, 0),
  }));
  const others = named.length - APPLICANT_ROWS;
  const bars: BarRow[] = [...shown, ...(none ? [none] : [])].map((r) => ({
    key: r.department?.id ?? (r === none ? 'none' : 'others'),
    label: r.department
      ? label(r.department)
      : r === none
        ? t('stats.noDepartment')
        : t('stats.otherDepartments', { count: others }),
    figure: t('stats.applicantFigure', {
      hours: hours(r.bookedMinutes),
      count: r.approved,
    }),
    value: r.bookedMinutes,
  }));
  const max = Math.max(0, ...bars.map((r) => r.value));
  return (
    <Card title={t('stats.applicants')} description={t('stats.applicantsDescription')}>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{t('stats.applicantsEmpty')}</p>
      ) : (
        <BarList rows={bars} max={max} label={t('stats.applicants')} />
      )}
    </Card>
  );
}

type GroupBy = 'department' | 'building';

/**
 * The rooms of each department or building, side by side. Only groupings with more than one
 * group are offered: one department (a department administrator's) compares nothing.
 */
function Groups({
  overview,
  onDepartment,
}: {
  overview: StatsOverview;
  onDepartment: ((id: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<GroupBy>('department');
  const groupsOf = (by: GroupBy) =>
    by === 'department' ? overview.byDepartment : overview.byBuilding;
  const offered = (['department', 'building'] as const).filter((by) => groupsOf(by).length > 1);
  const by = offered.includes(choice) ? choice : (offered[0] ?? choice);
  const heading = by === 'department' ? t('admin.common.department') : t('admin.common.building');
  const groups = groupsOf(by);
  const label = useGroupLabel(groups.map((g) => g.group));
  return (
    <Card
      title={t('stats.groups')}
      description={by === 'department' ? t('stats.groupsDepartments') : t('stats.groupsBuildings')}
      padded={false}
      actions={
        offered.length > 1 ? (
          <Segmented
            size="sm"
            label={t('stats.groupBy')}
            value={by}
            onChange={setChoice}
            options={[
              { value: 'department', label: t('admin.common.department') },
              { value: 'building', label: t('admin.common.building') },
            ]}
          />
        ) : null
      }
    >
      <FigureTable
        label={heading}
        headLabel={heading}
        rows={groups.map((g) => ({
          key: g.group.id,
          figures: g,
          head: (
            <GroupName
              group={g}
              name={label(g.group)}
              onFilter={by === 'department' ? onDepartment : undefined}
            />
          ),
        }))}
      />
    </Card>
  );
}

function GroupName({
  group,
  name,
  onFilter,
}: {
  group: GroupStats;
  name: string;
  onFilter?: ((id: string) => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <>
      {onFilter ? (
        <button
          type="button"
          onClick={() => onFilter(group.group.id)}
          title={t('stats.onlyThis', { name })}
          className="text-left font-medium text-ink hover:text-brand hover:underline"
        >
          {name}
        </button>
      ) : (
        <span className="font-medium text-ink">{name}</span>
      )}
      <div className="mt-0.5 text-xs text-muted">
        {t('stats.roomCount', { count: group.rooms })}
      </div>
    </>
  );
}

function RoomList({
  query,
  filtered,
  page,
  sort,
  onPage,
  onSort,
}: {
  query: Query;
  filtered: boolean;
  page: number;
  sort: { sort: StatsSort; order: SortOrder };
  onPage: (page: number) => void;
  onSort: (choice: SortChoice) => void;
}) {
  const { t } = useI18n();
  const stats = useRoomStatsPage(query);
  if (stats.isSuccess && stats.data.total === 0 && !stats.isPlaceholderData) {
    return <EmptyState title={filtered ? t('stats.emptyFiltered') : t('stats.empty')} />;
  }
  const stale = stats.isPlaceholderData;
  return (
    <Card
      title={t('stats.byRoom')}
      padded={false}
      actions={
        <label className="flex items-center gap-2 text-xs text-muted">
          {t('stats.sortLabel')}
          <Select
            className="w-auto"
            value={choiceOf(sort).key}
            onChange={(e) => {
              const choice = SORT_CHOICES.find((c) => c.key === e.target.value);
              if (choice) onSort(choice);
            }}
          >
            {SORT_CHOICES.map((c) => (
              <option key={c.key} value={c.key}>
                {t(`stats.sort.${c.key}`)}
              </option>
            ))}
          </Select>
        </label>
      }
    >
      {stats.isPending ? (
        <Loading />
      ) : stats.isError ? (
        <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
      ) : (
        <div
          aria-busy={stale || undefined}
          className={cn('transition-opacity', stale && 'opacity-60')}
        >
          <FigureTable
            label={t('stats.byRoom')}
            headLabel={t('admin.common.room')}
            sorted={sort}
            rows={stats.data.items.map((r) => ({
              key: r.room.id,
              figures: r,
              head: <RoomName room={r.room} />,
            }))}
          />
          <p className="border-t border-line px-4 py-2 text-xs text-muted sm:px-5">
            {t('stats.tableNote')}
          </p>
          <div className="border-t border-line">
            <Pager
              page={page}
              pageSize={STATS_ROOM_PAGE_SIZE}
              total={stats.data.total}
              onPage={onPage}
            />
          </div>
        </div>
      )}
    </Card>
  );
}
