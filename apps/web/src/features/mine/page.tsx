import { clock, zonedClock } from '@rooms/shared';
import type { BookingOut, BookingStatus } from '@rooms/shared/contracts';
import { CalendarPlus, MessageSquareText, ScanLine, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { serverNowMs } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useTitle } from '../../lib/hooks.ts';
import { useCampusNow, type CampusNow } from '../../lib/now.ts';
import { AttendanceBadge, Badge, StatusBadge } from '../../ui/badge.tsx';
import { Button, cn, LinkButton } from '../../ui/button.tsx';
import { ConfirmDialog, Modal } from '../../ui/dialog.tsx';
import { Checkbox, Field, RowCheckbox, Segmented, Select, Textarea } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, Notice, PageHeader } from '../../ui/layout.tsx';
import { StarInput, Stars } from '../../ui/stars.tsx';
import { Pager } from '../../ui/table.tsx';
import type { SubmittedState } from '../booking/compose-page.tsx';
import {
  useCancelBookings,
  useCheckIn,
  useDeleteReview,
  useMyAttendance,
  useMyBookings,
  useSaveReview,
  type When,
} from './api.ts';
import { checkinView } from './checkin.ts';

const WHENS = ['upcoming', 'past', 'all'] as const satisfies readonly When[];

/** The status filter, with the final "not happening" states grouped. */
const STATUS_FILTERS = {
  all: undefined,
  pending: ['pending'],
  approved: ['approved'],
  declined: ['rejected', 'revoked', 'expired'],
  cancelled: ['cancelled'],
} as const satisfies Record<string, readonly BookingStatus[] | undefined>;
type StatusFilter = keyof typeof STATUS_FILTERS;
const STATUS_KEYS = Object.keys(STATUS_FILTERS) as StatusFilter[];

const PAGE_SIZE = 50;
const NO_IDS: ReadonlySet<string> = new Set();

export function MyBookingsPage() {
  const { t } = useI18n();
  useTitle(t('mine.page.title'));
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const attendance = useMyAttendance().data;

  const whenParam = params.get('when');
  const when: When = WHENS.find((w) => w === whenParam) ?? 'upcoming';
  const statusParam = params.get('status') ?? '';
  const status: StatusFilter = STATUS_KEYS.find((s) => s === statusParam) ?? 'all';
  const page = Math.max(1, Math.floor(Number(params.get('page'))) || 1);
  const submitted = (location.state as SubmittedState | null)?.submitted;

  const update = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) next.delete(key);
          else next.set(key, value);
        }
        if (!('page' in patch)) next.delete('page');
        return next;
      },
      { replace: true },
    );

  const restricted =
    attendance?.restrictedUntil != null && Date.parse(attendance.restrictedUntil) > serverNowMs();

  return (
    <>
      <PageHeader
        title={t('mine.page.title')}
        description={t('mine.page.description')}
        actions={
          <LinkButton to="/" icon={<CalendarPlus className="size-4" aria-hidden />}>
            {t('mine.page.book')}
          </LinkButton>
        }
      />
      <div className="flex flex-col gap-4">
        {submitted ? (
          <Notice
            tone="brand"
            title={t('booking.submit.done')}
            action={
              <Button
                size="sm"
                variant="quiet"
                onClick={() =>
                  void navigate({ search: location.search }, { replace: true, state: null })
                }
              >
                {t('mine.page.dismiss')}
              </Button>
            }
          >
            {t('booking.submit.doneCounts', {
              approved: submitted.approved,
              pending: submitted.pending,
            })}
          </Notice>
        ) : null}
        {attendance && attendance.counting > 0 && !restricted ? (
          <Notice tone="warm">
            {t('mine.attendance.counting', {
              count: attendance.counting,
              days: attendance.policy.windowDays,
              threshold: attendance.policy.threshold,
              restrict: attendance.policy.restrictDays,
            })}
          </Notice>
        ) : null}

        <Card padded={false}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
            <Segmented
              label={t('mine.filters.when')}
              value={when}
              onChange={(w) => update({ when: w === 'upcoming' ? null : w })}
              options={WHENS.map((w) => ({ value: w, label: t(`mine.filters.${w}`) }))}
            />
            <label className="flex items-center gap-2 text-sm text-muted">
              <span className="shrink-0 whitespace-nowrap max-sm:sr-only">
                {t('mine.filters.status')}
              </span>
              <Select
                value={status}
                className="w-auto"
                onChange={(e) =>
                  update({ status: e.target.value === 'all' ? null : e.target.value })
                }
              >
                {STATUS_KEYS.map((s) => (
                  <option key={s} value={s}>
                    {s === 'all' ? t('mine.filters.statusAll') : t(`mine.filters.${s}`)}
                  </option>
                ))}
              </Select>
            </label>
          </div>
          <BookingResults
            when={when}
            status={status}
            page={page}
            onPage={(p) => update({ page: p === 1 ? null : String(p) })}
            fresh={submitted?.bookingIds}
          />
        </Card>
      </div>
    </>
  );
}

