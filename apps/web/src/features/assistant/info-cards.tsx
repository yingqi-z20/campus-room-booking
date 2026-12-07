import { mondayOf } from '@rooms/shared';
import type {
  AssistantFacts,
  AssistantInfoQuery,
  AssistantInfoRoom,
  AssistantRequest,
} from '@rooms/shared/contracts';
import { Link } from 'react-router';
import { serverNowMs } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { toQuery } from '../../lib/base.ts';
import { useCampusNow } from '../../lib/now.ts';
import { AttendanceBadge, StatusBadge } from '../../ui/badge.tsx';
import { Button } from '../../ui/button.tsx';
import { Card } from '../../ui/layout.tsx';
import { NotificationRow } from '../../ui/notification-row.tsx';
import { Rating } from '../../ui/stars.tsx';
import { checkinView } from '../mine/checkin.ts';
import { RuleList, useLocationOf } from '../rooms/room-page.tsx';
import { RoomContacts, RoomPhotos } from '../rooms/room-photos.tsx';

type RoomFacts = Extract<AssistantFacts, { topic: 'rooms' }>;
type Booking = Extract<AssistantFacts, { topic: 'bookings' }>['items'][number];
const linkClass = 'font-medium text-brand hover:underline';

function DirectoryLink({
  filters,
  term,
  label,
}: {
  filters: RoomFacts['directoryFilters'];
  term?: string;
  label?: string;
}) {
  const { t } = useI18n();
  const search = toQuery({
    q: term,
    matchResource: term,
    campus: filters?.campusId,
    building: filters?.buildingId,
    department: filters?.departmentId,
    tags: filters?.tagIds,
    seats: filters?.minCapacity,
    minRating: filters?.minRating,
    sort: filters?.minRating === undefined ? undefined : 'ratingDesc',
  });
  return (
    <Link className={linkClass} to={{ pathname: '/', search }}>
      {label ?? t('assistant.info.filterDirectory')}
    </Link>
  );
}

function ChoiceButton({
  label,
  busy,
  onClick,
}: {
  label: string;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      className="h-auto min-h-8 max-w-full py-1 text-start"
      disabled={busy}
      onClick={onClick}
    >
      <span className="min-w-0 wrap-anywhere whitespace-normal">{label}</span>
    </Button>
  );
}

