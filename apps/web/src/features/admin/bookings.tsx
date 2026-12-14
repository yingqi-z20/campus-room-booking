import {
  ATTENDANCE_STATES,
  BOOKING_STATUSES,
  type Attendance,
  type BookingOut,
  type BookingStatus,
} from '@rooms/shared/contracts';
import { ChevronDown, Download } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { serverNowMs } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { apiUrl } from '../../lib/base.ts';
import {
  dayParam,
  pageParam,
  useDraft,
  useSearchPatch,
  useSearchText,
  useTitle,
  useViewSelection,
} from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { useCampusNow } from '../../lib/now.ts';
import { AttachmentLink } from '../../ui/attachment-link.tsx';
import { AttendanceBadge, StatusBadge } from '../../ui/badge.tsx';
import { Button, buttonClass, cn } from '../../ui/button.tsx';
import { ConfirmDialog } from '../../ui/dialog.tsx';
import { Checkbox, Input, RowCheckbox, Select } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { Menu, MenuItem, MenuSeparator } from '../../ui/menu.tsx';
import { Pager } from '../../ui/table.tsx';
import { useAdminBookings, useCorrectAttendance, useDecide } from './api.ts';
import { RoomCombobox } from './room-combobox.tsx';
import { useReportResults } from './shared.ts';
import { useRestrictionsChanged } from './users/api.ts';

const PAGE_SIZE = 50;

type Action = 'approve' | 'reject' | 'revoke' | 'checked_in' | 'no_show' | 'excused';
const ACTION_LABEL = {
  approve: 'records.approve',
  reject: 'records.reject',
  revoke: 'records.revoke',
  checked_in: 'records.markCheckedIn',
  no_show: 'records.markNoShow',
  excused: 'records.markExcused',
} as const satisfies Record<Action, string>;
const ACTIONS = Object.keys(ACTION_LABEL) as Action[];

/** Withdrawals used to leave the original no-show in place. It can still be excused. */
const hasWithdrawnNoShow = (b: BookingOut) =>
  (b.status === 'cancelled' || b.status === 'revoked') && b.checkin.attendance === 'no_show';

/** Mirrors the server's checks, so the menu offers an action only where it can apply. */
function applies(action: Action, b: BookingOut, nowMs: number): boolean {
  if (hasWithdrawnNoShow(b)) return action === 'excused';
  const upcoming = Date.parse(b.startsAt) > nowMs;
  switch (action) {
    case 'approve':
      return b.status === 'pending' && upcoming;
    case 'reject':
      return b.status === 'pending';
    case 'revoke':
      return b.status === 'approved' && upcoming;
    default:
      return (
        b.status === 'approved' &&
        b.checkin.attendance !== null &&
        b.checkin.opensAt !== null &&
        Date.parse(b.checkin.opensAt) <= nowMs
      );
  }
}

