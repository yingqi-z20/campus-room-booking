import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { useI18n } from '../i18n/index.ts';
import { Button, cn } from './button.tsx';

/**
 * A table that scrolls sideways inside its card instead of widening the page. The wrapper is
 * positioned so visually hidden labels (`sr-only`, absolutely placed) stay inside it.
 */
export function Table({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('relative max-w-full overflow-x-auto', className)}>
      <table className="w-full min-w-max border-collapse text-sm">{children}</table>
    </div>
  );
}

export function Th({ className, children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      scope="col"
      className={cn(
        'border-b border-line bg-paper px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap text-muted first:pl-4 last:pr-4',
        className,
      )}
      {...rest}
    >
      {children}
    </th>
  );
}

export function Td({ className, children, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return (
    <td
      className={cn('border-b border-line px-3 py-2.5 align-top first:pl-4 last:pr-4', className)}
      {...rest}
    >
      {children}
    </td>
  );
}

/** Previous / next pager for page-numbered lists. */
export function Pager({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const { t } = useI18n();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm text-muted">
      <span>{t('common.pager.summary', { count: total })}</span>
      {pages > 1 ? (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="quiet"
            disabled={page <= 1}
            onClick={() => onPage(page - 1)}
            icon={<ChevronLeft className="size-4" aria-hidden />}
          >
            {t('common.pager.previous')}
          </Button>
          <span className="whitespace-nowrap">{t('common.pager.page', { page, pages })}</span>
          <Button
            size="sm"
            variant="quiet"
            disabled={page >= pages}
            onClick={() => onPage(page + 1)}
          >
            {t('common.pager.next')}
            <ChevronRight className="size-4" aria-hidden />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
