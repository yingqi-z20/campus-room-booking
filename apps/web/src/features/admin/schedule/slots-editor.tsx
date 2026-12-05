import {
  blocks,
  clock,
  DAY_MINUTES,
  formatSpan,
  MAX_SLOT_LABEL,
  MAX_SLOTS_PER_DAY,
  parseClock,
  type Slot,
} from '@rooms/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';
import { Button, cn, IconButton } from '../../../ui/button.tsx';
import { Input } from '../../../ui/field.tsx';

/** One slot as typed: times as "HH:MM", an empty label meaning "show the time". */
export interface SlotDraft {
  key: number;
  start: string;
  end: string;
  label: string;
  labelEn: string;
}
export type SlotProblem = 'invalidTime' | 'order' | 'overlap';
export type SlotProblems = ReadonlyMap<number, SlotProblem>;

let lastKey = 0;
export function slotDraft(s?: { start: number; end: number; label?: string; labelEn?: string }) {
  lastKey += 1;
  return {
    key: lastKey,
    start: s ? clock(s.start) : '',
    end: s ? clock(s.end) : '',
    // A label that only repeats the time stays empty, so it follows edited times.
    label: s?.label && s.label !== formatSpan(s) ? s.label : '',
    labelEn: s?.labelEn ?? '',
  } satisfies SlotDraft;
}

export const draftsOf = (slots: readonly Slot[]) => slots.map((s) => slotDraft(s));

/** One day's slots, sorted, or the rows that do not parse or overlap. */
export function parseDay(rows: readonly SlotDraft[]): {
  slots: Slot[];
  problems: Map<number, SlotProblem>;
} {
  const problems = new Map<number, SlotProblem>();
  const parsed: (Slot & { key: number })[] = [];
  for (const row of rows) {
    const start = parseClock(row.start);
    const end = parseClock(row.end);
    if (Number.isNaN(start) || Number.isNaN(end)) problems.set(row.key, 'invalidTime');
    else if (start >= end) problems.set(row.key, 'order');
    else {
      const slot: Slot & { key: number } = { key: row.key, start, end, label: row.label.trim() };
      if (row.labelEn.trim()) slot.labelEn = row.labelEn.trim();
      parsed.push(slot);
    }
  }
  parsed.sort((a, b) => a.start - b.start);
  parsed.forEach((s, i) => {
    const prev = parsed[i - 1];
    if (prev && s.start < prev.end) problems.set(s.key, 'overlap');
  });
  return { slots: parsed.map(({ key: _key, ...slot }) => slot), problems };
}