export function AdminBookingsPage() {
  const { t, tr } = useI18n();
  useTitle(t('records.title'));
  const [params, patch] = useSearchPatch();
  const roomParam = params.get('roomId');
  const roomId = roomParam && isId(roomParam) ? roomParam : undefined;
  const statusParam = params.get('status');
  const status = BOOKING_STATUSES.find((s) => s === statusParam);
  const attendanceParam = params.get('attendance');
  const attendance = ATTENDANCE_STATES.find((a) => a === attendanceParam);
  const from = dayParam(params, 'from');
  const to = dayParam(params, 'to');
  const q = params.get('q')?.trim() ?? '';
  const page = pageParam(params);

  const search = useSearchText(q, (text) => patch({ q: text }));
  // Date fields are edited here and reach the address after a pause (see useDraft).
  const fromField = useDraft(from ?? '', (v) => patch({ from: v }));
  const toField = useDraft(to ?? '', (v) => patch({ to: v }));

  const filters = { roomId, status, attendance, from, to, q: q || undefined };
  const filtered = Object.values(filters).some((v) => v !== undefined);

  return (
    <>
      <PageHeader
        title={t('records.title')}
        description={t('records.description')}
        actions={
          <a
            href={apiUrl('/admin/bookings.csv', filters)}
            download
            title={t('records.exportHint')}
            className={buttonClass('secondary', 'md')}
          >
            <Download className="size-4" aria-hidden />
            {t('admin.common.export')}
          </a>
        }
      />
      <Card padded={false}>
        <div className="grid grid-cols-2 gap-3 border-b border-line px-4 py-3 sm:px-5 xl:grid-cols-[minmax(0,1.2fr)_repeat(2,minmax(0,1fr))_repeat(2,9.5rem)_minmax(0,1.2fr)] xl:items-end">
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted xl:col-span-1">
            {t('admin.common.room')}
            <RoomCombobox value={roomId ?? null} onChange={(id) => patch({ roomId: id })} />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('admin.common.status')}
            <Select value={status ?? ''} onChange={(e) => patch({ status: e.target.value })}>
              <option value="">{t('records.statusAll')}</option>
              {BOOKING_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {tr(`statuses.${s}`)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('records.attendanceLabel')}
            <Select
              value={attendance ?? ''}
              onChange={(e) => patch({ attendance: e.target.value })}
            >
              <option value="">{t('records.attendanceAll')}</option>
              {ATTENDANCE_STATES.map((a) => (
                <option key={a} value={a}>
                  {tr(`attendance.${a}`)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('admin.common.from')}
            <Input
              type="date"
              value={fromField.value}
              onChange={(e) => fromField.onChange(e.target.value)}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('admin.common.to')}
            <Input
              type="date"
              value={toField.value}
              min={from}
              onChange={(e) => toField.onChange(e.target.value)}
            />
          </label>
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted xl:col-span-1">
            {t('admin.common.applicant')}
            <Input
              type="search"
              value={search.text}
              maxLength={64}
              placeholder={t('records.applicantSearch')}
              onChange={(e) => search.onChange(e.target.value)}
            />
          </label>
        </div>
        {filtered ? (
          <div className="border-b border-line px-4 py-1.5 sm:px-5">
            <Button
              size="sm"
              variant="quiet"
              onClick={() => {
                search.reset();
                fromField.reset();
                toField.reset();
                patch({
                  roomId: null,
                  status: null,
                  attendance: null,
                  from: null,
                  to: null,
                  q: null,
                });
              }}
            >
              {t('admin.common.clearFilters')}
            </Button>
          </div>
        ) : null}
        <RecordList
          query={{ ...filters, page, pageSize: PAGE_SIZE }}
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
        />
      </Card>
    </>
  );
}

function RecordList({
  query,
  onPage,
}: {
  query: {
    roomId: string | undefined;
    status: BookingStatus | undefined;
    attendance: Attendance | undefined;
    from: string | undefined;
    to: string | undefined;
    q: string | undefined;
    page: number;
    pageSize: number;
  };
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  const list = useAdminBookings(query);
  const decide = useDecide();
  const correct = useCorrectAttendance();
  const restrictionsChanged = useRestrictionsChanged();
  const report = useReportResults();
  const year = useCampusNow().day.slice(0, 4);
  const selection = useViewSelection(JSON.stringify(query));
  const [pending, setPending] = useState<{ action: Action; ids: string[] } | null>(null);

  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { items, total } = list.data;
  if (items.length === 0) return <EmptyState title={t('records.empty')} />;

  const chosen = items.filter((b) => selection.ids.has(b.id));
  const busy = decide.isPending || correct.isPending;
  const actionText = (action: Action) => t(ACTION_LABEL[action]);
  const nowMs = serverNowMs();
  const targets = Object.fromEntries(
    ACTIONS.map((a) => [a, chosen.filter((b) => applies(a, b, nowMs)).map((b) => b.id)]),
  ) as Record<Action, string[]>;
  const open = (action: Action) => setPending({ action, ids: targets[action] });
  const item = (action: Action) => (
    <MenuItem
      key={action}
      danger={action === 'revoke'}
      disabled={targets[action].length === 0}
      onSelect={() => open(action)}
    >
      <span className="flex-1">{actionText(action)}</span>
      <span className="text-xs text-muted tabular-nums">{targets[action].length}</span>
    </MenuItem>
  );
  const needsReason = (action: Action) =>
    action === 'revoke' || action === 'checked_in' || action === 'no_show' || action === 'excused';

  const run = async (action: Action, ids: string[], note: string) => {
    const res =
      action === 'approve' || action === 'reject' || action === 'revoke'
        ? await decide.mutateAsync({ action, ids, note: note.trim() || undefined })
        : await correct.mutateAsync({ ids, attendance: action, note: note.trim() });
    if (action !== 'approve' && action !== 'reject') {
      const succeeded = new Set(res.results.filter((r) => r.ok).map((r) => r.id));
      const applicants = items.filter((b) => succeeded.has(b.id)).map((b) => b.applicant);
      restrictionsChanged(applicants, { mayRestrict: action === 'no_show' });
    }
    report(res, (count) => t('records.done', { action: actionText(action), count }));
    selection.set([]);
  };

  return (
    <>
      <div className="flex min-h-12 flex-wrap items-center gap-3 border-b border-line bg-paper px-4 py-2 sm:px-5">
        <Checkbox
          checked={
            chosen.length === 0 ? false : chosen.length === items.length ? true : 'indeterminate'
          }
          onChange={(on) => selection.set(on ? items.map((b) => b.id) : [])}
          label={
            <span className={cn('text-sm', chosen.length > 0 ? 'text-ink' : 'text-muted')}>
              {chosen.length > 0
                ? t('admin.common.selected', { count: chosen.length })
                : t('admin.common.selectAll')}
            </span>
          }
        />
        {chosen.length > 0 ? (
          <Menu
            align="start"
            trigger={
              <Button size="sm" disabled={busy}>
                {t('records.actions')}
                <ChevronDown className="size-4" aria-hidden />
              </Button>
            }
          >
            {item('approve')}
            {item('reject')}
            {item('revoke')}
            <MenuSeparator />
            {item('checked_in')}
            {item('no_show')}
            {item('excused')}
          </Menu>
        ) : null}
        <span className="ml-auto text-sm text-muted">
          {t('common.pager.summary', { count: total })}
        </span>
      </div>

      <ul
        aria-label={t('records.title')}
        className={cn('divide-y divide-line', list.isPlaceholderData && 'opacity-60')}
      >
        {items.map((b) => (
          <RecordRow
            key={b.id}
            booking={b}
            year={year}
            selected={selection.ids.has(b.id)}
            onSelect={(on) => selection.toggle(b.id, on)}
          />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={query.page} pageSize={query.pageSize} total={total} onPage={onPage} />
      </div>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(o) => {
          if (!o) setPending(null);
        }}
        title={
          pending
            ? t('records.confirm', {
                action: actionText(pending.action),
                count: pending.ids.length,
              })
            : ''
        }
        description={
          pending?.action === 'revoke'
            ? t('records.revokeBody')
            : pending && needsReason(pending.action)
              ? t('records.attendanceBody')
              : t('records.decideBody')
        }
        confirmLabel={pending ? actionText(pending.action) : ''}
        variant={
          pending?.action === 'revoke' || pending?.action === 'no_show' ? 'danger' : 'primary'
        }
        reason={
          pending
            ? {
                label: needsReason(pending.action)
                  ? t('records.reasonRequired')
                  : t('records.reasonOptional'),
                required: needsReason(pending.action),
                maxLength: 500,
                placeholder: t('common.form.reasonPlaceholder'),
              }
            : undefined
        }
        onConfirm={(note) => (pending ? run(pending.action, pending.ids, note) : undefined)}
      />
    </>
  );
}

function RecordRow({
  booking: b,
  year,
  selected,
  onSelect,
}: {
  booking: BookingOut;
  year: string;
  selected: boolean;
  onSelect: (on: boolean) => void;
}) {
  const { t, tr, locale } = useI18n();
  const format = useFormat();
  const label = `${b.room.code} ${format.shortDay(b.day)} ${format.span(b)} ${b.applicant.name}`;
  const terminal = b.status !== 'pending' && b.status !== 'approved';
  const outcome = [
    terminal && b.outcome.reason ? tr(`outcomes.${b.outcome.reason}`) : null,
    b.outcome.note,
  ]
    .filter(Boolean)
    .join(locale === 'en' ? ': ' : '：');
  const attendance = b.status === 'approved' || hasWithdrawnNoShow(b) ? b.checkin.attendance : null;
  const sameYear = b.day.slice(0, 4) === year;
  return (
    <li className="flex gap-3 px-4 py-3 sm:px-5">
      <div className="pt-0.5">
        <RowCheckbox
          checked={selected}
          onChange={onSelect}
          label={t('admin.common.selectRow', { label })}
        />
      </div>
      <div className="grid min-w-0 flex-1 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[9.5rem_minmax(0,1fr)] xl:grid-cols-[9.5rem_minmax(0,1fr)_minmax(0,13rem)_11rem]">
        <div className="flex flex-wrap gap-x-2 sm:block">
          <p className="font-medium text-ink">
            {sameYear ? format.shortDay(b.day) : format.day(b.day)}
          </p>
          <p className="text-muted tabular-nums">{format.span(b)}</p>
        </div>
        <div className="min-w-0">
          <p className="text-ink">
            <Link to={`/room/${b.room.id}`} className="hover:text-brand hover:underline">
              <span className="mr-1.5 font-mono text-xs text-muted">{b.room.code}</span>
              {format.name(b.room)}
            </Link>
          </p>
          <p className="mt-0.5 break-words text-muted">
            {b.purpose} · {t('common.units.people', { count: b.attendees })}
          </p>
          {b.attachment ? <AttachmentLink attachment={b.attachment} /> : null}
          {outcome ? <p className="mt-0.5 text-xs break-words text-muted">{outcome}</p> : null}
        </div>
        <p className="min-w-0 break-words text-ink sm:col-start-2 xl:col-start-auto">
          {b.applicant.name}
          <span className="ml-1.5 font-mono text-xs text-muted">{b.applicant.username}</span>
        </p>
        <div className="flex flex-wrap items-start gap-1.5 sm:col-start-2 xl:col-start-auto xl:justify-end">
          <StatusBadge status={b.status} />
          {attendance ? <AttendanceBadge attendance={attendance} /> : null}
        </div>
      </div>
    </li>
  );
}