function BookingResults({
  when,
  status,
  page,
  onPage,
  fresh,
}: {
  when: When;
  status: StatusFilter;
  page: number;
  onPage: (page: number) => void;
  fresh: readonly string[] | undefined;
}) {
  const { t } = useI18n();
  const now = useCampusNow();
  const list = useMyBookings({ when, status: STATUS_FILTERS[status], page, pageSize: PAGE_SIZE });
  const cancel = useCancelBookings();
  // The selection belongs to one page of one filter.
  const view = `${when}|${status}|${page}`;
  const [selection, setSelection] = useState({ view, ids: NO_IDS });
  const [confirming, setConfirming] = useState<readonly string[] | null>(null);
  const [reviewing, setReviewing] = useState<BookingOut | null>(null);

  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;

  const { items, total } = list.data;
  if (items.length === 0) {
    const empty =
      status !== 'all'
        ? t('mine.list.emptyFiltered')
        : when === 'upcoming'
          ? t('mine.list.emptyUpcoming')
          : when === 'past'
            ? t('mine.list.emptyPast')
            : t('mine.list.emptyAll');
    return (
      <EmptyState
        title={empty}
        description={status === 'all' && when !== 'past' ? t('mine.list.emptyHint') : undefined}
        action={
          status === 'all' && when !== 'past' ? (
            <LinkButton to="/" size="sm">
              {t('mine.page.book')}
            </LinkButton>
          ) : undefined
        }
      />
    );
  }

  const nowMs = serverNowMs();
  const cancellable = items.filter((b) => canCancel(b, nowMs)).map((b) => b.id);
  const chosenIds = selection.view === view ? selection.ids : NO_IDS;
  const chosen = cancellable.filter((id) => chosenIds.has(id));
  const freshIds = new Set(fresh);
  const setChosen = (ids: Iterable<string>) => setSelection({ view, ids: new Set(ids) });
  const toggle = (id: string, on: boolean) =>
    setChosen(on ? [...chosen, id] : chosen.filter((x) => x !== id));

  const runCancel = async (ids: readonly string[]) => {
    const res = await cancel.mutateAsync(ids);
    if (res.succeeded > 0) toast.success(t('mine.cancel.done', { count: res.succeeded }));
    if (res.failed > 0) toast.warning(t('mine.cancel.partial', { count: res.failed }));
    setChosen(chosen.filter((id) => !ids.includes(id)));
  };

  return (
    <>
      {cancellable.length > 0 ? (
        <div className="flex min-h-12 flex-wrap items-center gap-3 border-b border-line bg-paper px-4 py-2 sm:px-5">
          <Checkbox
            checked={
              chosen.length === 0
                ? false
                : chosen.length === cancellable.length
                  ? true
                  : 'indeterminate'
            }
            onChange={(on) => setChosen(on ? cancellable : [])}
            label={
              chosen.length > 0 ? (
                <span className="text-sm text-ink">
                  {t('mine.list.selected', { count: chosen.length })}
                </span>
              ) : (
                <span className="text-sm text-muted">{t('mine.list.selectAll')}</span>
              )
            }
          />
          {chosen.length > 0 ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<X className="size-4" aria-hidden />}
              onClick={() => setConfirming(chosen)}
            >
              {t('mine.list.cancelSelected')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <ul
        className={cn(
          'divide-y divide-line transition-opacity',
          list.isPlaceholderData && 'opacity-60',
        )}
      >
        {items.map((b) => (
          <BookingItem
            key={b.id}
            booking={b}
            now={now}
            nowMs={nowMs}
            fresh={freshIds.has(b.id)}
            selected={chosenIds.has(b.id)}
            onSelect={canCancel(b, nowMs) ? (on) => toggle(b.id, on) : undefined}
            onCancel={() => setConfirming([b.id])}
            onReview={() => setReviewing(b)}
          />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={onPage} />
      </div>

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={t('mine.cancel.title', { count: confirming?.length ?? 0 })}
        description={t('mine.cancel.body')}
        confirmLabel={t('mine.cancel.confirm')}
        variant="danger"
        onConfirm={() => (confirming ? runCancel(confirming) : undefined)}
      />
      {reviewing ? <ReviewDialog booking={reviewing} onClose={() => setReviewing(null)} /> : null}
    </>
  );
}

const canCancel = (b: BookingOut, nowMs: number) =>
  (b.status === 'pending' || b.status === 'approved') && Date.parse(b.startsAt) > nowMs;

const canReview = (b: BookingOut, nowMs: number) =>
  b.status === 'approved' && Date.parse(b.endsAt) <= nowMs && b.checkin.attendance !== 'no_show';

function BookingItem({
  booking: b,
  now,
  nowMs,
  fresh,
  selected,
  onSelect,
  onCancel,
  onReview,
}: {
  booking: BookingOut;
  now: CampusNow;
  nowMs: number;
  fresh: boolean;
  selected: boolean;
  onSelect: ((on: boolean) => void) | undefined;
  onCancel: () => void;
  onReview: () => void;
}) {
  const { t, tr, locale } = useI18n();
  const format = useFormat();
  const checkIn = useCheckIn(t('mine.checkin.success'));
  const timeOf = (iso: string) => clock(zonedClock(Date.parse(iso), format.tz).minute);

  const roomName = `${b.room.code} ${format.name(b.room)}`;
  // Older years are spelled out; this year's dates stay short.
  const dayText =
    b.day.slice(0, 4) === now.day.slice(0, 4) ? format.shortDay(b.day) : format.day(b.day);
  const what = { room: roomName, day: format.shortDay(b.day), span: format.span(b) };
  const terminal = b.status !== 'pending' && b.status !== 'approved';
  const outcome = [
    terminal && b.outcome.reason ? tr(`outcomes.${b.outcome.reason}`) : null,
    b.outcome.note,
  ]
    .filter(Boolean)
    .join(locale === 'en' ? ': ' : '：');
  const checkin = checkinView(b, nowMs);
  const attendance = b.status === 'approved' ? b.checkin.attendance : null;

  return (
    <li className={cn('flex gap-3 px-4 py-3.5 sm:px-5', fresh && 'bg-pale/40')}>
      <div className="w-4 shrink-0 pt-0.5">
        {onSelect ? (
          <RowCheckbox
            checked={selected}
            onChange={onSelect}
            label={t('mine.list.selectRow', what)}
          />
        ) : null}
      </div>
      <div className="grid min-w-0 flex-1 gap-x-6 gap-y-2 sm:grid-cols-[9.5rem_minmax(0,1fr)] lg:grid-cols-[9.5rem_minmax(0,1fr)_auto]">
        <div className="flex flex-wrap gap-x-2 text-sm sm:block">
          <p className="font-medium text-ink">{dayText}</p>
          <p className="text-muted tabular-nums">{format.span(b)}</p>
        </div>

        <div className="min-w-0 text-sm">
          <p className="text-ink">
            <Link to={`/room/${b.room.id}`} className="hover:text-brand hover:underline">
              <span className="mr-1.5 font-mono text-xs text-muted">{b.room.code}</span>
              {format.name(b.room)}
            </Link>
            {fresh ? (
              <Badge tone="brand" className="ml-2 align-middle">
                {t('mine.list.fresh')}
              </Badge>
            ) : null}
          </p>
          <p className="mt-0.5 break-words text-muted">
            {t('mine.list.purpose', {
              purpose: b.purpose,
              people: t('common.units.people', { count: b.attendees }),
            })}
          </p>
          {outcome ? (
            <p className="mt-1 text-xs leading-relaxed break-words text-muted">{outcome}</p>
          ) : null}
          {b.review ? (
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
              <Stars
                value={b.review.score}
                label={t('mine.review.scoreOption', { count: b.review.score })}
              />
              {b.review.body ? <span className="min-w-0 truncate">{b.review.body}</span> : null}
              {b.review.hidden ? (
                <span className="text-warm-ink">{t('mine.list.reviewHidden')}</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:col-start-2 lg:col-start-auto lg:max-w-80 lg:justify-end lg:self-start">
          <StatusBadge status={b.status} />
          {attendance && attendance !== 'expected' ? (
            <AttendanceBadge attendance={attendance} />
          ) : null}
          {attendance === 'checked_in' && b.checkin.checkedInAt ? (
            <span className="text-xs text-muted tabular-nums">
              {t('mine.checkin.at', { time: timeOf(b.checkin.checkedInAt) })}
            </span>
          ) : null}
          {checkin === 'soon' && b.day === now.day && b.checkin.opensAt ? (
            <span className="text-xs text-muted">
              {t('mine.checkin.opensAt', { time: timeOf(b.checkin.opensAt) })}
            </span>
          ) : null}
          {checkin === 'open-app' ? (
            <Button
              size="sm"
              variant="primary"
              icon={<ScanLine className="size-4" aria-hidden />}
              loading={checkIn.isPending}
              onClick={() => checkIn.mutate(b.id)}
              title={
                b.checkin.closesAt
                  ? t('mine.checkin.until', { time: timeOf(b.checkin.closesAt) })
                  : undefined
              }
            >
              {t('mine.checkin.action')}
            </Button>
          ) : null}
          {checkin === 'open-qr' ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-brand">
              <ScanLine className="size-3.5" aria-hidden />
              {t('mine.checkin.scan')}
            </span>
          ) : null}
          {canReview(b, nowMs) ? (
            <Button
              size="sm"
              variant="secondary"
              icon={<MessageSquareText className="size-4" aria-hidden />}
              onClick={onReview}
            >
              {b.review ? t('mine.review.edit') : t('mine.review.action')}
            </Button>
          ) : null}
          {onSelect ? (
            <Button
              size="sm"
              variant="quiet"
              onClick={onCancel}
              aria-label={t('mine.cancel.actionFor', what)}
            >
              {t('mine.cancel.action')}
            </Button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function ReviewDialog({ booking, onClose }: { booking: BookingOut; onClose: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const [score, setScore] = useState(booking.review?.score ?? 0);
  const [body, setBody] = useState(booking.review?.body ?? '');
  const save = useSaveReview(t('mine.review.saved'));
  const remove = useDeleteReview(t('mine.review.removed'));
  const busy = save.isPending || remove.isPending;
  const submit = () => {
    if (score < 1 || busy) return;
    save.mutate({ id: booking.id, review: { score, body: body.trim() } }, { onSuccess: onClose });
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={t('mine.review.title')}
      description={`${booking.room.code} ${format.name(booking.room)} · ${format.shortDay(booking.day)} ${format.span(booking)}`}
      footer={
        <>
          {booking.review && !booking.review.hidden ? (
            <Button
              variant="quiet"
              className="mr-auto text-danger hover:text-danger"
              loading={remove.isPending}
              disabled={busy}
              onClick={() => remove.mutate(booking.id, { onSuccess: onClose })}
            >
              {t('mine.review.remove')}
            </Button>
          ) : null}
          <Button variant="quiet" disabled={busy} onClick={onClose}>
            {t('common.actions.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={score < 1 || busy}
            loading={save.isPending}
            onClick={submit}
          >
            {t('common.actions.save')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {booking.review?.hidden ? (
          <p className="text-sm text-warm-ink">{t('mine.review.hidden')}</p>
        ) : null}
        <div>
          <p className="mb-1.5 text-sm font-medium text-ink">{t('mine.review.score')}</p>
          <StarInput
            value={score}
            onChange={setScore}
            label={t('mine.review.score')}
            optionLabel={(n) => t('mine.review.scoreOption', { count: n })}
          />
        </div>
        <Field label={t('mine.review.body')} hint={t('mine.review.bodyHint')}>
          {(control) => (
            <Textarea
              {...control}
              rows={4}
              maxLength={1000}
              value={body}
              placeholder={t('mine.review.bodyPlaceholder')}
              onChange={(e) => setBody(e.target.value)}
            />
          )}
        </Field>
      </form>
    </Modal>
  );
}
