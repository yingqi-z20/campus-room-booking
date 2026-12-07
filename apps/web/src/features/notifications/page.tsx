import { CheckCheck } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { Button } from '../../ui/button.tsx';
import { Checkbox } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { NotificationRow } from '../../ui/notification-row.tsx';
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
