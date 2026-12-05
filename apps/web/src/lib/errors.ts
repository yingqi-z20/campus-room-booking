import { lookup, catalogs, translate, type Locale } from '@rooms/shared';
import { i18n } from '../i18n/index.ts';
import { formatNow, type Format } from '../i18n/format.ts';
import { ApiError } from './api.ts';

/** A message for an error from the API (or anything thrown), in the reader's language. */
export function errorMessage(err: unknown, format: Format = formatNow()): string {
  const locale: Locale = format.locale;
  if (err instanceof ApiError) {
    if (err.code === 'NETWORK') return i18n.t('common.states.networkError', { lng: locale });
    const key = `errors.${err.code}`;
    if (lookup(catalogs[locale], key) ?? lookup(catalogs['zh-CN'], key)) {
      return translate(locale, key, format.params(err.params));
    }
  }
  return i18n.t('common.states.unknownError', { lng: locale });
}

/** Field-level problems of a VALIDATION_FAILED response, keyed by dotted path. */
export function fieldIssues(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError) || err.code !== 'VALIDATION_FAILED') return {};
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    out[issue.path] ??= issue.message ?? issue.code;
  }
  return out;
}
