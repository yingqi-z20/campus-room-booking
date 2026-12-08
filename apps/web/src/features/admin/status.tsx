import { zonedClock } from '@rooms/shared';
import type { JobRun, MailDigest, MailStatus, SystemStatus } from '@rooms/shared/contracts';
import { CircleAlert, CircleCheck, CircleMinus, RefreshCw, RotateCcw, Send } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useUser } from '../../app/session.tsx';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { useCampusNow } from '../../lib/now.ts';
import { Badge, type Tone } from '../../ui/badge.tsx';
import { Button, cn } from '../../ui/button.tsx';
import { Field, Input } from '../../ui/field.tsx';
import { Card, Facts, Notice, PageHeader, QueryView } from '../../ui/layout.tsx';
import { Table, Td, Th } from '../../ui/table.tsx';
import { useRetryMail, useSystemStatus, useTestMail } from './api.ts';

const STATUS_TONE: Record<MailStatus, Tone> = {
  open: 'muted',
  sending: 'info',
  retry: 'warm',
  sent: 'brand',
  failed: 'danger',
  skipped: 'neutral',
};
const KNOWN_JOBS = [
  'heartbeat',
  'mail',
  'expire-pending',
  'no-shows',
  'cleanup',
  'sweep-attachments',
] as const;
type KnownJob = (typeof KNOWN_JOBS)[number];
const isKnownJob = (name: string): name is KnownJob =>
  (KNOWN_JOBS as readonly string[]).includes(name);
const SKIP_REASONS = [
  'mail_disabled',
  'account_disabled',
  'no_email',
  'invalid_email',
  'domain_not_allowed',
  'opted_out',
  'empty',
] as const;
type SkipReason = (typeof SKIP_REASONS)[number];
const isSkipReason = (code: string): code is SkipReason =>
  (SKIP_REASONS as readonly string[]).includes(code);

/** Recent instants, short: "12:26:31" today, "12月3日 09:15" earlier, a full date before this year. */
function useWhen() {
  const format = useFormat();
  const today = useCampusNow().day;
  const clock = useMemo(
    () =>
      new Intl.DateTimeFormat(format.locale, {
        timeZone: format.tz,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }),
    [format.locale, format.tz],
  );
  return (iso: string) => {
    const ms = Date.parse(iso);
    const { day } = zonedClock(ms, format.tz);
    const time = clock.format(ms);
    if (day === today) return time;
    const date = day.slice(0, 4) === today.slice(0, 4) ? format.monthDay(day) : format.date(day);
    return `${date} ${time.slice(0, 5)}`;
  };
}

export function StatusPage() {
  const { t } = useI18n();
  const format = useFormat();
  useTitle(t('systemStatus.title'));
  const status = useSystemStatus();
  return (
    <>
      <PageHeader
        title={t('systemStatus.title')}
        description={t('systemStatus.description')}
        actions={
          <>
            {status.data ? (
              <span className="text-xs text-muted">
                {t('systemStatus.checkedAt', { time: format.instant(status.data.now) })}
              </span>
            ) : null}
            <Button
              icon={<RefreshCw className="size-4" aria-hidden />}
              loading={status.isFetching}
              onClick={() => void status.refetch()}
            >
              {t('systemStatus.refresh')}
            </Button>
          </>
        }
      />
      <QueryView query={status}>{(data) => <StatusBody data={data} />}</QueryView>
    </>
  );
}

function StatusBody({ data }: { data: SystemStatus }) {
  const { t } = useI18n();
  const format = useFormat();
  const when = useWhen();
  const { worker, mail } = data;
  const c = mail.counts;
  const waiting = c.open + c.sending + c.retry;
  return (
    <div className="flex flex-col gap-5">
      <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Tile
          label={t('systemStatus.worker.label')}
          state={worker.alive ? 'good' : 'bad'}
          value={worker.alive ? t('systemStatus.worker.alive') : t('systemStatus.worker.down')}
          detail={
            worker.lastSeenAt
              ? t('systemStatus.worker.lastSeen', { time: when(worker.lastSeenAt) })
              : t('systemStatus.worker.never')
          }
        />
        <Tile
          label={t('systemStatus.mail.label')}
          state={mail.enabled ? 'good' : 'off'}
          value={mail.enabled ? t('systemStatus.mail.on') : t('systemStatus.mail.off')}
          detail={mail.enabled ? (mail.from ?? '') : t('systemStatus.mail.offHint')}
        />
        <Tile
          label={t('systemStatus.mail.queue')}
          value={format.number(waiting)}
          detail={t('systemStatus.mail.queueHint', { count: waiting })}
        />
        <Tile
          label={t('systemStatus.mail.week')}
          value={format.number(c.sent)}
          detail={t('systemStatus.mail.weekDetail', {
            failed: format.number(c.failed),
            skipped: format.number(c.skipped),
          })}
        />
      </dl>
      {worker.alive ? null : <Notice tone="danger">{t('systemStatus.worker.downHint')}</Notice>}
      <MailCard data={data} />
      <JobsCard jobs={data.jobs} />
    </div>
  );
}

