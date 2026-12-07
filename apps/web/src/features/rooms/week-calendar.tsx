import {
  addDays,
  formatSpan,
  isValidDay,
  mondayOf,
  overlaps,
  slotLabel,
  type Span,
} from '@rooms/shared';
import type { CalendarBooking, CalendarDay } from '@rooms/shared/contracts';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { useId, type CSSProperties } from 'react';
import { toast } from 'sonner';
import { useFormat, type Format } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useDraft } from '../../lib/hooks.ts';
import { useCampusNow, type CampusNow } from '../../lib/now.ts';
import { Button, cn, IconButton } from '../../ui/button.tsx';
import { Switch } from '../../ui/field.tsx';
import { QueryView } from '../../ui/layout.tsx';
import { CART_LIMIT, coveringRow, toggleSlot, useCart, type CartRoom } from '../booking/cart.ts';
import { useCalendar } from './api.ts';
import {
  bookingDetails,
  setCalendarDetails,
  useCalendarDetails,
  type BookingDetail,
} from './calendar-details.ts';
import { dayItems, overlapGroups, rowsOf, timeLines, type DayItem } from './calendar-layout.ts';

/** What a slot shows: taken by others, booked or requested by me, open, or over. */
export type SlotState = 'taken' | 'mine' | 'blocked' | 'past' | 'requested' | 'pending' | 'free';

const STATE_TEXT = {
  taken: 'rooms.calendar.approved',
  mine: 'rooms.calendar.approvedMine',
  blocked: 'rooms.calendar.blocked',
  past: 'rooms.calendar.past',
  requested: 'rooms.calendar.pendingMine',
  pending: 'rooms.calendar.pending',
  free: 'rooms.calendar.free',
} as const;

/** The same classes colour the slots and the legend, so they cannot drift apart. */
const TONE: Record<SlotState | 'selected', string> = {
  free: 'border-line-strong bg-surface text-ink',
  pending: 'border-warm/50 bg-warm-soft text-warm-ink',
  requested: 'border-info/30 bg-info-soft text-info',
  mine: 'border-brand/40 bg-pale text-brand-deep',
  taken: 'hatch border-line bg-paper text-muted',
  blocked: 'border-line bg-surface text-muted',
  past: 'border-line bg-paper text-faint',
  selected: 'border-brand bg-brand text-on-brand',
};

const HOVER: Partial<Record<SlotState | 'selected', string>> = {
  free: 'hover:border-brand hover:bg-pale',
  pending: 'hover:border-warm',
  selected: 'hover:bg-brand-deep',
};

function bookingState(bookings: readonly CalendarBooking[]): SlotState {
  const approved = bookings.filter((b) => b.status === 'approved');
  if (approved.length > 0) return approved.some((b) => b.mine) ? 'mine' : 'taken';
  if (bookings.some((b) => b.mine)) return 'requested';
  return bookings.length > 0 ? 'pending' : 'free';
}

export function slotState(
  day: string,
  span: Span,
  bookings: readonly CalendarBooking[],
  now: CampusNow,
  conflicts: readonly CalendarBooking[] = [],
): SlotState {
  const state = bookingState(bookings.filter((b) => overlaps(b, span)));
  if (state === 'taken' || state === 'mine') return state;
  if (conflicts.some((b) => b.status === 'approved')) return 'blocked';
  if (day < now.day || (day === now.day && span.start <= now.minute)) return 'past';
  if (state === 'requested') return state;
  if (conflicts.some((b) => b.mine)) return 'blocked';
  return conflicts.length > 0 ? 'pending' : state;
}

const canPick = (state: SlotState) => state === 'free' || state === 'pending';

/** Applicants and purposes as a tooltip, for managers of the room (others get no names). */
function who(bookings: readonly CalendarBooking[], span: Span, t: ReturnType<typeof useI18n>['t']) {
  return bookings
    .filter((b) => overlaps(b, span) && b.applicant)
    .map((b) =>
      [
        t('rooms.calendar.applicant', { name: `${b.applicant?.name} (${b.applicant?.username})` }),
        b.purpose,
      ]
        .filter(Boolean)
        .join(' · '),
    )
    .join('\n');
}

