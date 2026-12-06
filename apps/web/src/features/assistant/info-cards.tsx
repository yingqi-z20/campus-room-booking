import { mondayOf } from '@rooms/shared';
import type { AssistantFacts, AssistantInfoRoom } from '@rooms/shared/contracts';
import { Link } from 'react-router';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { AttendanceBadge, StatusBadge } from '../../ui/badge.tsx';
import { Button } from '../../ui/button.tsx';
import { Card } from '../../ui/layout.tsx';
import { Rating } from '../../ui/stars.tsx';
import { NotificationRow } from '../notifications/page.tsx';
import { RuleList, useLocationOf } from '../rooms/room-page.tsx';
import { RoomContacts, RoomPhotos } from '../rooms/room-photos.tsx';

type RoomFacts = Extract<AssistantFacts, { topic: 'rooms' }>;
const linkClass = 'font-medium text-brand hover:underline';

function ResourceFacts({
  room,
  sections,
}: {
  room: AssistantInfoRoom;
  sections: RoomFacts['sections'];
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const locate = useLocationOf();
  const name = format.name(room);
  return (
    <article className="space-y-2 break-words">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3>
          <Link
            className={linkClass}
            to={{
              pathname: `/room/${room.id}`,
              search: room.calendar?.[0] ? `?week=${mondayOf(room.calendar[0].day)}` : '',
            }}
            state={{ via: 'assistant' }}
          >
            {room.code} · {name}
          </Link>
        </h3>
        <Rating rating={room.rating} />
      </div>
      {sections.includes('details') && (
        <>
          <p>
            {[
              locate(room),
              format.name(room.department),
              t('rooms.card.capacity', { count: room.capacity }),
            ].join(' · ')}
          </p>
          {room.tags.length > 0 && <p>{format.list(room.tags.map(format.name))}</p>}
          <p className="whitespace-pre-line">
            {(locale === 'en' && room.descriptionEn) || room.description}
          </p>
        </>
      )}
      {sections.includes('rules') && <RuleList room={room} />}
      {room.reviews && room.rating.count > 0 && (
        <>
          <p>
            {room.reviews.histogram
              .map((count, i) => t('rooms.reviews.histogram', { stars: i + 1, count }))
              .join(' · ')}
          </p>
          <ul className="space-y-1">
            {room.reviews.items.map((r, i) => (
              <li key={i}>
                {t('rooms.reviews.stars', { count: r.score })} · {format.instantDay(r.createdAt)}{' '}
                {r.body}
              </li>
            ))}
          </ul>
        </>
      )}
      {room.calendar?.map((d) => (
        <div key={d.day} className="space-y-1">
          <p className="font-medium">
            {format.day(d.day)} {d.exception && t('rooms.calendar.exception')}
          </p>
          <p>
            {d.slots.length
              ? t('assistant.info.openTimes', { times: d.slots.map(format.span).join(' / ') })
              : t('rooms.calendar.closed')}
          </p>
          {d.note && <p>{d.note}</p>}
          {d.bookings.map((b, i) => (
            <p key={i}>
              {format.span(b)} · {t(`rooms.calendar.${b.status}`)}
            </p>
          ))}
        </div>
      ))}
      {room.contacts &&
        (room.contacts.length ? (
          <RoomContacts contacts={room.contacts} />
        ) : (
          <p>{t('rooms.room.noContact')}</p>
        ))}
      {room.photos &&
        (room.photos.length ? (
          <RoomPhotos photos={room.photos} name={name} />
        ) : (
          <p>{t('assistant.info.noPhotos')}</p>
        ))}
    </article>
  );
}

export function InfoCards({
  facts,
  onChoose,
  busy,
}: {
  facts: AssistantFacts;
  onChoose: (term: string, code: string) => void;
  busy: boolean;
}) {
  const { t, tr } = useI18n();
  const format = useFormat();
  let content;
  switch (facts.topic) {
    case 'rooms':
      content = (
        <>
          {facts.items.map((room) => (
            <ResourceFacts key={room.id} room={room} sections={facts.sections} />
          ))}
          {facts.choices.map(({ term, matches, hasMore }) => (
            <div key={term} className="space-y-2">
              <p>
                {hasMore
                  ? t('assistant.info.firstMatches', { term, count: matches.length })
                  : matches.length
                    ? t('assistant.info.whichRoom', { term })
                    : t('rooms.directory.empty')}
                {!matches.length && term ? ` · ${term}` : ''}
              </p>
              <div className="flex flex-wrap gap-2">
                {matches.map((r) => (
                  <Button
                    key={r.id}
                    size="sm"
                    disabled={busy}
                    onClick={() => onChoose(term, r.code)}
                  >
                    {r.code} · {format.name(r)}
                  </Button>
                ))}
              </div>
              {hasMore && (
                <Link
                  className={linkClass}
                  to={{ pathname: '/', search: new URLSearchParams({ q: term }).toString() }}
                >
                  {t('assistant.info.filterDirectory')}
                </Link>
              )}
            </div>
          ))}
        </>
      );
      break;
    case 'bookings':
      content = (
        <>
          {facts.items.length ? (
            <p>{t('assistant.info.bookingPage', { total: facts.total, page: facts.page })}</p>
          ) : (
            <p>{t('mine.list.emptyFiltered')}</p>
          )}
          {facts.items.map((b) => (
            <article key={b.id} className="space-y-1 break-words">
              <p className="flex flex-wrap items-baseline gap-2">
                <Link className={linkClass} to={`/room/${b.room.id}`} state={{ via: 'assistant' }}>
                  {b.room.code} · {format.name(b.room)}
                </Link>
                <StatusBadge status={b.status} />
                {b.status === 'approved' && b.checkin.attendance && (
                  <AttendanceBadge attendance={b.checkin.attendance} />
                )}
              </p>
              <p>{format.session(b)}</p>
              <p>
                {t('mine.list.purpose', {
                  purpose: b.purpose,
                  people: t('common.units.people', { count: b.attendees }),
                })}
              </p>
              {b.outcome.reason && <p>{tr(`outcomes.${b.outcome.reason}`)}</p>}
              {b.outcome.note && <p>{b.outcome.note}</p>}
              {b.status === 'approved' && (
                <p>
                  {t(`assistant.info.checkin_${b.checkin.mode}`)}
                  {b.checkin.opensAt &&
                    b.checkin.closesAt &&
                    ` · ${format.instant(b.checkin.opensAt)} – ${format.instant(b.checkin.closesAt)}`}
                </p>
              )}
              {b.status === 'approved' && b.checkin.checkedInAt && (
                <p>{t('mine.checkin.at', { time: format.instant(b.checkin.checkedInAt) })}</p>
              )}
            </article>
          ))}
          <Link className={linkClass} to="/me/bookings?when=all">
            {t('mine.page.title')}
          </Link>
        </>
      );
      break;
    case 'attendance':
      content = (
        <>
          <p>
            {facts.restrictedUntil
              ? t('assistant.info.restrictedUntil', { time: format.instant(facts.restrictedUntil) })
              : t('assistant.info.unrestricted')}
          </p>
          <p>
            {t('mine.attendance.counting', {
              count: facts.counting,
              days: facts.policy.windowDays,
              threshold: facts.policy.threshold,
              restrict: facts.policy.restrictDays,
            })}
          </p>
          {facts.restrictions.map((r, i) => (
            <p key={i}>
              {tr(`restrictionReasons.${r.source}`)} · {format.instant(r.startsAt)} –{' '}
              {format.instant(r.endsAt)} ·{' '}
              {t(r.active ? 'assistant.info.active' : 'assistant.info.ended')} {r.note}
              {r.lifted && (
                <>
                  {' '}
                  · {t('assistant.info.liftedAt', { time: format.instant(r.lifted.at) })}{' '}
                  {r.lifted.note}
                </>
              )}
            </p>
          ))}
          {facts.strikes.map((s) => (
            <p key={s.bookingId}>
              {format.name(s.room)} · {format.session(s)} ·{' '}
              {s.voided ? tr('restrictionReasons.strike_voided') : tr('attendance.no_show')}
            </p>
          ))}
          <Link className={linkClass} to="/me/bookings?when=past">
            {t('mine.page.title')}
          </Link>
        </>
      );
      break;
    case 'notifications':
      content = (
        <>
          <p>{t('common.shell.unread', { count: facts.unread })}</p>
          {facts.items.length ? (
            <ul className="divide-y divide-line">
              {facts.items.map((n) => (
                <NotificationRow key={n.id} notification={n} />
              ))}
            </ul>
          ) : (
            <p>{t('notifications.empty')}</p>
          )}
          <Link className={linkClass} to="/notifications">
            {t('notifications.title')}
          </Link>
        </>
      );
      break;
  }
  return (
    <Card title={t(`assistant.info.${facts.topic}`)}>
      <div className="space-y-3 text-sm text-ink">{content}</div>
    </Card>
  );
}
