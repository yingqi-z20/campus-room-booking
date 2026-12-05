import {
  addDays,
  isValidDay,
  repeatDays,
  slotLabel,
  formatSpan,
  type Span,
  type WeekParity,
} from '@rooms/shared';
import type { CatalogResponse, RoomSummary } from '@rooms/shared/contracts';
import { Download, FileUp, ListPlus, Plus, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { errorMessage } from '../../lib/errors.ts';
import { campusNow, useCampusNow } from '../../lib/now.ts';
import { Button, cn } from '../../ui/button.tsx';
import { Field, Input, Segmented, Select, Textarea } from '../../ui/field.tsx';
import { Card, Notice } from '../../ui/layout.tsx';
import { TabPanel, Tabs } from '../../ui/menu.tsx';
import { useCalendar, useCatalog } from '../rooms/api.ts';
import { roomsByCode } from './api.ts';
import { addToCart, CART_LIMIT, useCart, type CartRoom, type CartRow } from './cart.ts';
import {
  formatSpans,
  parseBookingCsv,
  parseSpans,
  parseWeeks,
  readTextFile,
  toggleSpan,
  type CsvProblem,
} from './parse.ts';
import { RoomPicker } from './room-picker.tsx';

type Mode = 'dates' | 'repeat' | 'csv';

/** Monday to Sunday of some week, for weekday names. */
const SAMPLE_WEEK = Array.from({ length: 7 }, (_, i) => addDays('2026-12-07', i));

interface RepeatForm {
  termId: string;
  first: string;
  last: string;
  weekdays: number[];
  parity: WeekParity;
  weeksText: string;
  omit: string[];
}

function initialRepeat(catalog: CatalogResponse | undefined, today: string): RepeatForm {
  const term = catalog?.terms.find((x) => x.firstDay <= today && today <= x.lastDay);
  return {
    termId: term?.id ?? '',
    first: today,
    last: term?.lastDay ?? addDays(today, 7 * 8 - 1),
    weekdays: [],
    parity: 'all',
    weeksText: '',
    omit: [],
  };
}

type Days = { days: string[] } | { error: 'range' | 'weeks' };

function repeatResult(form: RepeatForm, catalog: CatalogResponse | undefined): Days {
  const weeks = parseWeeks(form.weeksText);
  if (weeks === null) return { error: 'weeks' };
  const term = catalog?.terms.find((x) => x.id === form.termId);
  try {
    return {
      days: repeatDays({
        first: form.first,
        last: form.last,
        weekdays: form.weekdays,
        parity: form.parity,
        weeks,
        omit: form.omit,
        termFirst: term?.firstDay ?? form.first,
      }),
    };
  } catch {
    return { error: 'range' };
  }
}

/** Generates sessions for the booking list: picked dates, a weekly pattern, or a CSV file. */
export function AddSessions() {
  const { t } = useI18n();
  const catalog = useCatalog();
  const now = useCampusNow();
  const [mode, setMode] = useState<Mode>('dates');
  const [rooms, setRooms] = useState<CartRoom[]>([]);
  const [spansText, setSpansText] = useState('');
  const [dates, setDates] = useState<string[]>([]);
  const [repeat, setRepeat] = useState<RepeatForm | null>(null);
  const form = repeat ?? initialRepeat(catalog.data, now.day);

  return (
    <Card title={t('booking.add.title')} description={t('booking.add.description')}>
      <Tabs
        value={mode}
        onChange={setMode}
        label={t('booking.add.title')}
        items={[
          { value: 'dates', label: t('booking.add.tabDates') },
          { value: 'repeat', label: t('booking.add.tabRepeat') },
          { value: 'csv', label: t('booking.add.tabCsv') },
        ]}
      >
        <TabPanel value="dates">
          <PatternForm
            rooms={rooms}
            onRooms={setRooms}
            spansText={spansText}
            onSpansText={setSpansText}
            days={{ days: dates }}
            needDates
          >
            <DatesField value={dates} onChange={setDates} min={now.day} />
          </PatternForm>
        </TabPanel>
        <TabPanel value="repeat">
          <PatternForm
            rooms={rooms}
            onRooms={setRooms}
            spansText={spansText}
            onSpansText={setSpansText}
            days={repeatResult(form, catalog.data)}
          >
            <RepeatFields form={form} onChange={setRepeat} catalog={catalog.data} today={now.day} />
          </PatternForm>
        </TabPanel>
        <TabPanel value="csv">
          <CsvForm />
        </TabPanel>
      </Tabs>
    </Card>
  );
}

function PatternForm({
  rooms,
  onRooms,
  spansText,
  onSpansText,
  days,
  needDates,
  children,
}: {
  rooms: CartRoom[];
  onRooms: (rooms: CartRoom[]) => void;
  spansText: string;
  onSpansText: (text: string) => void;
  days: Days;
  needDates?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const roomsId = useId();
  const { spans, invalid } = parseSpans(spansText);
  const list = 'days' in days ? days.days : [];
  const count = rooms.length * list.length * spans.length;

  let blocker: string | null = null;
  if (rooms.length === 0) blocker = t('booking.add.needRooms');
  else if ('error' in days)
    blocker =
      days.error === 'weeks' ? t('booking.add.weeksInvalid') : t('booking.add.rangeInvalid');
  else if (list.length === 0)
    blocker = needDates ? t('booking.add.needDates') : t('booking.add.noDays');
  else if (spans.length === 0 || invalid.length > 0) blocker = t('booking.add.needSpans');
  else if (count > CART_LIMIT) blocker = t('booking.add.tooMany', { limit: CART_LIMIT });

  const add = () => {
    const rows: CartRow[] = rooms.flatMap((room) =>
      list.flatMap((day) =>
        spans.map((s) => ({ roomId: room.id, day, start: s.start, end: s.end })),
      ),
    );
    const result = addToCart(rows, rooms);
    if (result.ok) toast.success(t('booking.add.added', { count: result.total }));
    else toast.error(t('booking.add.tooMany', { limit: CART_LIMIT }));
  };

  const first = rooms[0];
  const firstDay = list[0];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={roomsId} className="text-sm font-medium text-ink">
          {t('booking.add.rooms')}
        </label>
        <RoomPicker
          value={rooms}
          onChange={onRooms}
          inputId={roomsId}
          describedBy={`${roomsId}-hint`}
        />
        <p id={`${roomsId}-hint`} className="text-xs text-muted">
          {t('booking.add.roomsHint')}
        </p>
      </div>

      {children}

      <Field
        label={t('booking.add.spans')}
        hint={t('booking.add.spansHint')}
        error={
          invalid.length > 0
            ? t('booking.add.spansInvalid', { value: invalid.join(', ') })
            : undefined
        }
      >
        {(control) => (
          <Input
            {...control}
            value={spansText}
            placeholder={t('booking.add.spansPlaceholder')}
            onChange={(e) => onSpansText(e.target.value)}
            className="max-w-xl"
          />
        )}
      </Field>
      {first && firstDay ? (
        <SlotSuggestions
          room={first}
          day={firstDay}
          spans={spans}
          onToggle={(span) => {
            const next = formatSpans(toggleSpan(spans, span));
            onSpansText(invalid.length > 0 ? [next, ...invalid].filter(Boolean).join(', ') : next);
          }}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        <Button
          variant="primary"
          icon={<ListPlus className="size-4" aria-hidden />}
          disabled={blocker !== null}
          onClick={add}
        >
          {t('booking.add.submit')}
        </Button>
        <p className="text-sm text-muted" aria-live="polite">
          {blocker ?? t('booking.add.count', { count })}
          {blocker === null && list.length > 0 ? (
            <span className="text-faint">
              {' '}
              ({rooms.length} × {list.length} × {spans.length})
            </span>
          ) : null}
        </p>
      </div>
      {'days' in days && !needDates && list.length > 0 ? (
        <p className="-mt-3 text-xs text-muted">
          {t('booking.add.days', {
            count: list.length,
            list: list.slice(0, 8).map(format.monthDay).join('、') + (list.length > 8 ? '…' : ''),
          })}
        </p>
      ) : null}
    </div>
  );
}

/** The first room's periods on the first day, to fill in the times without typing them. */
function SlotSuggestions({
  room,
  day,
  spans,
  onToggle,
}: {
  room: CartRoom;
  day: string;
  spans: Span[];
  onToggle: (span: Span) => void;
}) {
  const { t, locale } = useI18n();
  const format = useFormat();
  const calendar = useCalendar(room.id, day, 1);
  const slots = calendar.data?.days.find((d) => d.day === day)?.slots;
  if (!slots) return null;
  const params = { room: `${room.code} ${format.name(room)}`, day: format.shortDay(day) };
  if (slots.length === 0)
    return <p className="-mt-3 text-xs text-muted">{t('booking.add.suggestedNone', params)}</p>;
  return (
    <div className="-mt-3 flex flex-col gap-1.5">
      <p className="text-xs text-muted">{t('booking.add.suggested', params)}</p>
      <div className="flex flex-wrap gap-1.5">
        {slots.map((slot) => {
          const on = spans.some((s) => s.start === slot.start && s.end === slot.end);
          const label = slotLabel(slot, locale);
          const text = formatSpan(slot);
          return (
            <button
              key={slot.start}
              type="button"
              aria-pressed={on}
              onClick={() => onToggle(slot)}
              className={cn(
                'rounded-md border px-2 py-1 text-xs tabular-nums transition-colors',
                on
                  ? 'border-brand bg-brand text-on-brand hover:bg-brand-deep'
                  : 'border-line-strong bg-surface text-ink hover:border-brand hover:bg-pale',
              )}
            >
              {text}
              {label !== text ? <span className="ml-1 opacity-80">{label}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function DateList({
  value,
  onChange,
  min,
  inputId,
  describedBy,
  empty,
}: {
  value: string[];
  onChange: (days: string[]) => void;
  min?: string;
  inputId: string;
  describedBy?: string;
  empty: string;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const [draft, setDraft] = useState('');
  const add = () => {
    if (!isValidDay(draft)) return;
    if (!value.includes(draft)) onChange([...value, draft].sort());
    setDraft('');
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Input
          id={inputId}
          type="date"
          min={min}
          value={draft}
          aria-describedby={describedBy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          className="max-w-48"
        />
        <Button
          icon={<Plus className="size-4" aria-hidden />}
          disabled={!isValidDay(draft)}
          onClick={add}
        >
          {t('booking.add.addDate')}
        </Button>
      </div>
      {value.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((day) => (
            <li
              key={day}
              className="inline-flex items-center gap-1 rounded-full bg-paper py-0.5 pr-1 pl-2.5 text-sm text-ink ring-1 ring-line-strong"
            >
              {format.shortDay(day)}
              <button
                type="button"
                aria-label={t('booking.add.removeDate', { day: format.shortDay(day) })}
                title={t('booking.add.removeDate', { day: format.shortDay(day) })}
                onClick={() => onChange(value.filter((d) => d !== day))}
                className="rounded-full p-0.5 text-muted hover:bg-line hover:text-ink"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-faint">{empty}</p>
      )}
    </div>
  );
}

function DatesField({
  value,
  onChange,
  min,
}: {
  value: string[];
  onChange: (days: string[]) => void;
  min: string;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {t('booking.add.dates')}
      </label>
      <DateList
        value={value}
        onChange={onChange}
        min={min}
        inputId={id}
        empty={t('booking.add.noDates')}
      />
    </div>
  );
}

function RepeatFields({
  form,
  onChange,
  catalog,
  today,
}: {
  form: RepeatForm;
  onChange: (form: RepeatForm) => void;
  catalog: CatalogResponse | undefined;
  today: string;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const omitId = useId();
  const set = (patch: Partial<RepeatForm>) => onChange({ ...form, ...patch });
  const terms = catalog?.terms ?? [];
  const weeksOk = parseWeeks(form.weeksText) !== null;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t('booking.add.term')}>
          {(control) => (
            <Select
              {...control}
              value={form.termId}
              onChange={(e) => {
                const term = terms.find((x) => x.id === e.target.value);
                set(
                  term
                    ? {
                        termId: term.id,
                        first: term.firstDay > today ? term.firstDay : today,
                        last: term.lastDay,
                      }
                    : { termId: '' },
                );
              }}
            >
              <option value="">{t('booking.add.noTerm')}</option>
              {terms.map((term) => (
                <option key={term.id} value={term.id}>
                  {format.name(term)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={t('booking.add.first')}>
          {(control) => (
            <Input
              {...control}
              type="date"
              min={today}
              value={form.first}
              onChange={(e) => set({ first: e.target.value })}
            />
          )}
        </Field>
        <Field label={t('booking.add.last')}>
          {(control) => (
            <Input
              {...control}
              type="date"
              min={form.first}
              value={form.last}
              onChange={(e) => set({ last: e.target.value })}
            />
          )}
        </Field>
      </div>

      <fieldset>
        <legend className="mb-1.5 text-sm font-medium text-ink">{t('booking.add.weekdays')}</legend>
        <div className="flex flex-wrap gap-1.5">
          {SAMPLE_WEEK.map((sample, i) => {
            const n = i + 1;
            const on = form.weekdays.includes(n);
            return (
              <button
                key={n}
                type="button"
                aria-pressed={on}
                onClick={() =>
                  set({
                    weekdays: on
                      ? form.weekdays.filter((d) => d !== n)
                      : [...form.weekdays, n].sort(),
                  })
                }
                className={cn(
                  'h-9 min-w-12 rounded-lg border px-2.5 text-sm transition-colors',
                  on
                    ? 'border-brand bg-brand text-on-brand hover:bg-brand-deep'
                    : 'border-line-strong bg-surface text-ink hover:border-brand',
                )}
              >
                {format.weekday(sample)}
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-ink" aria-hidden>
            {t('booking.add.parity')}
          </span>
          <Segmented
            label={t('booking.add.parity')}
            value={form.parity}
            onChange={(parity) => set({ parity })}
            options={[
              { value: 'all', label: t('booking.add.parityAll') },
              { value: 'odd', label: t('booking.add.parityOdd') },
              { value: 'even', label: t('booking.add.parityEven') },
            ]}
          />
        </div>
        <Field
          label={t('booking.add.weeks')}
          hint={t('booking.add.weeksHint')}
          error={weeksOk ? undefined : t('booking.add.weeksInvalid')}
        >
          {(control) => (
            <Input
              {...control}
              value={form.weeksText}
              placeholder={t('booking.add.weeksPlaceholder')}
              onChange={(e) => set({ weeksText: e.target.value })}
              className="max-w-xs"
            />
          )}
        </Field>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={omitId} className="text-sm font-medium text-ink">
          {t('booking.add.omit')}
        </label>
        <DateList
          value={form.omit}
          onChange={(omit) => set({ omit })}
          min={form.first}
          inputId={omitId}
          describedBy={`${omitId}-hint`}
          empty={t('booking.add.omitHint')}
        />
        {form.omit.length > 0 ? (
          <p id={`${omitId}-hint`} className="text-xs text-muted">
            {t('booking.add.omitHint')}
          </p>
        ) : null}
      </div>
    </div>
  );
}

const MAX_PROBLEMS_SHOWN = 20;

interface CsvChecked {
  rows: CartRow[];
  rooms: RoomSummary[];
  problems: CsvProblem[];
  empty: boolean;
}

function CsvForm() {
  const { t } = useI18n();
  const format = useFormat();
  const cart = useCart();
  const textId = useId();
  const fileId = useId();
  const [text, setText] = useState('');
  const [checked, setChecked] = useState<CsvChecked | null>(null);
  const [checking, setChecking] = useState(false);
  const [unreadable, setUnreadable] = useState(false);

  const problemText = (p: CsvProblem): string => {
    const message =
      p.kind === 'columns'
        ? t('booking.add.csvColumns')
        : p.kind === 'day'
          ? t('booking.add.csvDay', { value: p.value })
          : p.kind === 'time'
            ? t('booking.add.csvTime', { value: p.value })
            : p.kind === 'span'
              ? t('booking.add.csvSpan')
              : t('booking.add.csvRoom', { value: p.value });
    return t('booking.add.csvLine', { line: p.line, message });
  };

  const check = async (content: string) => {
    const parsed = parseBookingCsv(content);
    setChecking(true);
    try {
      const rooms =
        parsed.sessions.length > 0 ? await roomsByCode(parsed.sessions.map((s) => s.code)) : [];
      const byCode = new Map(rooms.map((r) => [r.code.toLowerCase(), r]));
      const problems: CsvProblem[] = [...parsed.problems];
      const rows: CartRow[] = [];
      for (const s of parsed.sessions) {
        const room = byCode.get(s.code.toLowerCase());
        if (room) rows.push({ roomId: room.id, day: s.day, start: s.start, end: s.end });
        else problems.push({ line: s.line, kind: 'room', value: s.code });
      }
      problems.sort((a, b) => a.line - b.line);
      setChecked({
        rows,
        rooms,
        problems,
        empty: parsed.sessions.length === 0 && parsed.problems.length === 0,
      });
    } catch (err) {
      toast.error(errorMessage(err, format));
    } finally {
      setChecking(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setUnreadable(false);
    try {
      const content = await readTextFile(file);
      setText(content);
      await check(content);
    } catch {
      setUnreadable(true);
      setChecked(null);
    }
  };

  const downloadTemplate = () => {
    const code = Object.values(cart.rooms)[0]?.code ?? 'A-101';
    const day = addDays(campusNow().day, 7);
    const content = `\uFEFF${t('booking.add.csvHeader')}\r\n${code},${day},13:00,14:00\r\n${code},${day},14:00,15:00\r\n`;
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = t('booking.add.csvFileName');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const add = () => {
    if (!checked) return;
    const result = addToCart(checked.rows, checked.rooms);
    if (result.ok) {
      toast.success(t('booking.add.added', { count: result.total }));
      setText('');
      setChecked(null);
    } else {
      toast.error(t('booking.add.tooMany', { limit: CART_LIMIT }));
    }
  };

  const ready = checked !== null && checked.problems.length === 0 && checked.rows.length > 0;
  const tooMany = checked !== null && checked.rows.length > CART_LIMIT;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted">{t('booking.add.csvHint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button icon={<Download className="size-4" aria-hidden />} onClick={downloadTemplate}>
          {t('booking.add.csvTemplate')}
        </Button>
        <label
          htmlFor={fileId}
          className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-lg border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:border-muted hover:bg-paper has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus"
        >
          <FileUp className="size-4" aria-hidden />
          {t('booking.add.csvFile')}
          <input
            id={fileId}
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            className="sr-only"
            onChange={(e) => {
              void onFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </label>
      </div>
      {unreadable ? <Notice tone="danger">{t('booking.add.csvUnreadable')}</Notice> : null}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={textId} className="text-sm font-medium text-ink">
          {t('booking.add.csvPaste')}
        </label>
        <Textarea
          id={textId}
          value={text}
          rows={6}
          spellCheck={false}
          placeholder={t('booking.add.csvPastePlaceholder')}
          onChange={(e) => {
            setText(e.target.value);
            setChecked(null);
          }}
          className="font-mono text-xs"
        />
      </div>

      {checked && (checked.problems.length > 0 || checked.empty) ? (
        <Notice tone="danger">
          {checked.empty ? (
            t('booking.add.csvEmpty')
          ) : (
            <ul className="flex flex-col gap-0.5">
              {checked.problems.slice(0, MAX_PROBLEMS_SHOWN).map((p, i) => (
                <li key={`${p.line}-${i}`}>{problemText(p)}</li>
              ))}
              {checked.problems.length > MAX_PROBLEMS_SHOWN ? (
                <li>
                  {t('booking.add.csvMore', {
                    count: checked.problems.length - MAX_PROBLEMS_SHOWN,
                  })}
                </li>
              ) : null}
            </ul>
          )}
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        {ready ? (
          <Button
            variant="primary"
            icon={<ListPlus className="size-4" aria-hidden />}
            disabled={tooMany}
            onClick={add}
          >
            {t('booking.add.submit')}
          </Button>
        ) : (
          <Button
            variant="primary"
            loading={checking}
            disabled={!text.trim() || checking}
            onClick={() => void check(text)}
          >
            {checking ? t('booking.add.csvChecking') : t('common.actions.preview')}
          </Button>
        )}
        <p className="text-sm text-muted" aria-live="polite">
          {tooMany
            ? t('booking.add.tooMany', { limit: CART_LIMIT })
            : ready
              ? t('booking.add.csvReady', { count: checked.rows.length })
              : null}
        </p>
      </div>
    </div>
  );
}