export interface WeekCalendarProps {
  room: CartRoom;
  /** Monday of the week shown. */
  week: string;
  onWeek: (monday: string) => void;
  /** Slots can be picked into the booking list. */
  selectable: boolean;
  /** The viewer manages the room, so the server tells them about everyone's bookings. */
  manages: boolean;
}

/** One room's week: open slots per day, what is taken or requested, and what I have picked. */
export function WeekCalendar({ room, week, onWeek, selectable, manages }: WeekCalendarProps) {
  const { t } = useI18n();
  const format = useFormat();
  const now = useCampusNow();
  const query = useCalendar(room.id, week);
  const detailed = useCalendarDetails();
  const thisWeek = mondayOf(now.day);

  const pick = (day: string, span: Span) => {
    if (!toggleSlot(room, day, span).ok)
      toast.error(t('rooms.calendar.full', { limit: CART_LIMIT }));
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WeekStepper week={week} thisWeek={thisWeek} onWeek={onWeek} format={format} />
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Legend selectable={selectable} />
          <Switch
            checked={detailed}
            onChange={setCalendarDetails}
            label={t('rooms.calendar.details')}
          />
        </div>
      </div>
      {detailed && !manages ? (
        <p className="text-xs text-muted">{t('rooms.calendar.detailsOwnOnly')}</p>
      ) : null}
      <QueryView query={query}>
        {(data) => {
          const items = data.days.map(dayItems);
          const lines = timeLines(items);
          return (
            // Wide screens: the seven days share one set of rows, a heading and then one row
            // between each two times at which anything starts or ends (see calendar-layout.ts),
            // so a time is at the same height in every day whatever the days' slots are, and a
            // row grows for all of them when one day has more to say. Narrower screens stack
            // the days, each with its slots side by side.
            <div
              className={cn(
                'grid grid-cols-1 gap-2 transition-opacity sm:grid-cols-2',
                'lg:grid-cols-7 lg:grid-rows-[auto_repeat(var(--rows),auto)] lg:gap-y-1.5',
                query.isPlaceholderData && 'opacity-60',
              )}
              style={{ '--rows': Math.max(1, lines.length - 1) } as CSSProperties}
              aria-busy={query.isPlaceholderData}
            >
              {data.days.map((day, i) => (
                <DayColumn
                  key={day.day}
                  day={day}
                  items={items[i] ?? []}
                  lines={lines}
                  room={room}
                  now={now}
                  selectable={selectable}
                  detailed={detailed}
                  onPick={pick}
                />
              ))}
            </div>
          );
        }}
      </QueryView>
    </div>
  );
}

function WeekStepper({
  week,
  thisWeek,
  onWeek,
  format,
}: {
  week: string;
  thisWeek: string;
  onWeek: (monday: string) => void;
  format: Format;
}) {
  const { t } = useI18n();
  const jumpId = useId();
  // The date is typed here and jumps to its week after a pause (see useDraft); the field
  // keeps the day typed rather than turning into the week's Monday under the cursor.
  const weekOf = (day: string) => (isValidDay(day) ? mondayOf(day) : day);
  const jump = useDraft(
    week,
    (day) => {
      if (isValidDay(day)) onWeek(mondayOf(day));
    },
    { echo: weekOf },
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <IconButton
        label={t('common.time.previousWeek')}
        icon={<ChevronLeft className="size-4" aria-hidden />}
        variant="secondary"
        onClick={() => onWeek(addDays(week, -7))}
      />
      <p
        className="min-w-32 text-center text-sm font-medium text-ink tabular-nums"
        aria-live="polite"
      >
        {t('rooms.calendar.weekOf', {
          from: format.monthDay(week),
          to: format.monthDay(addDays(week, 6)),
        })}
      </p>
      <IconButton
        label={t('common.time.nextWeek')}
        icon={<ChevronRight className="size-4" aria-hidden />}
        variant="secondary"
        onClick={() => onWeek(addDays(week, 7))}
      />
      {week !== thisWeek ? (
        <Button size="sm" variant="ghost" onClick={() => onWeek(thisWeek)}>
          {t('common.time.thisWeek')}
        </Button>
      ) : null}
      <label htmlFor={jumpId} className="sr-only">
        {t('rooms.calendar.jump')}
      </label>
      <input
        id={jumpId}
        type="date"
        value={jump.value}
        onChange={(e) => jump.onChange(e.target.value)}
        className="h-8 rounded-md border border-line-strong bg-surface px-2 text-xs text-muted hover:border-muted"
        title={t('rooms.calendar.jump')}
      />
    </div>
  );
}

