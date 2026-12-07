import type { AdminReview } from '@rooms/shared/contracts';
import { useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { useCapabilities } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { errorMessage } from '../../lib/errors.ts';
import { pageParam, useSearchPatch, useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, cn } from '../../ui/button.tsx';
import { ConfirmDialog } from '../../ui/dialog.tsx';
import { Select } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { Stars } from '../../ui/stars.tsx';
import { ReviewPhotos } from '../../ui/review-photos.tsx';
import { Pager } from '../../ui/table.tsx';
import { useAdminReviews, useModerateReview, type Query } from './api.ts';
import { RoomCombobox } from './room-combobox.tsx';

const PAGE_SIZE = 30;
const VISIBILITY = ['shown', 'hidden'] as const;
const MAX_SCORES = ['1', '2', '3', '4'] as const;

export function ReviewsPage() {
  const { t } = useI18n();
  useTitle(t('reviewAdmin.title'));
  const [params, patch] = useSearchPatch();
  const roomParam = params.get('roomId');
  const roomId = roomParam && isId(roomParam) ? roomParam : undefined;
  const visibility = VISIBILITY.find((v) => v === params.get('visibility'));
  const maxScore = MAX_SCORES.find((s) => s === params.get('maxScore'));
  const page = pageParam(params);
  const filtered = Boolean(roomId || visibility || maxScore);
  const [moderating, setModerating] = useState<AdminReview | null>(null);

  const query: Query = {
    page,
    pageSize: PAGE_SIZE,
    ...(roomId ? { roomId } : {}),
    ...(visibility ? { hidden: visibility === 'hidden' ? 'true' : 'false' } : {}),
    ...(maxScore ? { maxScore } : {}),
  };

  return (
    <>
      <PageHeader title={t('reviewAdmin.title')} description={t('reviewAdmin.description')} />
      <Card padded={false}>
        <div className="grid grid-cols-2 gap-3 border-b border-line px-4 py-3 sm:px-5 lg:grid-cols-[minmax(0,1.6fr)_repeat(2,minmax(0,1fr))] lg:items-end">
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted lg:col-span-1">
            {t('admin.common.room')}
            <RoomCombobox value={roomId ?? null} onChange={(id) => patch({ roomId: id })} />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('reviewAdmin.visibility')}
            <Select
              value={visibility ?? ''}
              onChange={(e) => patch({ visibility: e.target.value })}
            >
              <option value="">{t('reviewAdmin.visibilityAll')}</option>
              <option value="shown">{t('reviewAdmin.visibilityShown')}</option>
              <option value="hidden">{t('reviewAdmin.visibilityHidden')}</option>
            </Select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            {t('reviewAdmin.score')}
            <Select value={maxScore ?? ''} onChange={(e) => patch({ maxScore: e.target.value })}>
              <option value="">{t('reviewAdmin.scoreAll')}</option>
              {MAX_SCORES.map((s) => (
                <option key={s} value={s}>
                  {s === '1'
                    ? t('reviewAdmin.scoreOne')
                    : t('reviewAdmin.scoreAtMost', { stars: s })}
                </option>
              ))}
            </Select>
          </label>
        </div>
        {filtered ? (
          <div className="border-b border-line px-4 py-1.5 sm:px-5">
            <Button
              size="sm"
              variant="quiet"
              onClick={() => patch({ roomId: null, visibility: null, maxScore: null })}
            >
              {t('admin.common.clearFilters')}
            </Button>
          </div>
        ) : null}
        <ReviewList
          query={query}
          page={page}
          filtered={filtered}
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
          onModerate={setModerating}
        />
      </Card>
      {moderating ? (
        <ModerateDialog review={moderating} onClose={() => setModerating(null)} />
      ) : null}
    </>
  );
}

