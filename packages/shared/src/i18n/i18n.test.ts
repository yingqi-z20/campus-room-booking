import { describe, expect, it } from 'vitest';
import { ERROR_STATUS, OUTCOME_REASONS, PHYSICAL_REASONS, RULE_REASONS } from '../errors.ts';
import {
  catalogs,
  formatDay,
  formatInstant,
  formatSession,
  interpolate,
  LOCALES,
  resolveLocale,
  translate,
} from './index.ts';

function keys(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string' || Array.isArray(node)) return [prefix];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    keys(v, prefix ? `${prefix}.${k}` : k),
  );
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();
}

describe('catalogs', () => {
  it('have identical keys and placeholders in every locale', () => {
    const reference = keys(catalogs['zh-CN']).sort();
    for (const locale of LOCALES) {
      expect(keys(catalogs[locale]).sort()).toEqual(reference);
      for (const key of reference) {
        const zh = translate('zh-CN', key);
        const other = translate(locale, key);
        if (zh !== key) expect(placeholders(other), `${locale} ${key}`).toEqual(placeholders(zh));
      }
    }
  });

  it('cover every error, reason and outcome code', () => {
    for (const locale of LOCALES) {
      for (const code of Object.keys(ERROR_STATUS)) {
        expect(translate(locale, `errors.${code}`)).not.toBe(`errors.${code}`);
      }
      for (const code of [...PHYSICAL_REASONS, ...RULE_REASONS]) {
        expect(translate(locale, `reasons.${code}`)).not.toBe(`reasons.${code}`);
      }
      for (const code of OUTCOME_REASONS) {
        expect(translate(locale, `outcomes.${code}`)).not.toBe(`outcomes.${code}`);
      }
    }
  });
});

describe('translate', () => {
  it('interpolates parameters and leaves unknown placeholders intact', () => {
    expect(interpolate('最多 {max} 项，{x}', { max: 300 })).toBe('最多 300 项，{x}');
    expect(translate('en', 'errors.TOO_MANY_ITEMS', { max: 300 })).toBe(
      'At most 300 items per operation.',
    );
    expect(translate('zh-CN', 'no.such.key')).toBe('no.such.key');
  });
});

describe('resolveLocale', () => {
  it('honours Accept-Language quality values', () => {
    expect(resolveLocale('en-US,en;q=0.9,zh;q=0.8')).toBe('en');
    expect(resolveLocale('fr-FR,zh-Hans;q=0.9,en;q=0.5')).toBe('zh-CN');
    expect(resolveLocale('en;q=0.4,zh-TW;q=0.6')).toBe('zh-CN');
    expect(resolveLocale('fr')).toBe('zh-CN');
    expect(resolveLocale('fr', 'en')).toBe('en');
    expect(resolveLocale(undefined)).toBe('zh-CN');
    expect(resolveLocale('en;q=0')).toBe('zh-CN');
  });
});

describe('formatting', () => {
  it('formats days, sessions and instants per locale', () => {
    expect(formatDay('2026-09-07', 'zh-CN')).toBe('2026年9月7日（周一）');
    expect(formatDay('2026-09-07', 'en')).toBe('Mon, Sep 7, 2026');
    expect(formatSession({ day: '2026-09-13', start: 480, end: 575 }, 'en')).toBe(
      'Sun, Sep 13, 2026 08:00–09:35',
    );
    expect(formatInstant(Date.parse('2026-09-07T00:30:00Z'), 'Asia/Shanghai', 'zh-CN')).toBe(
      '2026年9月7日（周一） 08:30',
    );
  });
});
