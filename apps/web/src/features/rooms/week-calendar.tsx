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
import { useId } from 'react';
import { toast } from 'sonner';
import { useFormat, type Format } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { useDraft } from '../../lib/hooks.ts';
import { useCampusNow, type CampusNow } from '../../lib/now.ts';
import { Button, cn, IconButton } from '../../ui/button.tsx';
import { QueryView } from '../../ui/layout.tsx';
import { CART_LIMIT, coveringRow, toggleSlot, useCart, type CartRoom } from '../booking/cart.ts';
import { useCalendar } from './api.ts';

/** What a slot shows: taken by others, booked or requested by me, open, or over. */
export type SlotState = 'taken' | 'mine' | 'past' | 'requested' | 'pending' | 'free';

const STATE_TEXT = {
  taken: 'rooms.calendar.approved',
  mine: 'rooms.calendar.approvedMine',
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
  past: 'border-line bg-paper text-faint',
  selected: 'border-brand bg-brand text-on-brand',
};

const HOVER: Partial<Record<SlotState | 'selected', string>> = {
  free: 'hover:border-brand hover:bg-pale',
  pending: 'hover:border-warm',
  selected: 'hover:bg-brand-deep',
};

export function slotState(
  day: string,
  span: Span,
  bookings: readonly CalendarBooking[],
  now: CampusNow,
): SlotState {
  const hits = bookings.filter((b) => overlaps(b, span));
  const approved = hits.filter((b) => b.status === 'approved');
  if (approved.length > 0) return approved.some((b) => b.mine) ? 'mine' : 'taken';
  if (day < now.day || (day === now.day && span.start <= now.minute)) return 'past';
  if (hits.some((b) => b.mine)) return 'requested';
  return hits.length > 0 ? 'pending' : 'free';
}

const canPick = (state: SlotState) => state === 'free' || state === 'pending';

/** Applicants and purposes, for managers of the room (others get no names). */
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
}

/** One room's week: open slots per day, what is taken or requested, and what I have picked. */
export function WeekCalendar({ room, week, onWeek, selectable }: WeekCalendarProps) {
  const { t } = useI18n();
  const format = useFormat();
  const now = useCampusNow();
  const query = useCalendar(room.id, week);
  const thisWeek = mondayOf(now.day);

  const pick = (day: string, span: Span) => {
    if (!toggleSlot(room, day, span).ok)
      toast.error(t('rooms.calendar.full', { limit: CART_LIMIT }));
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WeekStepper week={week} thisWeek={thisWeek} onWeek={onWeek} format={format} />
        <Legend selectable={selectable} />
      </div>
      <QueryView query={query}>
        {(data) => (
          <div
            className={cn(
              'grid grid-cols-1 gap-2 transition-opacity sm:grid-cols-2 lg:grid-cols-7',
              query.isPlaceholderData && 'opacity-60',
            )}
            aria-busy={query.isPlaceholderData}
          >
            {data.days.map((day) => (
              <DayColumn
                key={day.day}
                day={day}
                room={room}
                now={now}
                selectable={selectable}
                onPick={pick}
              />
            ))}
          </div>
        )}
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
  room,
  now,
  selectable,
  onPick,
}: {
  day: CalendarDay;
  room: CartRoom;
  now: CampusNow;
  selectable: boolean;
  onPick: (day: string, span: Span) => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const headId = useId();
  const today = day.day === now.day;
  // Phones show the week as one long column: days that are over shrink to their heading.
  const over = day.day < now.day && day.slots.length > 0;
  // Bookings outside today's slots: kept after a timetable change, or on a closed day.
  const stray = day.bookings.filter((b) => !day.slots.some((s) => overlaps(s, b)));

  return (
    <section
      aria-labelledby={headId}
      className={cn(
        'flex min-w-0 flex-col gap-1.5 rounded-lg border p-2',
        today ? 'border-brand/50 bg-pale/50' : 'border-line bg-surface',
      )}
    >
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
          className={cn('text-xs tabular-nums', today ? 'font-semibold text-brand' : 'text-muted')}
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
      {day.slots.length === 0 ? (
        <p className="px-0.5 py-2 text-xs text-faint">{t('rooms.calendar.closed')}</p>
      ) : (
        <ul className={cn('flex flex-wrap gap-1.5 lg:flex-col', over && 'max-sm:hidden')}>
          {day.slots.map((slot) => {
            const state = slotState(day.day, slot, day.bookings, now);
            const selected = coveringRow(cart.rows, room.id, day.day, slot) !== undefined;
            return (
              <li key={slot.start} className="lg:w-full">
                <SlotCell
                  day={day.day}
                  slot={slot}
                  state={state}
                  selected={selected}
                  interactive={selectable && (selected || canPick(state))}
                  details={who(day.bookings, slot, t)}
                  onPick={() => onPick(day.day, slot)}
                />
              </li>
            );
          })}
        </ul>
      )}
      {stray.length > 0 ? (
        <ul className={cn('flex flex-col gap-1', over && 'max-sm:hidden')}>
          {stray.map((b) => (
            <li
              key={`${b.start}-${b.end}-${b.status}-${b.id ?? ''}`}
              className={cn('rounded-md border px-2 py-1 text-xs', TONE[strayState(b)])}
              title={who([b], b, t) || undefined}
            >
              <span className="tabular-nums">{format.span(b)}</span> ·{' '}
              {t(STATE_TEXT[strayState(b)])}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const strayState = (b: CalendarBooking): SlotState =>
  b.status === 'approved' ? (b.mine ? 'mine' : 'taken') : b.mine ? 'requested' : 'pending';

function SlotCell({
  day,
  slot,
  state,
  selected,
  interactive,
  details,
  onPick,
}: {
  day: string;
  slot: CalendarDay['slots'][number];
  state: SlotState;
  selected: boolean;
  interactive: boolean;
  details: string;
  onPick: () => void;
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const span = formatSpan(slot);
  const label = slotLabel(slot, locale);
  const stateText = selected ? t('rooms.calendar.selectedState') : t(STATE_TEXT[state]);
  const tone = selected ? 'selected' : state;
  const body = (
    <>
      <span className="flex items-center justify-between gap-1">
        <span className="font-medium tabular-nums">{span}</span>
        {selected ? <Check className="size-3.5 shrink-0" aria-hidden /> : null}
      </span>
      {label !== span ? <span className="block truncate opacity-85">{label}</span> : null}
      <span className="block opacity-80">{stateText}</span>
    </>
  );
  const className = cn(
    'block w-full min-w-27 rounded-md border px-2 py-1.5 text-left text-xs leading-snug transition-colors',
    TONE[tone],
  );
  if (!interactive) {
    return (
      <div className={className} title={details || undefined}>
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
      title={details || undefined}
      onClick={onPick}
      className={cn(className, HOVER[tone])}
    >
      {body}
    </button>
  );
}