/** The time slots of one day, editable row by row or generated in fixed lengths. */
export function SlotsEditor({
  rows,
  onChange,
  problems,
  emptyText,
  tools,
}: {
  rows: readonly SlotDraft[];
  onChange: (rows: SlotDraft[]) => void;
  problems: SlotProblems;
  /** Shown while there are no rows (default: the day is closed). */
  emptyText?: string;
  /** More ways to fill the rows, shown after the generator. */
  tools?: ReactNode;
}) {
  const { t } = useI18n();
  const set = (key: number, patch: Partial<SlotDraft>) =>
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const add = () => {
    const ends = rows.map((r) => parseClock(r.end)).filter((m) => !Number.isNaN(m));
    const start = Math.min(ends.length > 0 ? Math.max(...ends) : 8 * 60, DAY_MINUTES - 30);
    onChange([...rows, slotDraft({ start, end: Math.min(start + 60, DAY_MINUTES) })]);
  };
  const message = (p: SlotProblem) =>
    p === 'invalidTime'
      ? t('schedule.slots.invalidTime')
      : p === 'order'
        ? t('schedule.slots.order')
        : t('schedule.slots.overlap');

  return (
    <div className="flex flex-col gap-3">
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line-strong px-3 py-4 text-center text-sm text-muted">
          {emptyText ?? t('schedule.slots.closed')}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-[4.5rem_4.5rem_minmax(0,1fr)_2rem] gap-2 px-0.5 text-xs text-muted max-sm:hidden sm:grid-cols-[4.5rem_4.5rem_minmax(0,1fr)_minmax(0,1fr)_2rem]">
            <span>{t('schedule.slots.start')}</span>
            <span>{t('schedule.slots.end')}</span>
            <span>{t('schedule.slots.label')}</span>
            <span className="max-sm:hidden">{t('schedule.slots.labelEn')}</span>
          </div>
          {rows.map((row, i) => {
            const problem = problems.get(row.key);
            const span = `${row.start}–${row.end}`;
            return (
              <div key={row.key}>
                <div className="grid grid-cols-[4.5rem_4.5rem_minmax(0,1fr)_2rem] items-center gap-2 sm:grid-cols-[4.5rem_4.5rem_minmax(0,1fr)_minmax(0,1fr)_2rem]">
                  <Input
                    value={row.start}
                    inputMode="numeric"
                    maxLength={5}
                    placeholder="08:00"
                    aria-label={`${t('schedule.slots.start')} ${i + 1}`}
                    aria-invalid={problem ? true : undefined}
                    onChange={(e) => set(row.key, { start: e.target.value })}
                    className="px-2 text-center tabular-nums"
                  />
                  <Input
                    value={row.end}
                    inputMode="numeric"
                    maxLength={5}
                    placeholder="09:00"
                    aria-label={`${t('schedule.slots.end')} ${i + 1}`}
                    aria-invalid={problem ? true : undefined}
                    onChange={(e) => set(row.key, { end: e.target.value })}
                    className="px-2 text-center tabular-nums"
                  />
                  <Input
                    value={row.label}
                    maxLength={MAX_SLOT_LABEL}
                    placeholder={t('schedule.slots.labelPlaceholder')}
                    aria-label={`${t('schedule.slots.label')} ${i + 1}`}
                    onChange={(e) => set(row.key, { label: e.target.value })}
                  />
                  <Input
                    value={row.labelEn}
                    maxLength={MAX_SLOT_LABEL}
                    lang="en"
                    aria-label={`${t('schedule.slots.labelEn')} ${i + 1}`}
                    onChange={(e) => set(row.key, { labelEn: e.target.value })}
                    className="max-sm:hidden"
                  />
                  <IconButton
                    label={t('schedule.slots.remove', { span })}
                    icon={<Trash2 className="size-4" aria-hidden />}
                    onClick={() => onChange(rows.filter((r) => r.key !== row.key))}
                  />
                </div>
                {problem ? (
                  <p className="mt-1 text-xs text-danger" role="alert">
                    {message(problem)}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          icon={<Plus className="size-4" aria-hidden />}
          disabled={rows.length >= MAX_SLOTS_PER_DAY}
          onClick={add}
        >
          {t('schedule.slots.add')}
        </Button>
        {rows.length >= MAX_SLOTS_PER_DAY ? (
          <span className="text-xs text-muted">
            {t('schedule.slots.tooMany', { max: MAX_SLOTS_PER_DAY })}
          </span>
        ) : null}
      </div>
      <Generator onGenerate={(slots) => onChange(draftsOf(slots))} />
      {tools}
    </div>
  );
}

function Generator({ onGenerate }: { onGenerate: (slots: Slot[]) => void }) {
  const { t } = useI18n();
  const [from, setFrom] = useState('08:00');
  const [to, setTo] = useState('22:00');
  const [every, setEvery] = useState('60');
  const start = parseClock(from);
  const end = parseClock(to);
  const step = Number(every);
  const valid =
    !Number.isNaN(start) &&
    !Number.isNaN(end) &&
    Number.isInteger(step) &&
    step >= 5 &&
    start + step <= end &&
    (end - start) / step <= MAX_SLOTS_PER_DAY;
  return (
    <details className="group rounded-lg bg-paper px-3 py-2">
      <summary className="cursor-pointer text-sm text-muted select-none hover:text-ink">
        {t('schedule.slots.generate')}
      </summary>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-ink">
        <span>{t('schedule.slots.generateFrom')}</span>
        <Input
          value={from}
          maxLength={5}
          inputMode="numeric"
          aria-label={t('schedule.slots.start')}
          onChange={(e) => setFrom(e.target.value)}
          className="w-[4.5rem] px-2 text-center tabular-nums"
        />
        <span>{t('schedule.slots.generateTo')}</span>
        <Input
          value={to}
          maxLength={5}
          inputMode="numeric"
          aria-label={t('schedule.slots.end')}
          onChange={(e) => setTo(e.target.value)}
          className="w-[4.5rem] px-2 text-center tabular-nums"
        />
        <span>{t('schedule.slots.generateEvery')}</span>
        <Input
          type="number"
          min={5}
          max={DAY_MINUTES}
          step={5}
          value={every}
          aria-label={t('schedule.slots.generateEvery')}
          onChange={(e) => setEvery(e.target.value)}
          className="w-20 tabular-nums"
        />
        <span>{t('schedule.slots.minutes')}</span>
        <Button size="sm" disabled={!valid} onClick={() => onGenerate(blocks(start, end, step))}>
          {t('schedule.slots.generateApply')}
        </Button>
      </div>
      <p className="mt-1.5 text-xs text-muted">{t('schedule.slots.generateHint')}</p>
    </details>
  );
}

export type WeekDrafts = readonly (readonly SlotDraft[])[];

/** Seven days of slots, one day shown at a time, with copy helpers. */
export function WeekEditor({
  days,
  onChange,
  problems,
}: {
  days: WeekDrafts;
  onChange: (days: SlotDraft[][]) => void;
  problems: SlotProblems;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const [day, setDay] = useState(0);
  const rows = days[day] ?? [];
  const setRows = (next: SlotDraft[]) => onChange(days.map((d, i) => (i === day ? next : [...d])));
  const copyTo = (targets: number[]) => {
    onChange(
      days.map((d, i) =>
        i !== day && targets.includes(i)
          ? rows.map((r) => ({ ...r, key: slotDraft().key }))
          : [...d],
      ),
    );
    toast.success(t('schedule.slots.copied'));
  };
  return (
    <div className="flex flex-col gap-3">
      <div
        role="tablist"
        aria-label={t('schedule.slots.dayTabs')}
        className="grid grid-cols-7 gap-1 rounded-lg border border-line-strong bg-surface p-1"
      >
        {days.map((d, i) => {
          const bad = d.some((r) => problems.has(r.key));
          return (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={i === day}
              onClick={() => setDay(i)}
              className={cn(
                'flex flex-col items-center rounded-md py-1.5 text-sm transition-colors',
                i === day ? 'bg-brand text-on-brand' : 'text-ink hover:bg-pale',
                bad && i !== day && 'text-danger',
              )}
            >
              <span className="font-medium">{format.weekdayAt(i)}</span>
              <span
                className={cn(
                  'text-xs tabular-nums',
                  i === day ? 'text-on-brand/80' : bad ? 'text-danger' : 'text-muted',
                )}
              >
                {d.length}
              </span>
            </button>
          );
        })}
      </div>
      <div role="tabpanel" aria-label={format.weekdayAt(day)}>
        <SlotsEditor rows={rows} onChange={setRows} problems={problems} />
      </div>
      <div className="flex flex-wrap gap-2 border-t border-line pt-3">
        <Button
          size="sm"
          variant="quiet"
          disabled={rows.length === 0}
          onClick={() => copyTo([0, 1, 2, 3, 4])}
        >
          {t('schedule.slots.copyWeekdays')}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={rows.length === 0}
          onClick={() => copyTo([0, 1, 2, 3, 4, 5, 6])}
        >
          {t('schedule.slots.copyAll')}
        </Button>
        <Button size="sm" variant="quiet" disabled={rows.length === 0} onClick={() => setRows([])}>
          {t('schedule.slots.clearDay')}
        </Button>
      </div>
    </div>
  );
}
