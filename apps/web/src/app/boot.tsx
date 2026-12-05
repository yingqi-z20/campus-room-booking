import { LoaderCircle } from 'lucide-react';
import { useI18n } from '../i18n/index.ts';
import { makeFormat } from '../i18n/format.ts';
import { errorMessage } from '../lib/errors.ts';
import { Button } from '../ui/button.tsx';

/** Shown while the first session request is on its way. */
export function Splash() {
  const { t } = useI18n();
  return (
    <div
      role="status"
      className="flex min-h-dvh items-center justify-center gap-2 text-sm text-muted"
    >
      <LoaderCircle className="size-5 animate-spin" aria-hidden />
      {t('common.states.loading')}
    </div>
  );
}

/** The app cannot start without a session response (server down, network gone). */
export function BootError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t, locale } = useI18n();
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-base font-medium text-ink">{t('common.states.loadFailed')}</p>
      <p className="max-w-md text-sm text-muted">
        {errorMessage(error, makeFormat(locale, 'Asia/Shanghai'))}
      </p>
      <Button variant="primary" onClick={onRetry}>
        {t('common.actions.retry')}
      </Button>
    </div>
  );
}
