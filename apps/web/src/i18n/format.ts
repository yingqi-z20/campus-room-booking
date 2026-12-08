import {
  clock,
  formatDay,
  formatInstant,
  formatSession,
  INSTANT_PARAMS,
  weekday,
  zonedClock,
  type Locale,
  type Params,
} from '@rooms/shared';
import { useMemo } from 'react';
import { currentCampusTz } from '../app/session.tsx';
import { currentLocale, useI18n } from './index.ts';

const EN_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const ZH_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const EN_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

interface Named {
  name: string;
  nameEn?: string | null;
}

/** Locale- and campus-time-aware formatting. */
export function makeFormat(locale: Locale, tz: string) {
  const en = locale === 'en';
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const tenths = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const percentTenths = new Intl.NumberFormat(locale, {
    style: 'percent',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const size = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const conjunction = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });
  const instant = (iso: string) => formatInstant(Date.parse(iso), tz, locale);
  return {
    locale,
    tz,
    /** "2026年9月7日（周一）" / "Mon, Sep 7, 2026" */
    day: (day: string) => formatDay(day, locale),
    /** "9月7日 周一" / "Mon, Sep 7" */
    shortDay: (day: string) => {
      const [, m, d] = day.split('-').map(Number) as [number, number, number];
      const wd = weekday(day) - 1;
      return en
        ? `${EN_WEEKDAYS[wd]}, ${EN_MONTHS[m - 1]} ${d}`
        : `${m}月${d}日 周${ZH_WEEKDAYS[wd]}`;
    },
    /** "周一" / "Mon" */
    weekday: (day: string) =>
      (en ? EN_WEEKDAYS : ZH_WEEKDAYS.map((w) => `周${w}`))[weekday(day) - 1] ?? '',
    /** The weekday at an index of a weekly template: 0 = "周一" / "Mon". */
    weekdayAt: (index: number) => (en ? EN_WEEKDAYS[index] : `周${ZH_WEEKDAYS[index] ?? ''}`) ?? '',
    /** "9/7" */
    dayNumber: (day: string) => {
      const [, m, d] = day.split('-').map(Number) as [number, number, number];
      return `${m}/${d}`;
    },
    /** "2026年9月7日" / "Sep 7, 2026" (no weekday) */
    date: (day: string) => {
      const [y, m, d] = day.split('-').map(Number) as [number, number, number];
      return en ? `${EN_MONTHS[m - 1]} ${d}, ${y}` : `${y}年${m}月${d}日`;
    },
    /** "9月7日" / "Sep 7" */
    monthDay: (day: string) => {
      const [, m, d] = day.split('-').map(Number) as [number, number, number];
      return en ? `${EN_MONTHS[m - 1]} ${d}` : `${m}月${d}日`;
    },
    session: (s: { day: string; start: number; end: number }) => formatSession(s, locale),
    span: (s: { start: number; end: number }) => `${clock(s.start)}–${clock(s.end)}`,
    clock,
    instant,
    /** The campus day of an instant, as `day` formats it. */
    instantDay: (iso: string) => formatDay(zonedClock(Date.parse(iso), tz).day, locale),
    /** Name in the reader's language, falling back to the Chinese name. */
    name: (x: Named) => (en && x.nameEn ? x.nameEn : x.name),
    /** The other name of a bilingual entry (Chinese for English readers), if it has one. */
    otherName: (x: Named): string | null => (en ? (x.nameEn ? x.name : null) : (x.nameEn ?? null)),
    /**
     * "A、B、C" / "A, B, and C". Chinese enumerates with 、 alone: Intl's "和" would sit
     * right against a following number ("和1 名").
     */
    list: (items: readonly string[]) => (en ? conjunction.format(items) : items.join('、')),
    number: (n: number) => number.format(n),
    percent: (ratio: number) => percent.format(ratio),
    /** Always one decimal ("4.0"), for figures compared down a column. */
    tenths: (n: number) => tenths.format(n),
    /** "38.0%": always one decimal, for percentages compared down a column. */
    percentTenths: (ratio: number) => percentTenths.format(ratio),
    /** "820 B", "12.5 KB", "3 MB" (binary multiples, as file managers show them). */
    fileSize: (bytes: number) => {
      if (bytes < 1024) return `${number.format(bytes)} B`;
      const kb = bytes / 1024;
      const roundedKb = Math.round(kb * 10) / 10;
      if (roundedKb < 1024) return `${size.format(roundedKb)} KB`;
      return `${size.format(kb / 1024)} MB`;
    },
    /** Message parameters with instants rendered as campus wall time. */
    params: (params: Params | undefined): Params | undefined => {
      if (!params) return params;
      const out: Params = {};
      for (const [key, value] of Object.entries(params)) {
        out[key] =
          INSTANT_PARAMS.test(key) && typeof value === 'string' && !Number.isNaN(Date.parse(value))
            ? instant(value)
            : value;
      }
      return out;
    },
  };
}

export type Format = ReturnType<typeof makeFormat>;

export function useFormat(): Format {
  const { locale } = useI18n();
  const tz = currentCampusTz();
  return useMemo(() => makeFormat(locale, tz), [locale, tz]);
}

/** For code outside components (toasts from the query cache). */
export const formatNow = (): Format => makeFormat(currentLocale(), currentCampusTz());
