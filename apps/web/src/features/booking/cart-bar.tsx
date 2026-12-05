import { ArrowRight, ListChecks } from 'lucide-react';
import { useI18n } from '../../i18n/index.ts';
import { LinkButton } from '../../ui/button.tsx';
import { useCart } from './cart.ts';

/** Floating reminder of the booking list, with the way to the booking form. */
export function CartBar() {
  const { t } = useI18n();
  const cart = useCart();
  return (
    <div className="no-print pointer-events-none sticky bottom-3 z-20 mt-6 flex justify-center">
      {/* The live region stays mounted so screen readers hear the count change. */}
      <div role="status" className="sr-only">
        {cart.rows.length > 0 ? t('rooms.calendar.cart', { count: cart.rows.length }) : ''}
      </div>
      {cart.rows.length > 0 ? (
        <div className="pointer-events-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-3 rounded-xl border border-brand/30 bg-surface/95 px-4 py-2.5 shadow-lg backdrop-blur">
          <p className="flex items-center gap-2 text-sm text-ink" aria-hidden>
            <ListChecks className="size-4 text-brand" />
            {t('rooms.calendar.cart', { count: cart.rows.length })}
          </p>
          <LinkButton to="/book" variant="primary" size="sm">
            {t('rooms.calendar.continue')}
            <ArrowRight className="size-4" aria-hidden />
          </LinkButton>
        </div>
      ) : null}
    </div>
  );
}