function ReviewList({
  query,
  page,
  filtered,
  onPage,
  onModerate,
}: {
  query: Query;
  page: number;
  filtered: boolean;
  onPage: (page: number) => void;
  onModerate: (review: AdminReview) => void;
}) {
  const { t } = useI18n();
  const list = useAdminReviews(query);
  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { items, total } = list.data;
  if (items.length === 0) {
    return <EmptyState title={filtered ? t('reviewAdmin.empty') : t('reviewAdmin.emptyNone')} />;
  }
  return (
    <>
      <ul
        aria-label={t('reviewAdmin.title')}
        className={cn('divide-y divide-line', list.isPlaceholderData && 'opacity-60')}
      >
        {items.map((r) => (
          <ReviewRow key={r.bookingId} review={r} onModerate={() => onModerate(r)} />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={onPage} />
      </div>
    </>
  );
}

function ReviewRow({ review: r, onModerate }: { review: AdminReview; onModerate: () => void }) {
  const { t } = useI18n();
  const format = useFormat();
  const caps = useCapabilities();
  // An edit more than a minute after writing is worth mentioning. `updatedAt` also moves
  // (to just after `moderation.at`) when the review is moderated, so only a change made
  // after the last moderation counts.
  const updated = Date.parse(r.updatedAt);
  const edited =
    updated - Date.parse(r.createdAt) > 60_000 &&
    (!r.moderation || updated - Date.parse(r.moderation.at) > 1000);
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4 sm:px-5">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Stars value={r.score} label={t('reviewAdmin.stars', { stars: r.score })} />
          <Link
            to={`/admin/rooms/${r.room.id}`}
            className="text-sm font-medium text-ink hover:text-brand hover:underline"
          >
            <span className="mr-1.5 font-mono text-xs font-normal text-muted">{r.room.code}</span>
            {format.name(r.room)}
          </Link>
          <span className="text-sm text-muted">{format.session(r)}</span>
          {r.hidden ? <Badge tone="muted">{t('reviewAdmin.hidden')}</Badge> : null}
          {r.noShow ? <Badge tone="warm">{t('reviewAdmin.noShow')}</Badge> : null}
        </p>
        <p
          className={cn(
            'mt-1.5 text-sm break-words whitespace-pre-line',
            r.body ? 'text-ink' : 'text-faint',
            r.hidden && r.body && 'text-muted',
          )}
        >
          {r.body || t('reviewAdmin.noBody')}
        </p>
        <ReviewPhotos photos={r.photos} />
        <p className="mt-1.5 text-xs text-muted">
          {caps.administrator ? (
            <Link to={`/admin/users/${r.reviewer.id}`} className="hover:text-brand hover:underline">
              {r.reviewer.name}
            </Link>
          ) : (
            r.reviewer.name
          )}
          <span className="ml-1 font-mono">{r.reviewer.username}</span>
          {' · '}
          {t('reviewAdmin.createdAt', { time: format.instant(r.createdAt) })}
          {edited
            ? ` · ${t('reviewAdmin.updatedAt', { time: format.instant(r.updatedAt) })}`
            : null}
        </p>
        {r.noShow ? <p className="mt-1 text-xs text-muted">{t('reviewAdmin.noShowHint')}</p> : null}
        {r.moderation ? (
          <p className="mt-1 text-xs text-muted">
            {t(r.hidden ? 'reviewAdmin.hiddenBy' : 'reviewAdmin.shownBy', {
              name: r.moderation.by?.name ?? '—',
              time: format.instant(r.moderation.at),
            })}
            {r.moderation.note ? ` · ${r.moderation.note}` : null}
          </p>
        ) : null}
      </div>
      <Button size="sm" className="self-start" onClick={onModerate}>
        {r.hidden ? t('reviewAdmin.show') : t('reviewAdmin.hide')}
      </Button>
    </li>
  );
}

function ModerateDialog({ review, onClose }: { review: AdminReview; onClose: () => void }) {
  const { t } = useI18n();
  const moderate = useModerateReview();
  const hiding = !review.hidden;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={hiding ? t('reviewAdmin.hideTitle') : t('reviewAdmin.showTitle')}
      description={hiding ? t('reviewAdmin.hideBody') : t('reviewAdmin.showBody')}
      confirmLabel={hiding ? t('reviewAdmin.hide') : t('reviewAdmin.show')}
      variant={hiding ? 'danger' : 'primary'}
      reason={{
        label: t('reviewAdmin.note'),
        required: false,
        placeholder: t('reviewAdmin.notePlaceholder'),
        maxLength: 500,
      }}
      onConfirm={async (note) => {
        try {
          await moderate.mutateAsync({
            bookingId: review.bookingId,
            hidden: hiding,
            note: note || null,
          });
          toast.success(hiding ? t('reviewAdmin.hiddenDone') : t('reviewAdmin.shownDone'));
        } catch (err) {
          toast.error(errorMessage(err));
          throw err;
        }
      }}
    >
      <blockquote className="mb-4 rounded-lg bg-paper px-3 py-2 text-sm break-words whitespace-pre-line text-ink">
        <Stars value={review.score} label={t('reviewAdmin.stars', { stars: review.score })} />
        <span className="mt-1 block">{review.body || t('reviewAdmin.noBody')}</span>
        <ReviewPhotos photos={review.photos} />
      </blockquote>
    </ConfirmDialog>
  );
}
