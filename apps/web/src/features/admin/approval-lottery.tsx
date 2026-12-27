import type {
  ApprovalItem,
  LotteryEntry,
  LotteryPlan,
  LotteryResult,
} from '@rooms/shared/contracts';
import { Shuffle } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { Badge } from '../../ui/badge.tsx';
import { Button } from '../../ui/button.tsx';
import { Modal } from '../../ui/dialog.tsx';
import { Checkbox } from '../../ui/field.tsx';
import { ErrorState, Loading, Notice } from '../../ui/layout.tsx';
import { useApplyLottery, useLotteryPlan } from './api.ts';

export function LotteryDialog({
  chosen,
  onApplied,
  onClose,
}: {
  chosen: ApprovalItem[];
  onApplied: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ids = chosen.map((b) => b.id);
  const preview = useLotteryPlan(ids);
  const apply = useApplyLottery();
  const content = useRef<HTMLDivElement>(null);
  const [offline, setOffline] = useState(false);
  const [reviewedToken, setReviewedToken] = useState<string | null>(null);
  const stale = isApiError(apply.error, 'STALE_PLAN');
  // BUSY guarantees no commit. A lost response or gateway error does not.
  const uncertain =
    apply.isError &&
    (!isApiError(apply.error) ||
      apply.error.status === 0 ||
      (apply.error.status >= 500 && apply.error.code !== 'BUSY'));
  const blocked = uncertain || isApiError(apply.error, 'FORBIDDEN');
  const canDraw = !apply.data && !blocked && preview.isSuccess && preview.data.groups.length > 0;
  const refreshing = preview.fetchStatus !== 'idle';
  const reviewed = reviewedToken === preview.data?.token;
  const disabled = refreshing || apply.isPending || (stale && !reviewed);

  // The modal keeps its scroll position when the roster or the result replaces the preview.
  useLayoutEffect(() => {
    if (apply.error || apply.data) content.current?.scrollIntoView({ block: 'start' });
  }, [apply.error, apply.data, refreshing]);

  const confirm = () => {
    if (!canDraw || disabled) return;
    if (!navigator.onLine) {
      content.current?.scrollIntoView({ block: 'start' });
      setOffline(true);
      return;
    }
    setOffline(false);
    apply.mutate(
      { ids, token: preview.data.token },
      {
        onSuccess: onApplied,
        onError: (err) => {
          if (isApiError(err, 'STALE_PLAN')) {
            // A second click from the original confirmation must not accept a new roster.
            setReviewedToken(null);
            void preview.refetch();
          }
        },
      },
    );
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !apply.isPending) onClose();
      }}
      title={apply.data ? t('approvals.drawResult') : t('approvals.lottery')}
      description={!apply.data && !blocked ? t('approvals.drawHelp') : undefined}
      size="lg"
      footer={
        <>
          {canDraw && stale && !refreshing && (
            <Checkbox
              className="mr-auto w-full sm:w-auto"
              label={t('approvals.drawReviewed')}
              checked={reviewed}
              onChange={(on) => setReviewedToken(on ? preview.data.token : null)}
            />
          )}
          <Button disabled={apply.isPending} onClick={onClose}>
            {canDraw ? t('common.actions.cancel') : t('common.actions.close')}
          </Button>
          {canDraw && (
            <Button
              variant="primary"
              icon={<Shuffle className="size-4" aria-hidden />}
              loading={apply.isPending}
              disabled={disabled}
              onClick={confirm}
            >
              {t('approvals.drawConfirm')}
            </Button>
          )}
        </>
      }
    >
      {refreshing || preview.isPending ? (
        <Loading />
      ) : preview.isError ? (
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      ) : (
        <div ref={content} className="scroll-mt-4 space-y-4">
          {stale ? <Notice tone="warm">{t('approvals.drawChanged')}</Notice> : null}
          {offline ? (
            <Notice tone="warm">{t('approvals.drawOffline')}</Notice>
          ) : isApiError(apply.error, 'CSRF_FAILED') ? (
            <Notice tone="warm">{t('approvals.drawSessionChanged')}</Notice>
          ) : apply.isError && !stale ? (
            <Notice tone="danger">
              {uncertain ? t('approvals.drawUnknown') : errorMessage(apply.error)}
            </Notice>
          ) : null}
          {!blocked && <Roster plan={preview.data} chosen={chosen} result={apply.data} />}
        </div>
      )}
    </Modal>
  );
}

