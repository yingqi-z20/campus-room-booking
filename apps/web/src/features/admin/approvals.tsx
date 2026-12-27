import type { ApprovalItem } from '@rooms/shared/contracts';
import { Check, Shuffle, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import {
  dayParam,
  pageParam,
  useDraft,
  useSearchPatch,
  useTitle,
  useViewSelection,
} from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { AttachmentLink } from '../../ui/attachment-link.tsx';
import { Badge } from '../../ui/badge.tsx';
import { Button, cn } from '../../ui/button.tsx';
import { ConfirmDialog } from '../../ui/dialog.tsx';
import { Checkbox, Input, RowCheckbox } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { Pager } from '../../ui/table.tsx';
import { useApprovals, useDecide } from './api.ts';
import { LotteryDialog } from './approval-lottery.tsx';
import { RoomCombobox } from './room-combobox.tsx';
import { useReportResults } from './shared.ts';

const PAGE_SIZE = 50;

type Pending = { action: 'approve' | 'reject'; ids: readonly string[] };

export function ApprovalsPage() {
  const { t } = useI18n();
  const [lottery, setLottery] = useState<ApprovalItem[] | null>(null);
  useTitle(t('approvals.title'));
  const [params, patch] = useSearchPatch();
  const roomParam = params.get('roomId');
  const roomId = roomParam && isId(roomParam) ? roomParam : null;
  const from = dayParam(params, 'from');
  const to = dayParam(params, 'to');
  const page = pageParam(params);
  const query = { roomId: roomId ?? undefined, from, to, page, pageSize: PAGE_SIZE };
  const selection = useViewSelection(JSON.stringify(query));
  const filtered = roomId !== null || from !== undefined || to !== undefined;
  // Date fields are edited here and reach the address after a pause (see useDraft).
  const fromField = useDraft(from ?? '', (v) => patch({ from: v }));
  const toField = useDraft(to ?? '', (v) => patch({ to: v }));

  return (
    <>
      <PageHeader title={t('approvals.title')} description={t('approvals.description')} />
      <Card padded={false}>
        <div className="grid grid-cols-2 gap-3 border-b border-line px-4 py-3 sm:grid-cols-[minmax(0,16rem)_auto_auto_auto] sm:items-end sm:px-5">
          <label className="col-span-2 flex flex-col gap-1 text-xs text-muted sm:col-span-1">
            {t('admin.common.room')}
            <RoomCombobox value={roomId} onChange={(id) => patch({ roomId: id })} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            {t('admin.common.from')}
            <Input
              type="date"
              value={fromField.value}
              onChange={(e) => fromField.onChange(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            {t('admin.common.to')}
            <Input
              type="date"
              value={toField.value}
              min={from}
              onChange={(e) => toField.onChange(e.target.value)}
            />
          </label>
          {filtered ? (
            <Button
              variant="quiet"
              onClick={() => {
                fromField.reset();
                toField.reset();
                patch({ roomId: null, from: null, to: null });
              }}
            >
              {t('admin.common.clearFilters')}
            </Button>
          ) : null}
        </div>
        <ApprovalList
          query={query}
          selection={selection}
          filtered={filtered}
          onLottery={setLottery}
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
        />
      </Card>
      {lottery && (
        <LotteryDialog
          chosen={lottery}
          onApplied={() => selection.set([])}
          onClose={() => setLottery(null)}
        />
      )}
    </>
  );
}

function ApprovalList({
  query,
  selection,
  filtered,
  onLottery,
  onPage,
}: {
  query: {
    roomId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    page: number;
    pageSize: number;
  };
  selection: ReturnType<typeof useViewSelection>;
  filtered: boolean;
  onLottery: (chosen: ApprovalItem[]) => void;
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  const list = useApprovals(query);
  const decide = useDecide();
  const report = useReportResults();
  const [pending, setPending] = useState<Pending | null>(null);

  // A draw can remove several pages at once. Only use the refreshed count for this view.
  const lastPage =
    list.isSuccess && !list.isPlaceholderData && !list.isFetching
      ? Math.max(1, Math.ceil(list.data.total / query.pageSize))
      : query.page;
  useEffect(() => {
    if (query.page > lastPage) onPage(lastPage);
  }, [query.page, lastPage, onPage]);

  if (list.isPending || query.page > lastPage) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { items, total } = list.data;
  if (items.length === 0) {
    if (list.isPlaceholderData) return <Loading />;
    return <EmptyState title={filtered ? t('approvals.emptyFiltered') : t('approvals.empty')} />;
  }

  const chosen = items.filter((b) => selection.ids.has(b.id));
  const approvable = chosen.filter((b) => !b.conflict).map((b) => b.id);
  const run = async (action: Pending['action'], ids: readonly string[], note = '') => {
    const res = await decide.mutateAsync({ action, ids: [...ids], note: note.trim() || undefined });
    report(res, (count) =>
      action === 'approve'
        ? t('approvals.approved', { count })
        : t('approvals.rejected', { count }),
    );
    selection.set([...selection.ids].filter((id) => !ids.includes(id)));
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
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              icon={<Check className="size-4" aria-hidden />}
              disabled={approvable.length === 0 || decide.isPending}
              onClick={() => setPending({ action: 'approve', ids: approvable })}
            >
              {t('approvals.approveSelected')}
              {approvable.length !== chosen.length ? ` (${approvable.length})` : ''}
            </Button>
            <Button
              size="sm"
              icon={<X className="size-4" aria-hidden />}
              disabled={decide.isPending}
              onClick={() => setPending({ action: 'reject', ids: chosen.map((b) => b.id) })}
            >
              {t('approvals.rejectSelected')}
            </Button>
            <Button
              size="sm"
              icon={<Shuffle className="size-4" aria-hidden />}
              disabled={
                decide.isPending ||
                list.isPlaceholderData ||
                !chosen.some((b) => !b.conflict && b.competing > 0)
              }
              onClick={() => onLottery(chosen)}
            >
              {t('approvals.lottery')}
            </Button>
          </div>
        ) : null}
      </div>

      <ul
        aria-label={t('approvals.title')}
        className={cn('divide-y divide-line', list.isPlaceholderData && 'opacity-60')}
      >
        {items.map((b) => (
          <ApprovalRow
            key={b.id}
            booking={b}
            selected={selection.ids.has(b.id)}
            onSelect={(on) => selection.toggle(b.id, on)}
            busy={decide.isPending}
            onApprove={() => void run('approve', [b.id])}
            onReject={() => setPending({ action: 'reject', ids: [b.id] })}
          />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={query.page} pageSize={query.pageSize} total={total} onPage={onPage} />
      </div>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={
          pending?.action === 'approve'
            ? t('approvals.approveTitle', { count: pending.ids.length })
            : t('approvals.rejectTitle', { count: pending?.ids.length ?? 0 })
        }
        description={
          pending?.action === 'approve' ? t('approvals.approveBody') : t('approvals.rejectBody')
        }
        confirmLabel={
          pending?.action === 'approve' ? t('approvals.approve') : t('approvals.reject')
        }
        variant={pending?.action === 'approve' ? 'primary' : 'danger'}
        reason={
          pending?.action === 'reject'
            ? {
                label: t('approvals.rejectReason'),
                required: false,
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

function ApprovalRow({
  booking: b,
  selected,
  onSelect,
  busy,
  onApprove,
  onReject,
}: {
  booking: ApprovalItem;
  selected: boolean;
  onSelect: (on: boolean) => void;
  busy: boolean;
  onApprove: () => void;
  onReject: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const label = `${b.room.code} ${format.shortDay(b.day)} ${format.span(b)} ${b.applicant.name}`;
  return (
    <li className="flex gap-3 px-4 py-3.5 sm:px-5">
      <div className="pt-0.5">
        <RowCheckbox
          checked={selected}
          onChange={onSelect}
          label={t('admin.common.selectRow', { label })}
        />
      </div>
      <div className="grid min-w-0 flex-1 gap-x-6 gap-y-2 sm:grid-cols-[9.5rem_minmax(0,1fr)] xl:grid-cols-[9.5rem_minmax(0,1fr)_auto]">
        <div className="flex flex-wrap gap-x-2 text-sm sm:block">
          <p className="font-medium text-ink">{format.shortDay(b.day)}</p>
          <p className="text-muted tabular-nums">{format.span(b)}</p>
        </div>
        <div className="min-w-0 text-sm">
          <p className="text-ink">
            <Link to={`/room/${b.room.id}`} className="hover:text-brand hover:underline">
              <span className="mr-1.5 font-mono text-xs text-muted">{b.room.code}</span>
              {format.name(b.room)}
            </Link>
          </p>
          <p className="mt-0.5 break-words text-ink">
            {b.applicant.name}
            <span className="ml-1.5 font-mono text-xs text-muted">{b.applicant.username}</span>
          </p>
          <p className="mt-0.5 break-words text-muted">
            {b.purpose} · {t('common.units.people', { count: b.attendees })}
          </p>
          {b.attachment ? <AttachmentLink attachment={b.attachment} /> : null}
          <p className="mt-1 text-xs text-faint">
            {t('approvals.submitted', { time: format.instant(b.createdAt) })}
          </p>
          {b.conflict || b.competing > 0 ? (
            <p className="mt-1.5 flex flex-wrap gap-1.5">
              {b.conflict ? <Badge tone="danger">{t('approvals.conflict')}</Badge> : null}
              {b.competing > 0 ? (
                <Badge tone="warm">{t('approvals.competing', { count: b.competing })}</Badge>
              ) : null}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-start gap-2 sm:col-start-2 xl:col-start-auto xl:justify-end">
          <Button
            size="sm"
            variant="primary"
            icon={<Check className="size-4" aria-hidden />}
            disabled={b.conflict || busy}
            onClick={onApprove}
            aria-label={t('approvals.approveFor', { label })}
          >
            {t('approvals.approve')}
          </Button>
          <Button
            size="sm"
            icon={<X className="size-4" aria-hidden />}
            disabled={busy}
            onClick={onReject}
            aria-label={t('approvals.rejectFor', { label })}
          >
            {t('approvals.reject')}
          </Button>
        </div>
      </div>
    </li>
  );
}