function LocationChoices({
  location,
  busy,
  onChoose,
}: {
  location: NonNullable<RoomFacts['location']>;
  busy: boolean;
  onChoose: (code: string) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const { field, term, matches, hasMore } = location;
  const params = { field: t(`rooms.directory.${field}`), term };
  if (!matches.length) return <p>{t('assistant.info.unknownLocation', params)}</p>;
  return (
    <div className="space-y-2">
      <p>{t('assistant.info.chooseLocation', params)}</p>
      {hasMore && <p>{t('assistant.info.moreLocations', { count: matches.length })}</p>}
      <div className="flex flex-wrap gap-2">
        {matches.map((m) => (
          <ChoiceButton
            key={m.id}
            busy={busy}
            label={[m.campus && format.name(m.campus), format.name(m), m.code]
              .filter(Boolean)
              .join(' · ')}
            onClick={() => onChoose(m.code)}
          />
        ))}
      </div>
    </div>
  );
}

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
    <article className="space-y-2">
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

function BookingCheckin({ booking }: { booking: Booking }) {
  const { t } = useI18n();
  const format = useFormat();
  useCampusNow(); // Re-evaluate at the same campus-minute changes as My bookings.
  const view = checkinView(booking, serverNowMs());
  const { mode, opensAt, closesAt, attendance, checkedInAt } = booking.checkin;
  if (mode === 'none') return <p>{t('assistant.info.checkin_none')}</p>;
  const method = t(mode === 'app' ? 'roomAdmin.badges.checkinApp' : 'roomAdmin.badges.checkinQr');
  return (
    <>
      <p>
        {view === 'open-app' || view === 'open-qr' ? t(`assistant.info.checkin_${mode}`) : method}
        {opensAt && closesAt && ` · ${format.instant(opensAt)} – ${format.instant(closesAt)}`}
      </p>
      {view === 'closed' && <p>{t('assistant.info.checkinClosed')}</p>}
      {attendance === 'checked_in' && checkedInAt && (
        <p>{t('mine.checkin.at', { time: format.instant(checkedInAt) })}</p>
      )}
    </>
  );
}

export function InfoCards({
  facts,
  query,
  onLookup,
  busy,
}: {
  facts: AssistantFacts;
  query: AssistantInfoQuery;
  onLookup: (message: string, lookup: Pick<AssistantRequest, 'roomInfo' | 'bookingInfo'>) => void;
  busy: boolean;
}) {
  const { t, tr } = useI18n();
  const format = useFormat();
  let content;
  switch (facts.topic) {
    case 'rooms': {
      const location = facts.location;
      content = (
        <>
          {location && query.topic === 'rooms' && (
            <LocationChoices
              location={location}
              busy={busy}
              onChoose={(code) =>
                onLookup(t('assistant.info.choose', { code }), {
                  roomInfo: { ...query, [location.field]: code },
                })
              }
            />
          )}
          {facts.items.map((room) => (
            <ResourceFacts key={room.id} room={room} sections={facts.sections} />
          ))}
          {facts.hasMore && (
            <div className="space-y-1">
              <p>{t('assistant.info.moreRooms', { count: facts.items.length })}</p>
              {facts.directoryFilters?.terms?.length ? (
                facts.directoryFilters.terms.map((term) => (
                  <p key={term}>
                    <DirectoryLink
                      filters={facts.directoryFilters}
                      term={term}
                      label={t('assistant.info.directoryForTerm', { term })}
                    />
                  </p>
                ))
              ) : (
                <DirectoryLink filters={facts.directoryFilters} />
              )}
            </div>
          )}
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
                  <ChoiceButton
                    key={r.id}
                    label={`${r.code} · ${format.name(r)}`}
                    busy={busy}
                    onClick={() => {
                      if (query.topic !== 'rooms') return;
                      const resources = query.resources.map((value) =>
                        value === term ? r.code : value,
                      );
                      onLookup(t('assistant.info.choose', { code: r.code }), {
                        roomInfo: { ...query, resources },
                      });
                    }}
                  />
                ))}
              </div>
              {hasMore && <DirectoryLink filters={facts.directoryFilters} term={term} />}
            </div>
          ))}
        </>
      );
      break;
    }
    case 'bookings': {
      const term = facts.broaderName;
      content = (
        <>
          {facts.items.length ? (
            <p>{t('assistant.info.bookingPage', { total: facts.total, page: facts.page })}</p>
          ) : (
            <p>{t('mine.list.emptyFiltered')}</p>
          )}
          {term && query.topic === 'bookings' && (
            <ChoiceButton
              label={t('assistant.info.broaderName', { term })}
              busy={busy}
              onClick={() =>
                onLookup(t('assistant.info.broaderName', { term }), {
                  bookingInfo: {
                    resourceNameContains: term,
                    when: query.when,
                    status: query.status,
                    from: query.from,
                    to: query.to,
                  },
                })
              }
            />
          )}
          {facts.items.map((b) => (
            <article key={b.id} className="space-y-1">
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
              {b.status === 'approved' && <BookingCheckin booking={b} />}
            </article>
          ))}
          <Link className={linkClass} to="/me/bookings?when=all">
            {t('mine.page.title')}
          </Link>
        </>
      );
      break;
    }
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
          {facts.allTime && <p>{t('assistant.info.attendanceTotals', facts.allTime)}</p>}
          <p>
            {t('assistant.info.attendanceShown', {
              strikes: facts.strikes.length,
              restrictions: facts.restrictions.length,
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
      <div className="space-y-3 text-sm wrap-anywhere text-ink">{content}</div>
    </Card>
  );
}
