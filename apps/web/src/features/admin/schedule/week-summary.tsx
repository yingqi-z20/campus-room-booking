import { formatSpan, type Slot } from '@rooms/shared';
import { useFormat } from '../../../i18n/format.ts';
import { useI18n } from '../../../i18n/index.ts';

/** Back-to-back slots merged into ranges: "08:00–12:00, 14:00–18:00". */
export function ranges(slots: readonly Slot[]): string[] {
  const out: { start: number; end: number }[] = [];
  for (const s of slots) {
    const last = out.at(-1);
    if (last && last.end === s.start) last.end = s.end;
    else out.push({ start: s.start, end: s.end });
  }
  return out.map(formatSpan);
}

/** A template's week: merged opening ranges per day, every slot on demand. */
export function WeekSummary({ weekly }: { weekly: readonly (readonly Slot[])[] }) {
  const { t, locale } = useI18n();
  const format = useFormat();
  return (
    <div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        {weekly.map((slots, i) => (
          <div key={i} className="contents">
            <dt className="text-muted">{format.weekdayAt(i)}</dt>
            <dd className={slots.length === 0 ? 'text-faint' : 'text-ink'}>
              {slots.length === 0 ? (
                t('schedule.templates.closed')
              ) : (
                <>
                  <span className="tabular-nums">
                    {ranges(slots).join(locale === 'en' ? ', ' : '、')}
                  </span>
                  <span className="ml-2 text-xs text-muted">
                    {t('schedule.slots.count', { count: slots.length })}
                  </span>
                </>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <details className="mt-3">
        <summary className="cursor-pointer text-sm text-brand select-none hover:underline">
          {t('schedule.templates.details')}
        </summary>
        <div className="mt-2 flex flex-col gap-2">
          {weekly.map((slots, i) =>
            slots.length === 0 ? null : (
              <div key={i} className="flex gap-3 text-xs">
                <span className="w-10 shrink-0 pt-1 text-muted">{format.weekdayAt(i)}</span>
                <ul className="flex flex-wrap gap-1.5">
                  {slots.map((s) => (
                    <li
                      key={s.start}
                      className="rounded-md border border-line bg-paper px-2 py-1 text-ink"
                    >
                      <span className="tabular-nums">{formatSpan(s)}</span>
                      {s.label && s.label !== formatSpan(s) ? (
                        <span className="ml-1.5 text-muted">
                          {locale === 'en' && s.labelEn ? s.labelEn : s.label}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      </details>
    </div>
  );
}
