import type { Restriction } from '@rooms/shared/contracts';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { pageParam, useSearchPatch, useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { Button, cn } from '../../ui/button.tsx';
import { Segmented } from '../../ui/field.tsx';
import { Card, EmptyState, ErrorState, Loading, PageHeader } from '../../ui/layout.tsx';
import { Pager } from '../../ui/table.tsx';
import type { Query } from './api.ts';
import { PersonFilter } from './user-combobox.tsx';
import { useRestrictions } from './users/api.ts';
import { LiftDialog, RestrictDialog, RestrictionItem } from './users/restriction-ui.tsx';

const PAGE_SIZE = 50;
type Show = 'active' | 'all';

export function RestrictionsPage() {
  const { t } = useI18n();
  useTitle(t('restrictions.title'));
  const [params, patch] = useSearchPatch();
  const show: Show = params.get('show') === 'all' ? 'all' : 'active';
  const userParam = params.get('userId');
  const userId = userParam && isId(userParam) ? userParam : null;
  const page = pageParam(params);
  const [creating, setCreating] = useState(false);
  const [lifting, setLifting] = useState<Restriction | null>(null);

  const query: Query = {
    page,
    pageSize: PAGE_SIZE,
    ...(show === 'active' ? { active: 'true' } : {}),
    ...(userId ? { userId } : {}),
  };

  return (
    <>
      <PageHeader
        title={t('restrictions.title')}
        description={t('restrictions.description')}
        actions={
          <Button
            variant="primary"
            icon={<Plus className="size-4" aria-hidden />}
            onClick={() => setCreating(true)}
          >
            {t('restrictions.create')}
          </Button>
        }
      />
      <Card padded={false}>
        <div className="flex flex-col gap-3 border-b border-line px-4 py-3 sm:flex-row sm:items-end sm:px-5">
          <div className="flex flex-col items-start gap-1 text-xs text-muted">
            <span aria-hidden>{t('restrictions.filter')}</span>
            <Segmented
              label={t('restrictions.filter')}
              value={show}
              onChange={(next) => patch({ show: next === 'all' ? 'all' : null })}
              options={[
                { value: 'active', label: t('restrictions.active') },
                { value: 'all', label: t('restrictions.all') },
              ]}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1 text-xs text-muted sm:w-72">
            <label htmlFor="restriction-person">{t('restrictions.person')}</label>
            <PersonFilter
              id="restriction-person"
              userId={userId}
              onChange={(id) => patch({ userId: id })}
            />
          </div>
        </div>
        <RestrictionList
          query={query}
          page={page}
          empty={
            show === 'active' && !userId ? t('restrictions.emptyActive') : t('restrictions.empty')
          }
          onPage={(p) => patch({ page: p === 1 ? null : String(p) })}
          onLift={setLifting}
        />
      </Card>
      {creating ? <RestrictDialog onClose={() => setCreating(false)} /> : null}
      {lifting ? <LiftDialog restriction={lifting} onClose={() => setLifting(null)} /> : null}
    </>
  );
}

/** One person to filter by: a search box, or the chosen person with a button to clear. */
function RestrictionList({
  query,
  page,
  empty,
  onPage,
  onLift,
}: {
  query: Query;
  page: number;
  empty: string;
  onPage: (page: number) => void;
  onLift: (r: Restriction) => void;
}) {
  const { t } = useI18n();
  const list = useRestrictions(query);
  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { items, total } = list.data;
  if (items.length === 0) return <EmptyState title={empty} />;
  return (
    <>
      <ul
        aria-label={t('restrictions.title')}
        className={cn('divide-y divide-line', list.isPlaceholderData && 'opacity-60')}
      >
        {items.map((r) => (
          <RestrictionItem key={r.id} restriction={r} showPerson onLift={onLift} />
        ))}
      </ul>
      <div className="border-t border-line">
        <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={onPage} />
      </div>
    </>
  );
}
