import {
  DEFAULT_LOCALE,
  isLocale,
  LOCALES,
  resolveLocale,
  translate,
  type Locale,
  type MessageKey,
  type Params,
} from '@rooms/shared';
import i18next from 'i18next';
import { useCallback } from 'react';
import { initReactI18next, useTranslation } from 'react-i18next';
import { pick, resources } from './resources.ts';

const STORAGE_KEY = 'rooms.locale';

/** The visitor's saved choice, else the browser's languages. */
function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // Storage may be unavailable (private mode); fall through.
  }
  return resolveLocale(navigator.languages.join(',') || navigator.language);
}

export const i18n = i18next.createInstance();

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale(),
  fallbackLng: DEFAULT_LOCALE,
  supportedLngs: [...LOCALES],
  interpolation: { escapeValue: false, prefix: '{', suffix: '}' },
  initAsync: false,
});
document.documentElement.lang = i18n.language;

/** Switches the interface language (the caller also saves it to the profile when signed in). */
export async function applyLocale(locale: Locale): Promise<void> {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Not persisted; the profile still keeps it for signed-in users.
  }
  document.documentElement.lang = locale;
  if (i18n.language !== locale) await i18n.changeLanguage(locale);
}

let adminMessages: Promise<void> | null = null;

/** Adds the administration catalogs, in both languages, before the first admin page renders. */
export function loadAdminMessages(): Promise<void> {
  adminMessages ??= import('./admin-resources.ts').then(
    ({ adminAreas }) => {
      for (const locale of LOCALES) {
        i18n.addResourceBundle(locale, 'translation', pick(adminAreas, locale), true, false);
      }
    },
    (err: unknown) => {
      adminMessages = null; // the next visit tries again
      throw err;
    },
  );
  return adminMessages;
}

export function currentLocale(): Locale {
  return isLocale(i18n.language) ? i18n.language : DEFAULT_LOCALE;
}

/**
 * `t` renders the web client's own messages; `tr` renders shared catalog entries chosen at
 * run time (error, reason, status and notification codes).
 */
export function useI18n() {
  const { t, i18n: instance } = useTranslation();
  const locale: Locale = isLocale(instance.language) ? instance.language : DEFAULT_LOCALE;
  const tr = useCallback(
    (key: MessageKey | (string & {}), params?: Params) => translate(locale, key, params),
    [locale],
  );
  return { t, tr, locale };
}