function Legend({ selectable }: { selectable: boolean }) {
  const { t } = useI18n();
  const items: [string, string][] = [
    [TONE.free, t('rooms.calendar.legendFree')],
    [TONE.pending, t('rooms.calendar.legendPending')],
    [TONE.taken, t('rooms.calendar.legendTaken')],
    ...(selectable
      ? ([[TONE.selected, t('rooms.calendar.legendSelected')]] as [string, string][])
      : []),
  ];
  return (
    <ul
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted"
      aria-label={t('rooms.calendar.legend')}
    >
      {items.map(([tone, text]) => (
        <li key={text} className="flex items-center gap-1.5">
          <span className={cn('size-3.5 rounded-sm border', tone)} aria-hidden />
          {text}
        </li>
      ))}
    </ul>
  );
}

function DayColumn({
  day,
  items,
  lines,
  room,
  now,
  selectable,
  detailed,
  onPick,
}: {
  day: CalendarDay;
  /** The day's slots and the bookings outside them, in order of time. */
  items: readonly DayItem[];
  /** The times between the rows the days of the week share. */
  lines: readonly number[];
  room: CartRoom;
  now: CampusNow;
  selectable: boolean;
  /** Spell out the bookings the viewer may know about, instead of leaving them to a tooltip. */
  detailed: boolean;
  onPick: (day: string, span: Span) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const headId = useId();
  const today = day.day === now.day;
  const over = day.day < now.day && day.slots.length > 0;
  const closed = day.slots.length === 0;
  // On phones, expand a past day when it has booking details for this viewer to read.
  const collapseOnPhone = over && !(detailed && day.bookings.some((b) => b.applicant !== null));

  const renderItem = (item: DayItem, gridRow: string) => {
    const tooltip = detailed ? '' : who(item.bookings, item, t);
    const details = detailed ? bookingDetails(item.bookings, item) : [];
    if (item.kind === 'retained') {
      const state = bookingState(item.bookings);
      return (
        <div
          key={`retained-${item.start}-${item.end}`}
          role="group"
          aria-label={t('rooms.calendar.slotLabel', {
            day: format.shortDay(day.day),
            span: format.span(item),
            state: t(STATE_TEXT[state]),
          })}
          className={cn('min-w-0 rounded-md border px-2 py-1 text-xs wrap-anywhere', TONE[state])}
          style={{ gridRow }}
          title={tooltip || undefined}
        >
          <span className="tabular-nums">{format.span(item)}</span> · {t(STATE_TEXT[state])}
          {detailed ? <Details items={details} /> : null}
        </div>
      );
    }
    const { slot } = item;
    const state = slotState(day.day, slot, item.bookings, now, item.conflicts);
    const selected = coveringRow(cart.rows, room.id, day.day, slot) !== undefined;
    return (
      <div key={slot.start} className="min-w-0" style={{ gridRow }}>
        <SlotCell
          day={day.day}
          slot={slot}
          state={state}
          selected={selected}
          interactive={selectable && (selected || canPick(state))}
          tooltip={tooltip}
          details={details}
          onPick={() => onPick(day.day, slot)}
        />
      </div>
    );
  };

  return (
    <section
      aria-labelledby={headId}
      className={cn(
        'flex min-w-0 flex-col gap-1.5 rounded-lg border p-2',
        'lg:row-[1/-1] lg:grid lg:grid-cols-1 lg:grid-rows-subgrid',
        today ? 'border-brand/50 bg-pale/50' : 'border-line bg-surface',
      )}
    >
      <div className="flex min-w-0 flex-col gap-1.5 lg:row-start-1">
        <h3 id={headId} className="flex items-baseline justify-between gap-1 px-0.5 text-sm">
          <span className="font-medium text-ink">
            {format.weekday(day.day)}
            {today ? (
              <span className="ml-1.5 text-xs font-normal text-brand">
                {t('rooms.calendar.today')}
              </span>
            ) : null}
            {over ? (
              <span className="ml-1.5 text-xs font-normal text-faint sm:hidden">
                {t('rooms.calendar.past')}
              </span>
            ) : null}
          </span>
          <span
            className={cn(
              'text-xs tabular-nums',
              today ? 'font-semibold text-brand' : 'text-muted',
            )}
          >
            {format.dayNumber(day.day)}
          </span>
        </h3>
        {day.exception ? (
          <p className="rounded bg-warm-soft px-1.5 py-1 text-xs leading-snug text-warm-ink">
            {t('rooms.calendar.exception')}
            {day.note ? `：${day.note}` : ''}
          </p>
        ) : null}
        {/* A closed day that still has bookings: they take the rows of their times below. */}
        {closed && items.length > 0 ? (
          <p className="px-0.5 text-xs text-faint">{t('rooms.calendar.closed')}</p>
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="px-0.5 py-2 text-xs text-faint lg:row-[2/-1]">{t('rooms.calendar.closed')}</p>
      ) : (
        <ul
          className={cn(
            'flex flex-wrap gap-1.5',
            'lg:row-[2/-1] lg:grid lg:grid-cols-1 lg:grid-rows-subgrid',
            collapseOnPhone && 'max-sm:hidden',
          )}
        >
          {overlapGroups(items).map((group) => {
            const groupLines = lines.slice(
              lines.indexOf(group.start),
              lines.indexOf(group.end) + 1,
            );
            return (
              <li
                key={group.start}
                className="flex min-w-0 flex-wrap gap-1.5 lg:grid lg:auto-cols-fr lg:grid-flow-row-dense lg:grid-rows-subgrid lg:gap-x-1"
                style={{ gridRow: rowsOf(lines, group) }}
              >
                {group.items.map((item) => renderItem(item, rowsOf(groupLines, item)))}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * Who booked and what for, under a slot's state. Spans only: a pickable slot is a button,
 * which holds no lists or paragraphs.
 */
function Details({ id, items }: { id?: string; items: readonly BookingDetail[] }) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <span id={id} className="mt-1 flex flex-col gap-1 border-t border-current/20 pt-1">
      {items.map((d) => {
        const people =
          d.attendees === null ? null : t('common.units.people', { count: d.attendees });
        return (
          <span key={d.key} className="block wrap-anywhere">
            {d.applicant ? (
              <span className="block font-medium">
                {d.applicant.name}{' '}
                <span className="font-normal opacity-80">({d.applicant.username})</span>
              </span>
            ) : null}
            {d.purpose ? <span className="block whitespace-pre-line">{d.purpose}</span> : null}
            {people ? <span className="block opacity-80">{people}</span> : null}
          </span>
        );
      })}
    </span>
  );
}

function SlotCell({
  day,
  slot,
  state,
  selected,
  interactive,
  tooltip,
  details,
  onPick,
}: {
  day: string;
  slot: CalendarDay['slots'][number];
  state: SlotState;
  selected: boolean;
  interactive: boolean;
  /** The same details on hover, while they are not shown in the slot. */
  tooltip: string;
  details: readonly BookingDetail[];
  onPick: () => void;
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const detailsId = useId();
  const span = formatSpan(slot);
  const label = slotLabel(slot, locale);
  const stateText = selected ? t('rooms.calendar.selectedState') : t(STATE_TEXT[state]);
  const tone = selected ? 'selected' : state;
  const body = (
    <>
      <span className="flex items-center justify-between gap-1">
        <span className="font-medium wrap-anywhere tabular-nums">{span}</span>
        {selected ? <Check className="size-3.5 shrink-0" aria-hidden /> : null}
      </span>
      {label !== span ? <span className="block truncate opacity-85">{label}</span> : null}
      <span className="block opacity-80">{stateText}</span>
      <Details id={detailsId} items={details} />
    </>
  );
  const className = cn(
    // A column, so a slot taller than its text (it shares rows with fuller days) keeps the
    // text at the top: a button would centre it.
    'flex h-full w-full min-w-27 flex-col rounded-md border px-2 py-1.5 text-left text-xs leading-snug transition-colors lg:min-w-0',
    TONE[tone],
  );
  if (!interactive) {
    return (
      <div className={className} title={tooltip || undefined}>
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={t('rooms.calendar.slotLabel', {
        day: format.shortDay(day),
        span: label === span ? span : `${span} ${label}`,
        state: stateText,
      })}
      aria-describedby={details.length > 0 ? detailsId : undefined}
      title={tooltip || undefined}
      onClick={onPick}
      className={cn(className, HOVER[tone])}
    >
      {body}
    </button>
  );
}
