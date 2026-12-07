import { isValidDay, mondayOf } from '@rooms/shared';
import type { RoomDetail, RoomSummary } from '@rooms/shared/contracts';
import {
  ArrowLeft,
  CalendarRange,
  Clock3,
  Hourglass,
  Link as LinkIcon,
  ListChecks,
  ScanLine,
  ShieldCheck,
  Users,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { NotFound } from '../../app/guards.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { useCampusNow } from '../../lib/now.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button, cn, LinkButton } from '../../ui/button.tsx';
import { Card, Facts, Notice, PageHeader, QueryView } from '../../ui/layout.tsx';
import { CartBar } from '../booking/cart-bar.tsx';
import { useRoom } from './api.ts';
import { RoomContacts, RoomPhotos } from './room-photos.tsx';
import { RoomReviewsCard } from './reviews.tsx';
import { WeekCalendar } from './week-calendar.tsx';

/** Where a link came from: the directory's filters to restore, or the assistant. */
export interface RoomLinkState {
  from?: string;
  via?: 'assistant';
}

/**
 * "Main campus · Library · Floor 3". A floor entered as a bare number gets its unit; one that
 * already reads as a floor ("3F", "B1", "夹层") is shown as entered.
 */
export function useLocationOf(): (
  room: Pick<RoomSummary, 'campus' | 'building' | 'floor'>,
) => string {
  const { t } = useI18n();
  const format = useFormat();
  return (room) =>
    [
      format.name(room.campus),
      format.name(room.building),
      room.floor && /^-?\d+$/.test(room.floor)
        ? t('rooms.room.floor', { floor: room.floor })
        : room.floor,
    ]
      .filter(Boolean)
      .join(' · ');
}

export function RoomPage() {
  const { id = '' } = useParams();
  if (!isId(id)) return <NotFound />;
  return <RoomLoader key={id} id={id} />;
}

function RoomLoader({ id }: { id: string }) {
  const query = useRoom(id);
  return <QueryView query={query}>{(room) => <RoomView room={room} />}</QueryView>;
}

function RoomView({ room }: { room: RoomDetail }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const now = useCampusNow();
  const locate = useLocationOf();
  const name = format.name(room);
  useTitle(name);

  const linkState = location.state as RoomLinkState | null;
  const thisWeek = mondayOf(now.day);
  const asked = params.get('week');
  const week = asked && isValidDay(asked) ? mondayOf(asked) : thisWeek;
  const setWeek = (monday: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (monday === thisWeek) next.delete('week');
        else next.set('week', monday);
        return next;
      },
      { replace: true, state: linkState },
    );

  const from = linkState?.from ?? '';
  const description = (locale === 'en' && room.descriptionEn) || room.description;
  const photos = room.photo ? [room.photo, ...room.gallery] : room.gallery;
  const hasPhotos = photos.length > 0;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast.success(t('common.actions.copied'));
    } catch {
      toast.error(t('common.states.unknownError'));
    }
  };

  return (
    <>
      <PageHeader
        back={
          <Link
            to={linkState?.via === 'assistant' ? '/assistant' : { pathname: '/', search: from }}
            className="mb-2 inline-flex items-center gap-1 text-sm text-muted hover:text-brand"
          >
            <ArrowLeft className="size-4" aria-hidden />
            {linkState?.via === 'assistant' ? t('common.shell.assistant') : t('rooms.room.back')}
          </Link>
        }
        title={
          <>
            <span className="mr-2 font-mono text-base font-normal text-muted">{room.code}</span>
            {name}
          </>
        }
        description={locate(room)}
        actions={
          <>
            <Button
              size="sm"
              variant="quiet"
              icon={<LinkIcon className="size-4" aria-hidden />}
              onClick={() => void copyLink()}
            >
              {t('rooms.room.share')}
            </Button>
            {room.canManage ? (
              <LinkButton size="sm" to={`/admin/approvals?roomId=${room.id}`}>
                {t('rooms.room.manage')}
              </LinkButton>
            ) : null}
            {room.canEdit ? (
              <LinkButton size="sm" to={`/admin/rooms/${room.id}`}>
                {t('rooms.room.edit')}
              </LinkButton>
            ) : null}
          </>
        }
      />

      {!room.enabled ? (
        <Notice tone="warm" className="mb-5">
          {t('rooms.room.disabled')}
        </Notice>
      ) : null}

      <div
        className={cn(
          'mb-5 grid gap-5 lg:items-start',
          hasPhotos && 'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]',
        )}
      >
        {hasPhotos ? <RoomPhotos photos={photos} name={name} /> : null}
        <Card>
          <div className={cn('grid gap-5', !hasPhotos && 'lg:grid-cols-2 lg:gap-8')}>
            <Facts
              items={[
                [t('rooms.room.location'), locate(room)],
                [t('rooms.room.department'), format.name(room.department)],
                [t('rooms.room.capacity'), t('common.units.people', { count: room.capacity })],
                ...(room.tags.length > 0
                  ? ([
                      [
                        t('rooms.room.tags'),
                        <span key="tags" className="flex flex-wrap gap-1.5">
                          {room.tags.map((tag) => (
                            <Badge key={tag.id}>{format.name(tag)}</Badge>
                          ))}
                        </span>,
                      ],
                    ] as [ReactNode, ReactNode][])
                  : []),
              ]}
            />
            <div>
              <h2 className="text-sm font-semibold text-ink">{t('rooms.room.rules')}</h2>
              <RuleList room={room} />
            </div>
          </div>
          {description ? (
            <p className="mt-5 border-t border-line pt-4 text-sm leading-relaxed break-words whitespace-pre-line text-ink">
              {description}
            </p>
          ) : null}
          <RoomContacts contacts={room.contacts} />
        </Card>
      </div>

      <Card
        title={t('rooms.calendar.title')}
        description={room.enabled ? t('rooms.calendar.hint') : t('rooms.calendar.notBookable')}
        className="mb-5"
      >
        <WeekCalendar
          room={room}
          week={week}
          onWeek={setWeek}
          selectable={room.enabled}
          manages={room.canManage}
        />
      </Card>

      <RoomReviewsCard roomId={room.id} />
      <CartBar />
    </>
  );
}

