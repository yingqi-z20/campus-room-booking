import type { BookingReason, ErrorCode, OutcomeReason } from '../errors.ts';
import type { ImportColumn, ImportIssueCode } from '../contracts/imports.ts';
import { clock, weekday, zonedClock } from '../schedule.ts';
import { en } from './en.ts';
import type { MessageKey, Messages } from './types.ts';
import { zhCN } from './zh-CN.ts';

export type { MessageKey, Messages } from './types.ts';
export { en, zhCN };

export const LOCALES = ['zh-CN', 'en'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'zh-CN';

export const catalogs: Record<Locale, Messages> = { 'zh-CN': zhCN, en };

// Compile-time coverage checks: every code has a message in the reference catalog.
type Assert<T extends true> = T;
export type _ErrorsCovered = Assert<ErrorCode extends keyof Messages['errors'] ? true : false>;
export type _ReasonsCovered = Assert<
  BookingReason extends keyof Messages['reasons'] ? true : false
>;
export type _OutcomesCovered = Assert<
  OutcomeReason extends keyof Messages['outcomes'] ? true : false
>;
export type _ImportIssuesCovered = Assert<
  ImportIssueCode extends keyof Messages['importIssues'] ? true : false
>;
export type _ImportColumnsCovered = Assert<
  ImportColumn extends keyof Messages['importColumns'] ? true : false
>;

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * Picks a supported locale from a preference such as "en", "zh-Hans" or a full
 * Accept-Language header ("en-US,en;q=0.9,zh;q=0.8").
 */
export function resolveLocale(
  input: string | null | undefined,
  fallback: Locale = DEFAULT_LOCALE,
): Locale {
  if (!input) return fallback;
  const ranked = input
    .split(',')
    .map((part, index) => {
      const [tag = '', ...attrs] = part.trim().split(';');
      const q = attrs.map((a) => /^\s*q=([\d.]+)\s*$/.exec(a)?.[1]).find(Boolean);
      return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), index };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { tag } of ranked) {
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN';
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
  }
  return fallback;
}

export type Params = Record<string, string | number>;

export function interpolate(template: string, params?: Params): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

export function lookup(messages: Messages, key: string): string | undefined {
  let node: unknown = messages;
  for (const part of key.split('.')) {
    if (node !== null && typeof node === 'object' && Object.hasOwn(node, part)) {
      node = (node as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return typeof node === 'string' ? node : undefined;
}

/** Renders a message; falls back to the reference locale, then to the key itself. */
export function translate(
  locale: Locale,
  key: MessageKey | (string & {}),
  params?: Params,
): string {
  return interpolate(lookup(catalogs[locale], key) ?? lookup(zhCN, key) ?? key, params);
}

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

/** "2026年9月7日（周一）" / "Mon, Sep 7, 2026" */
export function formatDay(day: string, locale: Locale): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const wd = catalogs[locale].weekdays.short[weekday(day) - 1] ?? '';
  return locale === 'en' ? `${wd}, ${EN_MONTHS[m - 1]} ${d}, ${y}` : `${y}年${m}月${d}日（${wd}）`;
}

export function formatSession(
  s: { day: string; start: number; end: number },
  locale: Locale,
): string {
  return `${formatDay(s.day, locale)} ${clock(s.start)}–${clock(s.end)}`;
}

/** An instant rendered as campus wall time, e.g. "2026年9月7日（周一） 08:00". */
export function formatInstant(ms: number, tz: string, locale: Locale): string {
  const { day, minute } = zonedClock(ms, tz);
  return `${formatDay(day, locale)} ${clock(minute)}`;
}

export { renderNotification, type RenderedNotification } from './notify.ts';