/** A headline figure; `state` adds an icon so the state never rests on colour alone. */
function Tile({
  label,
  value,
  detail,
  state,
}: {
  label: string;
  value: string;
  detail: ReactNode;
  state?: 'good' | 'bad' | 'off';
}) {
  const icon =
    state === 'good' ? (
      <CircleCheck className="size-5 shrink-0 text-brand" aria-hidden />
    ) : state === 'bad' ? (
      <CircleAlert className="size-5 shrink-0 text-danger" aria-hidden />
    ) : state === 'off' ? (
      <CircleMinus className="size-5 shrink-0 text-faint" aria-hidden />
    ) : null;
  return (
    <div className="flex min-w-0 flex-col rounded-xl border border-line bg-surface px-4 py-3.5">
      <dt className="text-sm text-muted">{label}</dt>
      <dd
        className={cn(
          'mt-1.5 flex items-center gap-2 text-2xl font-semibold tracking-tight',
          state === 'bad' ? 'text-danger' : 'text-ink',
        )}
      >
        {icon}
        <span className={cn(state ? 'text-lg' : 'tabular-nums')}>{value}</span>
      </dd>
      <dd className="mt-1 text-xs leading-relaxed break-all text-muted">{detail}</dd>
    </div>
  );
}

function MailCard({ data }: { data: SystemStatus }) {
  const { t } = useI18n();
  const format = useFormat();
  const { mail } = data;
  const retry = useRetryMail();
  const failed = mail.problems.filter((p) => p.status === 'failed');

  const resend = async (ids: string[]) => {
    try {
      const { requeued } = await retry.mutateAsync(ids);
      if (requeued > 0) toast.success(t('systemStatus.mail.retried', { count: requeued }));
      else toast.info(t('systemStatus.mail.retriedNone'));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Card title={t('systemStatus.mail.title')} padded={false}>
      <div className="grid gap-5 px-4 py-4 sm:px-5 lg:grid-cols-2">
        <div className="space-y-4">
          <Facts
            items={[
              [t('systemStatus.mail.from'), mail.from ?? '—'],
              [
                t('systemStatus.mail.domains'),
                mail.recipientDomains.length > 0
                  ? format.list(mail.recipientDomains)
                  : t('systemStatus.mail.anyDomain'),
              ],
            ]}
          />
          <div>
            <dl
              className="flex flex-wrap gap-x-5 gap-y-2"
              aria-label={t('systemStatus.mail.status')}
            >
              {(['open', 'sending', 'retry', 'sent', 'failed', 'skipped'] as const).map((s) => (
                <div key={s} className="flex items-baseline gap-1.5">
                  <dt className="text-sm text-muted">{t(`systemStatus.mail.statuses.${s}`)}</dt>
                  <dd
                    className={cn(
                      'text-base font-semibold tabular-nums',
                      s === 'failed' && mail.counts.failed > 0 ? 'text-danger' : 'text-ink',
                    )}
                  >
                    {format.number(mail.counts[s])}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="mt-1.5 text-xs text-muted">{t('systemStatus.mail.countsNote')}</p>
          </div>
        </div>
        {mail.enabled ? <TestMail /> : null}
      </div>
      <div className="flex flex-wrap items-start justify-between gap-3 border-t border-line px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ink">{t('systemStatus.mail.problems')}</h3>
          <p className="mt-0.5 text-xs text-muted">{t('systemStatus.mail.problemsHint')}</p>
        </div>
        {failed.length > 0 ? (
          <Button
            size="sm"
            icon={<RotateCcw className="size-4" aria-hidden />}
            loading={retry.isPending}
            onClick={() => void resend(failed.map((p) => p.id))}
          >
            {t('systemStatus.mail.retryAll', { count: failed.length })}
          </Button>
        ) : null}
      </div>
      {mail.problems.length === 0 ? (
        <p className="border-t border-line px-4 py-6 text-center text-sm text-muted sm:px-5">
          {t('systemStatus.mail.noProblems')}
        </p>
      ) : (
        <Table className="border-t border-line">
          <thead>
            <tr>
              <Th>{t('systemStatus.mail.recipient')}</Th>
              <Th className="hidden md:table-cell">{t('systemStatus.mail.status')}</Th>
              <Th className="hidden text-right md:table-cell">{t('systemStatus.mail.attempts')}</Th>
              <Th className="hidden text-right md:table-cell">
                {t('systemStatus.mail.notifications')}
              </Th>
              <Th className="hidden md:table-cell">{t('systemStatus.mail.reason')}</Th>
              <Th className="hidden md:table-cell">{t('systemStatus.mail.updated')}</Th>
              <Th className="w-12">
                <span className="sr-only">{t('systemStatus.mail.retry')}</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {mail.problems.map((p) => (
              <ProblemRow
                key={p.id}
                digest={p}
                busy={retry.isPending}
                onRetry={() => void resend([p.id])}
              />
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function ProblemRow({
  digest: p,
  busy,
  onRetry,
}: {
  digest: MailDigest;
  busy: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const format = useFormat();
  const when = useWhen();
  const coded = p.lastError !== null && isSkipReason(p.lastError);
  const reason = p.lastError
    ? isSkipReason(p.lastError)
      ? t(`systemStatus.mail.reasons.${p.lastError}`)
      : p.lastError
    : '—';
  const reasonClass = cn(
    'text-xs break-words',
    p.status === 'failed' ? 'text-danger' : 'text-muted',
    p.lastError && !coded && 'font-mono',
  );
  const badge = (
    <Badge tone={STATUS_TONE[p.status]}>{t(`systemStatus.mail.statuses.${p.status}`)}</Badge>
  );
  return (
    <tr>
      <Td className="min-w-0 md:min-w-36">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-ink">{p.user.name}</span>
          <span className="md:hidden">{badge}</span>
        </div>
        {p.user.name !== p.user.username ? (
          <div className="text-xs text-muted">{p.user.username}</div>
        ) : null}
        {/* Phones: the other columns, stacked. */}
        <div className="mt-1 space-y-0.5 md:hidden">
          <div className={reasonClass}>{reason}</div>
          <div className="text-xs text-muted">
            {[
              t('systemStatus.mail.attemptsMeta', { count: p.attempts }),
              t('systemStatus.mail.notificationsMeta', { count: p.notifications }),
              t('systemStatus.mail.updatedMeta', { time: when(p.updatedAt) }),
            ].join(' · ')}
          </div>
        </div>
      </Td>
      <Td className="hidden md:table-cell">{badge}</Td>
      <Td className="hidden text-right text-muted tabular-nums md:table-cell">
        {format.number(p.attempts)}
      </Td>
      <Td className="hidden text-right text-muted tabular-nums md:table-cell">
        {format.number(p.notifications)}
      </Td>
      <Td className={cn('hidden max-w-96 min-w-48 md:table-cell', reasonClass)}>{reason}</Td>
      <Td className="hidden text-xs whitespace-nowrap text-muted tabular-nums md:table-cell">
        {when(p.updatedAt)}
      </Td>
      <Td className="w-12 py-1.5">
        {p.status === 'failed' ? (
          <Button
            variant="quiet"
            size="sm"
            className="w-8 px-0"
            aria-label={t('systemStatus.mail.retryOne', { name: p.user.name })}
            title={t('systemStatus.mail.retryOne', { name: p.user.name })}
            disabled={busy}
            icon={<RotateCcw className="size-4" aria-hidden />}
            onClick={onRetry}
          />
        ) : null}
      </Td>
    </tr>
  );
}

function TestMail() {
  const { t } = useI18n();
  const user = useUser();
  const send = useTestMail();
  const [to, setTo] = useState('');
  const [error, setError] = useState<string | undefined>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (send.isPending) return;
    setError(undefined);
    try {
      const res = await send.mutateAsync(to.trim() ? { to: to.trim() } : {});
      toast.success(t('systemStatus.mail.testSent', { to: res.to }));
    } catch (err) {
      if (
        isApiError(err, 'VALIDATION_FAILED') ||
        isApiError(err, 'RECIPIENT_NOT_ALLOWED') ||
        isApiError(err, 'EMAIL_MISSING')
      ) {
        setError(
          isApiError(err, 'VALIDATION_FAILED') ? t('common.form.invalid') : errorMessage(err),
        );
      } else toast.error(errorMessage(err));
    }
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void submit(e)}
      className="rounded-lg border border-line bg-paper p-4"
    >
      <h3 className="text-sm font-semibold text-ink">{t('systemStatus.mail.test')}</h3>
      <p className="mt-1 text-xs leading-relaxed text-muted">{t('systemStatus.mail.testHint')}</p>
      <div className="mt-3 flex flex-wrap items-start gap-2">
        <Field
          label={t('systemStatus.mail.testTo')}
          error={error}
          className="min-w-0 flex-1 basis-56"
        >
          {(control) => (
            <Input
              {...control}
              type="email"
              autoComplete="email"
              value={to}
              placeholder={user?.email ?? ''}
              onChange={(e) => setTo(e.target.value)}
            />
          )}
        </Field>
        <Button
          type="submit"
          className="mt-7"
          icon={<Send className="size-4" aria-hidden />}
          loading={send.isPending}
        >
          {t('systemStatus.mail.testSend')}
        </Button>
      </div>
    </form>
  );
}

function JobsCard({ jobs }: { jobs: readonly JobRun[] }) {
  const { t } = useI18n();
  const format = useFormat();
  const when = useWhen();
  // Known jobs in a fixed order, then anything else the worker records.
  const ordered = [
    ...KNOWN_JOBS.map((name) => jobs.find((j) => j.name === name)).filter((j) => j !== undefined),
    ...jobs.filter((j) => !isKnownJob(j.name)),
  ];
  return (
    <Card title={t('systemStatus.jobs.title')} padded={false}>
      {ordered.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted sm:px-5">
          {t('systemStatus.jobs.empty')}
        </p>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t('systemStatus.jobs.job')}</Th>
              <Th className="hidden md:table-cell">{t('systemStatus.jobs.every')}</Th>
              <Th>{t('systemStatus.jobs.lastRun')}</Th>
              <Th className="hidden sm:table-cell">{t('systemStatus.jobs.result')}</Th>
              <Th className="hidden text-right md:table-cell">{t('systemStatus.jobs.runs')}</Th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((job) => {
              const known = isKnownJob(job.name) ? job.name : null;
              const running =
                job.lastStartedAt !== null &&
                (job.lastFinishedAt === null || job.lastStartedAt > job.lastFinishedAt);
              const result = running ? (
                <Badge tone="info">{t('systemStatus.jobs.running')}</Badge>
              ) : job.lastStatus === 'error' ? (
                <Badge tone="danger">{t('systemStatus.jobs.error')}</Badge>
              ) : job.lastStatus === 'ok' ? (
                <Badge tone="brand">{t('systemStatus.jobs.ok')}</Badge>
              ) : null;
              return (
                <tr key={job.name}>
                  <Td className="min-w-0 sm:min-w-56">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium text-ink">
                        {known ? t(`systemStatus.jobs.names.${known}`) : job.name}
                      </span>
                      {result ? <span className="sm:hidden">{result}</span> : null}
                    </div>
                    {known ? (
                      <div className="mt-0.5 text-xs text-muted">
                        {t(`systemStatus.jobs.about.${known}`)}
                        <span className="md:hidden">
                          {' · '}
                          {t(`systemStatus.jobs.everyText.${known}`)}
                        </span>
                      </div>
                    ) : null}
                    {job.lastStatus === 'error' && job.lastError ? (
                      <div className="mt-1 font-mono text-xs break-words text-danger">
                        {job.lastError}
                      </div>
                    ) : null}
                  </Td>
                  <Td className="hidden text-xs whitespace-nowrap text-muted md:table-cell">
                    {known ? t(`systemStatus.jobs.everyText.${known}`) : '—'}
                  </Td>
                  <Td className="text-xs whitespace-nowrap text-muted tabular-nums">
                    {job.lastFinishedAt ? when(job.lastFinishedAt) : t('systemStatus.jobs.never')}
                  </Td>
                  <Td className="hidden sm:table-cell">
                    {result ?? <span className="text-faint">—</span>}
                  </Td>
                  <Td className="hidden text-right text-muted tabular-nums md:table-cell">
                    {format.number(job.runs)}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