/** The booking and check-in rules of a room, in words. */
export function RuleList({ room }: { room: Pick<RoomDetail, 'rules' | 'checkin' | 'department'> }) {
  const { t } = useI18n();
  const format = useFormat();
  const { rules, checkin } = room;
  const items: [ReactNode, string][] = [
    [
      <ShieldCheck key="i" className="size-4" aria-hidden />,
      rules.approvalMode === 'auto' ? t('rooms.room.approvalAuto') : t('rooms.room.approvalManual'),
    ],
  ];
  if (rules.maxAdvanceDays !== null) {
    items.push([
      <CalendarRange key="i" className="size-4" aria-hidden />,
      t('rooms.room.maxAdvance', { days: rules.maxAdvanceDays }),
    ]);
  }
  if (rules.minLeadMinutes !== null) {
    items.push([
      <Clock3 key="i" className="size-4" aria-hidden />,
      t('rooms.room.minLead', { minutes: rules.minLeadMinutes }),
    ]);
  }
  if (rules.maxDurationMinutes !== null) {
    items.push([
      <Hourglass key="i" className="size-4" aria-hidden />,
      t('rooms.room.maxDuration', { minutes: rules.maxDurationMinutes }),
    ]);
  }
  if (rules.maxActiveBookings !== null) {
    items.push([
      <ListChecks key="i" className="size-4" aria-hidden />,
      t('rooms.room.maxActive', { count: rules.maxActiveBookings }),
    ]);
  }
  if (rules.departmentOnly) {
    items.push([
      <Users key="i" className="size-4" aria-hidden />,
      t('rooms.room.departmentOnly', { department: format.name(room.department) }),
    ]);
  }
  items.push([
    <ScanLine key="i" className="size-4" aria-hidden />,
    checkin.mode === 'app'
      ? t('rooms.room.checkinApp', { before: checkin.openBefore, after: checkin.closeAfter })
      : checkin.mode === 'qr'
        ? t('rooms.room.checkinQr', { before: checkin.openBefore, after: checkin.closeAfter })
        : t('rooms.room.checkinNone'),
  ]);
  return (
    <ul className="mt-2 flex flex-col gap-1.5">
      {items.map(([icon, text]) => (
        <li key={text} className="flex items-start gap-2 text-sm text-ink">
          <span className="mt-0.5 shrink-0 text-brand">{icon}</span>
          <span>{text}</span>
        </li>
      ))}
    </ul>
  );
}
