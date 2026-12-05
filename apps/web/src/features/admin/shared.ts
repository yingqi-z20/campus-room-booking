import { catalogs, lookup } from '@rooms/shared';
import type { ItemResults } from '@rooms/shared/contracts';
import { toast } from 'sonner';
import { useI18n } from '../../i18n/index.ts';

/** The text of a failure code from a bulk action (decisions, booking reasons, errors). */
export function useCodeText() {
  const { tr, locale } = useI18n();
  return (code: string | null): string => {
    if (!code) return '';
    for (const section of ['decisions', 'reasons', 'errors']) {
      const key = `${section}.${code}`;
      if (lookup(catalogs[locale], key)) return tr(key);
    }
    return code;
  };
}

/** Toasts the outcome of a bulk action: how many succeeded, and why the others did not. */
export function useReportResults() {
  const { t, locale } = useI18n();
  const codeText = useCodeText();
  return (res: ItemResults, success: (count: number) => string) => {
    if (res.succeeded > 0) toast.success(success(res.succeeded));
    if (res.failed > 0) {
      const counts = new Map<string, number>();
      for (const r of res.results) {
        if (!r.ok) counts.set(r.code ?? '', (counts.get(r.code ?? '') ?? 0) + 1);
      }
      const reasons = [...counts]
        .map(([code, n]) => `${codeText(code) || code} × ${n}`)
        .join(locale === 'en' ? '; ' : '；');
      toast.warning(t('admin.common.failed', { count: res.failed, reasons }));
    }
  };
}