function Roster({
  plan,
  chosen,
  result,
}: {
  plan: LotteryPlan;
  chosen: ApprovalItem[];
  result?: LotteryResult;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const winners = new Set(result?.groups.flatMap((g) => g.approved));
  const total = plan.groups.reduce((sum, group) => sum + group.length, 0);
  const displaced = new Set(result?.superseded);
  const affected = plan.affected.filter((b) => !result || displaced.has(b.id));
  const skipped = chosen.filter(
    (b) => plan.skipped.includes(b.id) && !plan.affected.some((item) => item.id === b.id),
  );
  const label = (b: LotteryEntry) =>
    `${b.room.code} · ${format.session(b)} · ${b.applicant.name} (${b.applicant.username})`;
  return (
    <>
      {result ? (
        <Notice
          tone="brand"
          title={t('approvals.drawSummary', {
            approved: winners.size,
            rejected: total - winners.size,
          })}
        >
          <span className="break-all text-xs">{t('approvals.drawId', { id: result.drawId })}</span>
        </Notice>
      ) : total === 0 ? (
        <Notice>{t('approvals.drawEmpty')}</Notice>
      ) : (
        <p className="text-sm font-medium text-ink">
          {t('approvals.drawTotal', { groups: plan.groups.length, total })}
        </p>
      )}
      {skipped.length > 0 && !result ? (
        <Notice title={t('approvals.drawSkipped')}>
          <ul>
            {skipped.map((b) => (
              <li className="break-words" key={b.id}>
                {label(b)}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {affected.length > 0 ? (
        <Notice
          tone="warm"
          title={
            result
              ? t('approvals.drawDisplaced', { affected: affected.length })
              : t('approvals.drawAffected')
          }
        >
          <ul>
            {affected.map((b) => (
              <li className="break-words" key={b.id}>
                {label(b)}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {plan.groups.map((group, index) => {
        const first = group[0]!;
        return (
          <section key={first.id} className="overflow-hidden rounded-lg border border-line">
            <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 bg-paper px-3 py-2 text-sm">
              <Badge>{t('approvals.drawGroup', { number: index + 1, total: group.length })}</Badge>
              <span className="min-w-0 break-words font-medium text-ink">
                {first.room.code} · {format.name(first.room)}
              </span>
              <span className="text-xs text-muted sm:ml-auto">{format.day(first.day)}</span>
            </h3>
            <ul className="divide-y divide-line text-sm">
              {group.map((b) => (
                <li className="flex items-center gap-3 px-3 py-2.5" key={b.id}>
                  <div className="grid min-w-0 flex-1 grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1 sm:grid-cols-[6rem_minmax(0,1fr)_auto]">
                    <span className="text-xs text-muted tabular-nums sm:text-sm sm:text-ink">
                      {format.span(b)}
                    </span>
                    <span className="order-first col-span-2 min-w-0 break-words text-ink sm:order-none sm:col-span-1">
                      {b.applicant.name}{' '}
                      <span className="font-mono text-xs text-muted">{b.applicant.username}</span>
                    </span>
                    <span className="text-xs text-muted">
                      {t('common.units.people', { count: b.attendees })}
                    </span>
                  </div>
                  {result ? (
                    winners.has(b.id) ? (
                      <Badge tone="brand">{t('approvals.drawWon')}</Badge>
                    ) : (
                      <Badge tone="neutral">{t('approvals.drawLost')}</Badge>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}
