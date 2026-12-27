import type { Locale } from '@rooms/shared';
import type { AuditEntry } from '@rooms/shared/contracts';
import { ChevronDown, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useCapabilities } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { dayParam, useDraft, useSearchPatch, useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { Button, cn } from '../../ui/button.tsx';
import { Input, Select } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { useCatalog } from '../rooms/api.ts';
import { useAuditLog, type Query } from './api.ts';
import { audit as auditCatalog } from './messages/audit.ts';
import { RoomCombobox } from './room-combobox.tsx';
import { PersonFilter } from './user-combobox.tsx';

const LIMIT = 50;
const CONTROL = 'flex min-w-0 flex-col gap-1 text-xs text-muted';
const HALF = 'w-[calc(50%-0.375rem)]';

/**
 * The actions offered by the filter. Room managers and department administrators only see
 * entries about rooms, so the rest are offered to university administrators only.
 */
const FAMILIES = [
  [
    'booking',
    ['submit', 'approve', 'reject', 'revoke', 'cancel', 'expired', 'superseded', 'withdrawn'],
    false,
  ],
  ['attendance', ['correct'], false],
  ['review', ['create', 'update', 'delete', 'hide', 'show'], false],
  [
    'room',
    [
      'create',
      'update',
      'enable',
      'disable',
      'rules',
      'photo',
      'photo_removed',
      'gallery_add',
      'gallery_remove',
      'gallery_order',
      'qr_rotate',
    ],
    false,
  ],
  ['template', ['create', 'version', 'archive', 'restore'], false],
  ['schedule', ['change'], false],
  ['grant', ['add', 'remove'], false],
  ['user', ['create', 'update', 'enable', 'disable', 'roles'], true],
  ['restriction', ['create', 'auto', 'lift'], true],
  ['auth', ['login', 'password_changed'], true],
  ['admin', ['bootstrap', 'local_created', 'local_reset'], true],
  ['catalog', ['create', 'update', 'delete'], true],
  ['term', ['create', 'update', 'delete'], true],
  ['import', ['rooms', 'users'], true],
  ['settings', ['update'], true],
  ['mail', ['test', 'retry'], true],
] as const;

const KNOWN: ReadonlySet<string> = new Set(
  FAMILIES.flatMap(([family, names]) => [`${family}.`, ...names.map((n) => `${family}.${n}`)]),
);

type Labels = Readonly<Record<string, string | Readonly<Record<string, string>> | undefined>>;

function familyLabel(locale: Locale, family: string): string {
  const label = (auditCatalog[locale].families as Labels)[family];
  return typeof label === 'string' ? label : family;
}

/** "booking.approve" → "批准申请"; unknown codes are shown as they are. */
function actionLabel(locale: Locale, code: string): string {
  const [family = '', name = ''] = code.split('.');
  const names = (auditCatalog[locale].actions as Labels)[family];
  const label = typeof names === 'object' ? names[name] : undefined;
  return label ?? code;
}

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function AuditPage() {
  const { t, locale } = useI18n();
  useTitle(t('audit.title'));
  const [params, patch] = useSearchPatch();
  const caps = useCapabilities();
  const actionValue = params.get('action');
  const action = actionValue && /^[a-z_]+\.([a-z_]+)?$/.test(actionValue) ? actionValue : undefined;
  const actorValue = params.get('actorId');
  const actorId = actorValue && isId(actorValue) ? actorValue : undefined;
  const roomValue = params.get('roomId');
  const roomId = roomValue && isId(roomValue) ? roomValue : undefined;
  const targetType = params.get('targetType')?.slice(0, 32) || undefined;
  const targetId = params.get('targetId')?.slice(0, 100) || undefined;
  const target = targetType && targetId ? { targetType, targetId } : undefined;
  const from = dayParam(params, 'from');
  const to = dayParam(params, 'to');
  const filters = { action, actorId, roomId, from, to, ...target };
  const filtered = Object.values(filters).some((v) => v !== undefined);
  const families = FAMILIES.filter(([, , school]) => caps.schoolAdmin || !school);
  // Date fields are edited here and reach the address after a pause (see useDraft).
  const fromField = useDraft(from ?? '', (v) => patch({ from: v }));
  const toField = useDraft(to ?? '', (v) => patch({ to: v }));

  return (
    <>
      <PageHeader title={t('audit.title')} description={t('audit.description')} />
      <Card padded={false}>
        <div className="flex flex-wrap items-end gap-3 border-b border-line px-4 py-3 sm:px-5">
          <label className={cn(CONTROL, 'w-full sm:w-52')}>
            {t('audit.action')}
            <Select value={action ?? ''} onChange={(e) => patch({ action: e.target.value })}>
              <option value="">{t('audit.actionAll')}</option>
              {families.map(([family, names]) => (
                <optgroup key={family} label={familyLabel(locale, family)}>
                  <option value={`${family}.`}>
                    {t('audit.familyAll', { family: familyLabel(locale, family) })}
                  </option>
                  {names.map((n) => (
                    <option key={n} value={`${family}.${n}`}>
                      {actionLabel(locale, `${family}.${n}`)}
                    </option>
                  ))}
                </optgroup>
              ))}
              {action && !KNOWN.has(action) ? (
                <option value={action}>{actionLabel(locale, action)}</option>
              ) : null}
            </Select>
          </label>
          {caps.administrator ? (
            <div className={cn(CONTROL, 'w-full sm:min-w-44 sm:flex-1')}>
              <label htmlFor="audit-actor">{t('audit.actor')}</label>
              <PersonFilter
                id="audit-actor"
                userId={actorId ?? null}
                onChange={(id) => patch({ actorId: id })}
              />
            </div>
          ) : null}
          <label className={cn(CONTROL, 'w-full sm:min-w-44 sm:flex-1')}>
            {t('admin.common.room')}
            <RoomCombobox value={roomId ?? null} onChange={(id) => patch({ roomId: id })} />
          </label>
          <label className={cn(CONTROL, HALF, 'sm:w-38')}>
            {t('admin.common.from')}
            <Input
              type="date"
              value={fromField.value}
              max={to}
              onChange={(e) => fromField.onChange(e.target.value)}
            />
          </label>
          <label className={cn(CONTROL, HALF, 'sm:w-38')}>
            {t('admin.common.to')}
            <Input
              type="date"
              value={toField.value}
              min={from}
              onChange={(e) => toField.onChange(e.target.value)}
            />
          </label>
        </div>
        {target ? (
          <div className="flex items-center gap-2 border-b border-line bg-pale px-4 py-2 text-sm sm:px-5">
            <span className="min-w-0 flex-1 truncate text-ink">
              {t('audit.targetOnly')}
              <span className="ml-2 font-mono text-xs text-muted">
                {target.targetType} {target.targetId}
              </span>
            </span>
            <button
              type="button"
              onClick={() => patch({ targetType: null, targetId: null })}
              aria-label={t('audit.targetClear')}
              title={t('audit.targetClear')}
              className="rounded p-1 text-muted hover:bg-surface hover:text-ink"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        ) : null}
        {filtered ? (
          <div className="border-b border-line px-4 py-1.5 sm:px-5">
            <Button
              size="sm"
              variant="quiet"
              onClick={() => {
                fromField.reset();
                toField.reset();
                patch({
                  action: null,
                  actorId: null,
                  roomId: null,
                  from: null,
                  to: null,
                  targetType: null,
                  targetId: null,
                });
              }}
            >
              {t('admin.common.clearFilters')}
            </Button>
          </div>
        ) : null}
        <AuditList
          query={{ ...filters, limit: LIMIT }}
          filtered={filtered}
          onTarget={(e) => patch({ targetType: e.targetType, targetId: e.targetId })}
        />
      </Card>
    </>
  );
}

function AuditList({
  query,
  filtered,
  onTarget,
}: {
  query: Query;
  filtered: boolean;
  onTarget: (entry: AuditEntry) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const list = useAuditLog(query);
  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const items = list.data.pages.flatMap((p) => p.items);
  if (items.length === 0) {
    return <EmptyState title={filtered ? t('audit.emptyFiltered') : t('audit.empty')} />;
  }
  // Newest first, under a heading for each campus day.
  const days: { day: string; entries: AuditEntry[] }[] = [];
  for (const entry of items) {
    const day = format.instantDay(entry.at);
    const last = days.at(-1);
    if (last?.day === day) last.entries.push(entry);
    else days.push({ day, entries: [entry] });
  }
  return (
    <div
      aria-busy={list.isPlaceholderData || undefined}
      className={cn('transition-opacity', list.isPlaceholderData && 'opacity-60')}
    >
      {days.map(({ day, entries }) => (
        <section key={day} aria-label={day} className="border-line not-first:border-t">
          <h2 className="border-b border-line bg-paper px-4 py-1.5 text-xs font-medium text-muted sm:px-5">
            {day}
          </h2>
          <ul className="divide-y divide-line">
            {entries.map((entry) => (
              <AuditRow key={entry.id} entry={entry} onTarget={() => onTarget(entry)} />
            ))}
          </ul>
        </section>
      ))}
      {list.hasNextPage ? (
        <div className="flex justify-center border-t border-line p-3">
          <Button
            variant="ghost"
            loading={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {t('common.pager.loadMore')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function AuditRow({ entry: e, onTarget }: { entry: AuditEntry; onTarget: () => void }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const caps = useCapabilities();
  const summarize = useSummary();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const clockOf = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: format.tz,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }),
    [locale, format.tz],
  );
  const summary = summarize(e);
  const data = Object.keys(e.data).length > 0 ? JSON.stringify(e.data, null, 2) : null;
  const person = e.targetType === 'user' && e.targetId && isId(e.targetId) ? e.targetId : null;
  return (
    <li className="flex gap-3 px-4 py-2.5 sm:gap-4 sm:px-5">
      <time
        dateTime={e.at}
        title={format.instant(e.at)}
        className="w-16 shrink-0 pt-0.5 text-xs text-muted tabular-nums"
      >
        {clockOf.format(Date.parse(e.at))}
      </time>
      <div className="min-w-0 flex-1">
        <div className="flex flex-col gap-x-4 gap-y-1 md:flex-row md:items-start">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-medium text-ink">{actionLabel(locale, e.action)}</span>
              {e.room ? (
                <Link
                  to={`/admin/rooms/${e.room.id}`}
                  className="text-sm text-muted hover:text-brand hover:underline"
                >
                  <span className="mr-1 font-mono text-xs">{e.room.code}</span>
                  {format.name(e.room)}
                </Link>
              ) : e.department ? (
                <span className="text-sm text-muted">{format.name(e.department)}</span>
              ) : null}
            </div>
            {summary.length > 0 ? (
              <p className="mt-0.5 text-sm break-words text-ink">{summary.join(' · ')}</p>
            ) : null}
          </div>
          <div className="flex min-w-0 shrink-0 items-center gap-3 text-xs text-muted md:w-60 md:justify-end md:pt-0.5">
            <span className="min-w-0 truncate">
              {e.actor ? (
                <>
                  {caps.administrator ? (
                    <Link
                      to={`/admin/users/${e.actor.id}`}
                      className="text-ink hover:text-brand hover:underline"
                    >
                      {e.actor.name}
                    </Link>
                  ) : (
                    <span className="text-ink">{e.actor.name}</span>
                  )}
                  {e.actor.username !== e.actor.name ? (
                    <span className="ml-1.5 font-mono">{e.actor.username}</span>
                  ) : null}
                </>
              ) : (
                t('audit.system')
              )}
            </span>
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailsId}
              onClick={() => setOpen(!open)}
              className="inline-flex shrink-0 items-center gap-0.5 rounded hover:text-ink"
            >
              {t('audit.details')}
              <ChevronDown
                className={cn('size-3.5 transition-transform', open && 'rotate-180')}
                aria-hidden
              />
            </button>
          </div>
        </div>
        {open ? (
          <dl
            id={detailsId}
            className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-paper px-3 py-2 text-xs text-muted"
          >
            {e.targetType ? (
              <>
                <dt>{t('audit.detailTarget')}</dt>
                <dd className="flex flex-wrap items-center gap-x-2 text-ink">
                  {person && caps.administrator ? (
                    <Link
                      to={`/admin/users/${person}`}
                      className="font-mono break-all hover:text-brand hover:underline"
                    >
                      {e.targetType} {e.targetId}
                    </Link>
                  ) : (
                    <span className="font-mono break-all">
                      {e.targetType} {e.targetId}
                    </span>
                  )}
                  {e.targetId ? (
                    <button type="button" onClick={onTarget} className="text-brand hover:underline">
                      {t('audit.targetShow')}
                    </button>
                  ) : null}
                </dd>
              </>
            ) : null}
            {e.requestId ? (
              <>
                <dt>{t('audit.detailRequest')}</dt>
                <dd className="font-mono break-all text-ink">{e.requestId}</dd>
              </>
            ) : null}
            {e.ip ? (
              <>
                <dt>{t('audit.detailIp')}</dt>
                <dd className="font-mono text-ink">{e.ip}</dd>
              </>
            ) : null}
            <dt>{t('audit.detailTime')}</dt>
            <dd className="text-ink">{format.instant(e.at)}</dd>
            {data ? (
              <>
                <dt>{t('audit.detailData')}</dt>
                <dd>
                  <pre className="font-mono break-all whitespace-pre-wrap text-ink">{data}</pre>
                </dd>
              </>
            ) : null}
          </dl>
        ) : null}
      </div>
    </li>
  );
}

/** A readable line about what an entry changed, from the data logged with it. */
function useSummary() {
  const { t, tr, locale } = useI18n();
  const format = useFormat();
  const catalog = useCatalog();
  const departmentNames = (ids: unknown) =>
    (Array.isArray(ids) ? ids : [])
      .map((id) => catalog.data?.departments.find((d) => d.id === id))
      .map((d) => (d ? format.name(d) : '?'))
      .join(locale === 'en' ? ', ' : '、');

  return (e: AuditEntry): string[] => {
    const d = e.data;
    const parts: string[] = [];
    const push = (text: string | null | false | undefined) => {
      if (text) parts.push(text);
    };
    const effects = () => {
      const revoked = num(d.revoked);
      const rejected = num(d.rejected);
      const kept = num(d.kept);
      if (revoked) push(t('audit.summary.revoked', { count: revoked }));
      if (rejected) push(t('audit.summary.rejected', { count: rejected }));
      if (kept) push(t('audit.summary.kept', { count: kept }));
    };
    const day = str(d.day);
    const start = num(d.start);
    const end = num(d.end);
    const session =
      day && start !== null && end !== null ? format.session({ day, start, end }) : null;
    const username = str(d.username);
    const [family] = e.action.split('.');

    switch (e.action) {
      case 'booking.submit': {
        const count = num(d.count) ?? 0;
        push(t('audit.summary.submit', { count, approved: num(d.approved) ?? 0 }));
        if (d.overridden === true) push(t('audit.summary.bypassed'));
        break;
      }
      case 'booking.withdrawn':
        push(session);
        if (d.reason === 'account_disabled') push(t('audit.summary.accountDisabled'));
        break;
      case 'attendance.correct': {
        const from = str(d.from);
        const to = str(d.to);
        if (from && to) {
          push(
            t('audit.summary.attendance', {
              from: tr(`attendance.${from}`),
              to: tr(`attendance.${to}`),
            }),
          );
        }
        break;
      }
      case 'review.create':
      case 'review.update': {
        const score = num(d.score);
        if (score !== null) push(t('audit.summary.score', { score }));
        break;
      }
      case 'schedule.change': {
        const kind = str(d.kind);
        push(
          kind === 'exception'
            ? t('schedule.changes.kindException')
            : kind === 'restore'
              ? t('schedule.changes.kindRestore')
              : kind === 'template'
                ? t('schedule.changes.kindTemplate')
                : null,
        );
        const first = str(d.first);
        const last = str(d.last);
        const effective = str(d.effectiveFrom);
        if (first && last) {
          push(
            first === last
              ? format.shortDay(first)
              : t('audit.summary.range', {
                  first: format.shortDay(first),
                  last: format.shortDay(last),
                }),
          );
        } else if (effective) {
          push(t('audit.summary.fromDay', { day: format.shortDay(effective) }));
        }
        effects();
        break;
      }
      case 'template.create':
      case 'template.version': {
        push(str(d.name));
        const version = num(d.version);
        if (version !== null) push(t('audit.summary.version', { version }));
        break;
      }
      case 'grant.add':
      case 'grant.remove':
        if (!e.room) push(str(d.room));
        push(username);
        break;
      case 'user.create': {
        const name = str(d.name);
        push(name && username ? `${name} (${username})` : (name ?? username));
        break;
      }
      case 'user.roles': {
        push(username);
        const before = (d.before ?? {}) as { schoolAdmin?: unknown; departmentIds?: unknown };
        const after = (d.after ?? {}) as { schoolAdmin?: unknown; departmentIds?: unknown };
        if (before.schoolAdmin !== after.schoolAdmin) {
          push(
            after.schoolAdmin === true
              ? t('audit.summary.madeSchoolAdmin')
              : t('audit.summary.unmadeSchoolAdmin'),
          );
        }
        const was = new Set(Array.isArray(before.departmentIds) ? before.departmentIds : []);
        const now = new Set(Array.isArray(after.departmentIds) ? after.departmentIds : []);
        const added = [...now].filter((id) => !was.has(id));
        const removed = [...was].filter((id) => !now.has(id));
        if (added.length > 0) {
          push(t('audit.summary.departmentsAdded', { names: departmentNames(added) }));
        }
        if (removed.length > 0) {
          push(t('audit.summary.departmentsRemoved', { names: departmentNames(removed) }));
        }
        break;
      }
      case 'user.update':
      case 'user.enable':
      case 'user.disable': {
        push(username);
        const withdrawn = num(d.withdrawn);
        if (withdrawn) push(t('audit.summary.withdrawn', { count: withdrawn }));
        break;
      }
      case 'restriction.create': {
        const days = num(d.days);
        if (days !== null) push(t('audit.summary.days', { count: days }));
        break;
      }
      case 'restriction.auto': {
        const strikes = num(d.strikes);
        const endsAt = str(d.endsAt);
        if (strikes !== null) push(t('audit.summary.strikes', { count: strikes }));
        if (endsAt) push(t('audit.summary.until', { time: format.instant(endsAt) }));
        break;
      }
      case 'auth.login':
        push(
          d.method === 'sso'
            ? t('audit.summary.sso')
            : d.method === 'password'
              ? t('audit.summary.password')
              : null,
        );
        break;
      case 'admin.bootstrap':
      case 'admin.local_created':
      case 'admin.local_reset':
        push(username);
        if (d.via === 'cli') push(t('audit.summary.cli'));
        break;
      case 'catalog.create':
      case 'catalog.update':
      case 'catalog.delete': {
        push(
          e.targetType === 'campuses'
            ? t('admin.common.campus')
            : e.targetType === 'buildings'
              ? t('admin.common.building')
              : e.targetType === 'departments'
                ? t('admin.common.department')
                : e.targetType === 'tags'
                  ? t('audit.summary.tags')
                  : null,
        );
        const name = str(d.name);
        const code = str(d.code);
        push(name && code ? `${name} (${code})` : (name ?? code));
        break;
      }
      case 'term.create':
      case 'term.update':
      case 'term.delete': {
        push(str(d.name));
        const first = str(d.firstDay);
        const last = str(d.lastDay);
        if (first && last) {
          push(t('audit.summary.range', { first: format.day(first), last: format.day(last) }));
        }
        break;
      }
      case 'import.rooms':
      case 'import.users':
        push(
          t('audit.summary.imported', {
            create: num(d.create) ?? 0,
            update: num(d.update) ?? 0,
            unchanged: num(d.unchanged) ?? 0,
          }),
        );
        break;
      case 'settings.update':
        push(
          e.targetId === 'noShow'
            ? t('audit.summary.settingNoShow')
            : e.targetId === 'roomDefaults'
              ? t('audit.summary.settingRoomDefaults')
              : e.targetId,
        );
        break;
      case 'mail.test': {
        const to = str(d.to);
        if (to) push(t('audit.summary.mailTo', { to }));
        break;
      }
      case 'demo.seed': {
        const first = str(d.from);
        const last = str(d.to);
        if (first && last) {
          push(t('audit.summary.range', { first: format.day(first), last: format.day(last) }));
        }
        break;
      }
      default:
        if (family === 'booking') push(session);
        if (family === 'room') {
          // A room that no longer exists is named by what was logged.
          if (!e.room) push([str(d.code), str(d.name)].filter(Boolean).join(' ') || null);
          effects();
        }
    }
    if (family === 'booking' && str(d.drawId)) {
      const group = num(d.group);
      const rank = num(d.rank);
      const size = num(d.size);
      if (group && rank && size) push(t('audit.summary.lottery', { group, rank, size }));
      else if (d.result === 'superseded') push(t('audit.summary.displaced'));
    }
    const note = str(d.note);
    if (note) push(t('audit.summary.note', { note }));
    return parts;
  };
}
