import { LOCALES } from '@rooms/shared';
import { useChangeLocale } from '../../app/account.ts';
import { useI18n } from '../../i18n/index.ts';
import { Segmented } from '../../ui/field.tsx';

/** The language choice for pages without the app shell (sign-in, check-in). */
export function LanguageSwitch() {
  const { t, locale } = useI18n();
  const changeLocale = useChangeLocale();
  return (
    <Segmented
      size="sm"
      label={t('common.language.label')}
      value={locale}
      onChange={changeLocale}
      options={LOCALES.map((l) => ({
        value: l,
        label: <span lang={l}>{t(`common.language.${l}`)}</span>,
      }))}
    />
  );
}
