import { renderNotification } from '@rooms/shared';
import type { NotificationOut } from '@rooms/shared/contracts';
import { useFormat } from '../i18n/format.ts';
import { useI18n } from '../i18n/index.ts';
import { Button, LinkButton, cn } from './button.tsx';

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
