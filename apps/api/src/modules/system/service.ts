import {
  MAIL_STATUSES,
  type JobRun,
  type MailDigest,
  type MailRetryRequest,
  type MailStatus,
  type MailTestRequest,
  type SystemStatus,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor, CurrentUser } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { loadAccess, recheckSchoolAdmin, requireSchoolAdmin } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { rateHit } from '../auth/rate-limit.ts';
import { composeTestMail } from '../mail/digest.ts';
import { checkRecipient, createSmtpMailer, messageHost, type Mailer } from '../mail/transport.ts';
import { uuidv7 } from '../../lib/ids.ts';

/** A worker counts as alive with a heartbeat this recent. */
export const WORKER_ALIVE_SECONDS = 120;
export const HEARTBEAT_JOB = 'heartbeat';
const TEST_MAILS_PER_HOUR = 10;

interface DigestRow {
  id: string;
  user_id: string;
  username: string;
  name: string;
  status: MailStatus;
  attempts: number;
  notifications: number;
  send_after: Date;
  sent_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

const toDigest = (r: DigestRow): MailDigest => ({
  id: r.id,
  user: { id: r.user_id, username: r.username, name: r.name },
  status: r.status,
  attempts: r.attempts,
  notifications: r.notifications,
  sendAfter: r.send_after.toISOString(),
  sentAt: r.sent_at?.toISOString() ?? null,
  lastError: r.last_error,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

/** Whether a worker process has reported in recently (for readiness and the status page). */
export async function workerHeartbeat(
  q: Queryable,
): Promise<{ lastSeenAt: Date | null; alive: boolean }> {
  const row = await q.one<{ at: Date | null; alive: boolean }>(sql`
    select last_finished_at as at,
           coalesce(last_finished_at > app_now() - make_interval(secs => ${WORKER_ALIVE_SECONDS}), false)
             as alive
    from job_runs where name = ${HEARTBEAT_JOB}`);
  return { lastSeenAt: row?.at ?? null, alive: row?.alive ?? false };
}

/** Mail delivery and background jobs at a glance (university administrators). */
export async function systemStatus(ctx: AppContext, viewerId: string): Promise<SystemStatus> {
  const db = ctx.db;
  requireSchoolAdmin(await loadAccess(db, viewerId));
  const [counts, problems, jobs, worker, now] = await Promise.all([
    db.query<{ status: MailStatus; n: number }>(sql`
      select status, count(*)::int as n from email_outbox
      where status in ('open', 'sending', 'retry') or updated_at > app_now() - interval '7 days'
      group by status`),
    db.query<DigestRow>(sql`
      select o.id, o.user_id, u.username, u.name, o.status, o.attempts,
             (select count(*) from notifications n where n.email_id = o.id)::int as notifications,
             o.send_after, o.sent_at, o.last_error, o.created_at, o.updated_at
      from email_outbox o join users u on u.id = o.user_id
      where o.status = 'retry'
         or (o.status = 'failed' and o.updated_at > app_now() - interval '30 days')
         or (o.status = 'skipped' and o.updated_at > app_now() - interval '7 days'
             and o.last_error not in ('opted_out', 'empty'))
      order by o.updated_at desc, o.id desc limit 50`),
    db.query<{
      name: string;
      last_started_at: Date | null;
      last_finished_at: Date | null;
      last_status: JobRun['lastStatus'];
      last_error: string | null;
      runs: number;
    }>(sql`select * from job_runs order by name`),
    workerHeartbeat(db),
    db.one<{ now: Date }>(sql`select app_now() as now`),
  ]);
  const byStatus = Object.fromEntries(MAIL_STATUSES.map((s) => [s, 0])) as Record<
    MailStatus,
    number
  >;
  for (const c of counts) byStatus[c.status] = c.n;
  return {
    mail: {
      enabled: ctx.config.mail.enabled,
      from: ctx.config.mail.from,
      recipientDomains: ctx.config.mail.recipientDomains,
      counts: byStatus,
      problems: problems.map(toDigest),
    },
    worker: { lastSeenAt: worker.lastSeenAt?.toISOString() ?? null, alive: worker.alive },
    jobs: jobs.map((j) => ({
      name: j.name,
      lastStartedAt: j.last_started_at?.toISOString() ?? null,
      lastFinishedAt: j.last_finished_at?.toISOString() ?? null,
      lastStatus: j.last_status,
      lastError: j.last_error,
      runs: j.runs,
    })),
    now: (now?.now ?? new Date()).toISOString(),
  };
}

/** Sends failed digests again (after the mail server or configuration was fixed). */
export async function retryMail(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof MailRetryRequest>,
): Promise<{ requeued: number }> {
  return ctx.db.tx(async (tx) => {
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const rows = await tx.query<{ id: string; user_id: string }>(sql`
      update email_outbox set status = 'retry', attempts = 0, send_after = app_now(),
        last_error = null, lease_until = null
      where id = any(${sql.param([...new Set(input.ids)])}::uuid[]) and status = 'failed'
      returning id, user_id`);
    if (rows.length > 0) {
      await audit(
        tx,
        actor,
        rows.map((r) => ({
          action: 'mail.retry',
          targetType: 'email',
          targetId: r.id,
          data: { userId: r.user_id },
        })),
      );
      // The update may have waited for someone else requeueing the same mail.
      await recheckSchoolAdmin(tx, actor.userId);
      await tx.query(sql`select pg_notify('rooms_outbox', '')`);
    }
    return { requeued: rows.length };
  });
}

/**
 * Sends a test message right away (not through the outbox) so that an administrator
 * sees configuration problems immediately. The recipient rules of the outbox apply.
 */
export async function sendTestMail(
  ctx: AppContext,
  actor: Actor,
  user: CurrentUser,
  input: z.output<typeof MailTestRequest>,
  createMailer: (mail: AppContext['config']['mail']) => Mailer = (mail) =>
    createSmtpMailer(mail, { pool: false }),
): Promise<{ to: string }> {
  requireSchoolAdmin(await loadAccess(ctx.db, actor.userId));
  const mail = ctx.config.mail;
  if (!mail.enabled || !mail.smtp) throw new AppError('FEATURE_DISABLED');
  const to = input.to ?? user.email;
  if (!to) throw new AppError('EMAIL_MISSING');
  const refused = checkRecipient(to, mail.recipientDomains);
  if (refused === 'invalid_email') {
    throw new AppError('VALIDATION_FAILED', {
      issues: [{ path: 'to', code: 'invalid_format' }],
    });
  }
  if (refused) {
    throw new AppError('RECIPIENT_NOT_ALLOWED', {
      params: { domains: mail.recipientDomains.join(', ') },
    });
  }
  if ((await rateHit(ctx.db, `mail-test:${actor.userId}`, 3_600_000)) > TEST_MAILS_PER_HOUR) {
    throw new AppError('RATE_LIMITED');
  }
  const message = composeTestMail({
    locale: actor.locale,
    senderName: user.name,
    baseUrl: ctx.config.baseUrl,
  });
  const mailer = createMailer(mail);
  try {
    await mailer.send({
      to,
      toName: null,
      ...message,
      messageId: `test-${uuidv7()}@${messageHost(ctx.config)}`,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    ctx.log.warn({ err: detail }, 'test mail failed');
    throw new AppError('UPSTREAM_FAILED', { params: { detail: detail.slice(0, 300) }, cause: err });
  } finally {
    mailer.close();
  }
  // SMTP has already accepted the message. A busy audit connection must not invite a resend.
  try {
    await audit(ctx.db, actor, { action: 'mail.test', targetType: 'email', data: { to } });
  } catch (cause) {
    throw new AppError('MAIL_SENT_AUDIT_FAILED', { cause });
  }
  return { to };
}
