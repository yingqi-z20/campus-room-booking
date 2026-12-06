import { renderNotification } from '@rooms/shared';
import type { NotificationOut } from '@rooms/shared/contracts';
import { CheckCheck } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useFormat } from '../../i18n/format.ts';
import { Button, LinkButton, cn } from '../../ui/button.tsx';
import { Checkbox } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { useMarkRead, useNotifications, useUnreadCount } from './api.ts';

export function NotificationsPage() {
  const { t } = useI18n();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const list = useNotifications(unreadOnly);
  const unread = useUnreadCount().data ?? 0;
  const markRead = useMarkRead();
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader
        title={t('notifications.title')}
        description={t('notifications.description')}
        actions={
          <Button
            icon={<CheckCheck className="size-4" aria-hidden />}
            disabled={unread === 0}
            loading={markRead.isPending}
            onClick={() => markRead.mutate({ all: true })}
          >
            {t('notifications.markAllRead')}
          </Button>
        }
      />
      <Card padded={false}>
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <Checkbox
            checked={unreadOnly}
            onChange={setUnreadOnly}
            label={t('notifications.unreadOnly')}
          />
          <span className="text-sm text-muted">
            {unread > 0 ? t('common.shell.unread', { count: unread }) : t('notifications.allRead')}
          </span>
        </div>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState
            title={unreadOnly ? t('notifications.emptyUnread') : t('notifications.empty')}
          />
        ) : (
          <ul className="divide-y divide-line">
            {items.map((n) => (
              <NotificationRow
                key={n.id}
                notification={n}
                onRead={() => markRead.mutate({ ids: [n.id] })}
              />
            ))}
          </ul>
        )}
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
      </Card>
    </>
  );
}

export function NotificationRow({
  notification,
  onRead,
}: {
  notification: NotificationOut;
  onRead?: () => void;
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const text = renderNotification(notification.type, notification.payload, locale, format.tz);
  const unread = notification.readAt === null;
  const isBookingNews = notification.type !== 'approval_requested';
  return (
    <li className={cn('flex gap-3 px-4 py-3.5', unread && 'bg-pale/50')}>
      <span
        aria-hidden
        className={cn('mt-1.5 size-2 shrink-0 rounded-full', unread ? 'bg-warm' : 'bg-transparent')}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="font-medium text-ink">
            {unread ? <span className="sr-only">{`${t('notifications.unread')} · `}</span> : null}
            {text.title}
          </p>
          <time className="text-xs text-muted" dateTime={notification.createdAt}>
            {format.instant(notification.createdAt)}
          </time>
        </div>
        <p className="mt-0.5 text-sm text-ink">{text.body}</p>
        {text.reason ? (
          <p className="mt-1 text-sm text-muted">
            {t('notifications.reason', { reason: text.reason })}
          </p>
        ) : null}
        {text.note ? (
          <p className="mt-1 text-sm break-words text-muted">
            {t('notifications.note', { note: text.note })}
          </p>
        ) : null}
        {text.sessions.length > 0 ? (
          <ul className="mt-2 space-y-0.5 text-sm text-muted">
            {text.sessions.map((s, i) => (
              <li key={i}>· {s}</li>
            ))}
            {text.more > 0 ? <li>{t('notifications.more', { count: text.more })}</li> : null}
          </ul>
        ) : null}
        <div className="mt-2 flex flex-wrap gap-2">
          <LinkButton
            size="sm"
            variant="ghost"
            to={isBookingNews ? '/me/bookings' : '/admin/approvals'}
          >
            {isBookingNews ? t('notifications.view') : t('notifications.viewApprovals')}
          </LinkButton>
          {unread && onRead ? (
            <Button size="sm" variant="quiet" onClick={onRead}>
              {t('notifications.markRead')}
            </Button>
          ) : null}
        </div>
      </div>
    </li>
  );
}
