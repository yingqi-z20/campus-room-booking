import { MessageSquareText } from 'lucide-react';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button } from '../../ui/button.tsx';
import { Card, EmptyState, ErrorState, Loading } from '../../ui/layout.tsx';
import { Stars } from '../../ui/stars.tsx';
import { ReviewPhotos } from '../../ui/review-photos.tsx';
import { useRoomReviews } from './api.ts';

const oneDecimal = (n: number) => Math.round(n * 10) / 10;

/** A room's anonymous reviews: average, spread of scores and the latest comments. */
export function RoomReviewsCard({ roomId }: { roomId: string }) {
  const { t } = useI18n();
  const format = useFormat();
  const query = useRoomReviews(roomId);

  let content;
  if (query.data) {
    const head = query.data.pages[0];
    const items = query.data.pages.flatMap((p) => p.items);
    if (!head || head.count === 0 || head.average === null) {
      content = (
        <EmptyState
          title={t('rooms.reviews.empty')}
          icon={<MessageSquareText className="size-8" aria-hidden />}
          className="py-6"
        />
      );
    } else {
      const average = oneDecimal(head.average);
      content = (
        <div className="grid gap-6 md:grid-cols-[13rem_minmax(0,1fr)]">
          <div>
            <p className="text-4xl font-semibold text-ink tabular-nums">{format.number(average)}</p>
            <div className="mt-1">
              <Stars
                value={average}
                size="md"
                label={t('rooms.reviews.average', { score: format.number(average) })}
              />
            </div>
            <p className="mt-1 text-sm text-muted">
              {t('rooms.reviews.count', { count: head.count })}
            </p>
            <ul className="mt-4 flex flex-col gap-1">
              {[5, 4, 3, 2, 1].map((stars) => {
                const n = head.histogram[stars - 1] ?? 0;
                return (
                  <li key={stars} className="flex items-center gap-2 text-xs text-muted">
                    <span className="sr-only">
                      {t('rooms.reviews.histogram', { stars, count: n })}
                    </span>
                    <span className="w-7 tabular-nums" aria-hidden>
                      {stars} ★
                    </span>
                    <span
                      className="h-1.5 flex-1 overflow-hidden rounded-full bg-paper ring-1 ring-line"
                      aria-hidden
                    >
                      <span
                        className="block h-full rounded-full bg-warm"
                        style={{ width: `${(n / head.count) * 100}%` }}
                      />
                    </span>
                    <span className="w-6 text-right tabular-nums" aria-hidden>
                      {n}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
          <div className="min-w-0">
            <ul className="divide-y divide-line">
              {items.map((review, i) => (
                <li key={`${review.createdAt}-${i}`} className="py-3 first:pt-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Stars
                      value={review.score}
                      label={t('rooms.reviews.stars', { count: review.score })}
                    />
                    <span className="text-xs text-muted">
                      {format.instantDay(review.createdAt)}
                    </span>
                    {review.mine ? <Badge tone="brand">{t('rooms.reviews.mine')}</Badge> : null}
                  </div>
                  {review.body ? (
                    <p className="mt-1.5 text-sm leading-relaxed break-words whitespace-pre-line text-ink">
                      {review.body}
                    </p>
                  ) : null}
                  <ReviewPhotos photos={review.photos} />
                </li>
              ))}
            </ul>
            {query.hasNextPage ? (
              <Button
                variant="ghost"
                size="sm"
                className="mt-2"
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {t('common.pager.loadMore')}
              </Button>
            ) : null}
          </div>
        </div>
      );
    }
  } else if (query.isError) {
    content = <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  } else {
    content = <Loading />;
  }

  return <Card title={t('rooms.reviews.title')}>{content}</Card>;
}
