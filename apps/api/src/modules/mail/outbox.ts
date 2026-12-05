import { EMAIL_CATEGORY, NotificationPayload, NotificationType } from '@rooms/shared/contracts';
import type { MailSkipReason } from '@rooms/shared/contracts';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import { composeDigest, type DigestNotification } from './digest.ts';
import { checkRecipient, messageHost, toMailError, type Mailer } from './transport.ts';

/** How long a claimed digest stays with its worker before another may take it over. */
export const LEASE_SECONDS = 300;
/** Delivery attempts before a digest is given up (about two hours of retrying). */
export const MAX_ATTEMPTS = 8;

/** Wait after the n-th failed attempt: 1, 2, 4, … minutes, at most 2 hours. */
export const retryDelaySeconds = (attempt: number) =>
  Math.min(60 * 2 ** Math.max(0, attempt - 1), 7_200);

export interface ClaimedDigest {
  id: string;
  user_id: string;
  /** Including this one. */
  attempts: number;
}

export type DeliveryOutcome =
  | { status: 'sent' }
  | { status: 'skipped'; reason: MailSkipReason }
  | { status: 'retry'; error: string }
  | { status: 'failed'; error: string };

/**
 * Takes one due digest: an open one whose debounce has passed, one due for a retry, or
 * one whose previous worker's lease ran out (it crashed or hung mid-send). The digest is
 * sealed by leaving `open`: later notifications start a new one.
 */
export async function claimDigest(q: Queryable): Promise<ClaimedDigest | null> {
  const row = await q.one<ClaimedDigest>(sql`
    with due as (
      select id from email_outbox
      where (status in ('open', 'retry') and send_after <= app_now())
         or (status = 'sending' and lease_until <= app_now())
      order by send_after, id
      limit 1
      for update skip locked)
    update email_outbox o set
      status = 'sending', attempts = o.attempts + 1,
      lease_until = app_now() + make_interval(secs => ${LEASE_SECONDS})
    from due where o.id = due.id
    returning o.id, o.user_id, o.attempts`);
  return row ?? null;
}

interface Recipient {
  email: string | null;
  name: string;
  locale: 'zh-CN' | 'en';
  enabled: boolean;
  email_decisions: boolean;
  email_approvals: boolean;
  email_attendance: boolean;
}

/**
 * Renders and sends a claimed digest, outside any transaction. Who receives what is
 * decided now, not when the notifications were queued: the account must still be
 * enabled with an allowed address, and categories turned off since are left out.
 */
async function attempt(
  ctx: AppContext,
  mailer: Mailer | null,
  digest: ClaimedDigest,
): Promise<DeliveryOutcome> {
  if (digest.attempts > MAX_ATTEMPTS) {
    return { status: 'failed', error: 'too many delivery attempts' };
  }
  if (!mailer) return { status: 'skipped', reason: 'mail_disabled' };
  const user = await ctx.db.one<Recipient>(sql`
    select email, name, locale, enabled, email_decisions, email_approvals, email_attendance
    from users where id = ${digest.user_id}`);
  if (!user?.enabled) return { status: 'skipped', reason: 'account_disabled' };
  if (!user.email) return { status: 'skipped', reason: 'no_email' };
  const refused = checkRecipient(user.email, ctx.config.mail.recipientDomains);
  if (refused) return { status: 'skipped', reason: refused };

  const rows = await ctx.db.query<{ type: string; payload: unknown }>(sql`
    select type, payload from notifications where email_id = ${digest.id}
    order by created_at, id`);
  const all = rows.flatMap((r): DigestNotification[] => {
    const type = NotificationType.safeParse(r.type);
    const payload = NotificationPayload.safeParse(r.payload);
    return type.success && payload.success ? [{ type: type.data, payload: payload.data }] : [];
  });
  if (all.length === 0) return { status: 'skipped', reason: 'empty' };
  const wanted = all.filter((n) => {
    const category = EMAIL_CATEGORY[n.type];
    return category === 'decisions'
      ? user.email_decisions
      : category === 'approvals'
        ? user.email_approvals
        : user.email_attendance;
  });
  if (wanted.length === 0) return { status: 'skipped', reason: 'opted_out' };

  const mail = composeDigest({
    name: user.name,
    locale: user.locale,
    tz: ctx.config.campusTz,
    baseUrl: ctx.config.baseUrl,
    notifications: wanted,
  });
  try {
    await mailer.send({
      to: user.email,
      toName: user.name,
      ...mail,
      messageId: `${digest.id}@${messageHost(ctx.config)}`,
    });
    return { status: 'sent' };
  } catch (err) {
    const e = toMailError(err);
    return e.permanent || digest.attempts >= MAX_ATTEMPTS
      ? { status: 'failed', error: e.message }
      : { status: 'retry', error: e.message };
  }
}

/**
 * Records the outcome unless the lease was lost meanwhile (another worker took the
 * digest over); returns whether it was recorded.
 */
async function finish(
  q: Queryable,
  digest: ClaimedDigest,
  outcome: DeliveryOutcome,
): Promise<boolean> {
  const set =
    outcome.status === 'sent'
      ? sql`sent_at = app_now(), last_error = null`
      : outcome.status === 'retry'
        ? sql`send_after = app_now() + make_interval(secs => ${retryDelaySeconds(digest.attempts)}),
              last_error = ${outcome.error}`
        : sql`last_error = ${outcome.status === 'skipped' ? outcome.reason : outcome.error}`;
  const rows = await q.query<{ id: string }>(sql`
    update email_outbox set status = ${outcome.status}, lease_until = null, ${set}
    where id = ${digest.id} and status = 'sending' and attempts = ${digest.attempts}
    returning id`);
  return rows.length === 1;
}

export async function deliverDigest(
  ctx: AppContext,
  mailer: Mailer | null,
  digest: ClaimedDigest,
): Promise<DeliveryOutcome> {
  const outcome = await attempt(ctx, mailer, digest);
  const recorded = await finish(ctx.db, digest, outcome);
  const log = { digestId: digest.id, userId: digest.user_id, attempts: digest.attempts };
  if (!recorded) ctx.log.warn(log, 'mail digest lease lost before its outcome was recorded');
  else if (outcome.status === 'sent') ctx.log.info(log, 'mail digest sent');
  else if (outcome.status === 'skipped')
    ctx.log.info({ ...log, reason: outcome.reason }, 'mail digest skipped');
  else
    ctx.log.warn(
      { ...log, error: outcome.error, status: outcome.status },
      'mail digest not delivered',
    );
  return outcome;
}

export type DrainCounts = Record<DeliveryOutcome['status'], number>;

/** Delivers due digests one at a time until none is due (or `signal` aborts). */
export async function drainOutbox(
  ctx: AppContext,
  mailer: Mailer | null,
  options: { signal?: AbortSignal; max?: number } = {},
): Promise<DrainCounts> {
  const counts: DrainCounts = { sent: 0, skipped: 0, retry: 0, failed: 0 };
  for (let i = 0; i < (options.max ?? 1_000) && !options.signal?.aborted; i++) {
    const digest = await claimDigest(ctx.db);
    if (!digest) break;
    counts[(await deliverDigest(ctx, mailer, digest)).status]++;
  }
  return counts;
}

/** Milliseconds until the next digest falls due (0 if one is due now); null when none. */
export async function nextDueInMs(q: Queryable): Promise<number | null> {
  const row = await q.one<{ ms: number | null }>(sql`
    select ceil(extract(epoch from least(
      (select min(send_after) from email_outbox where status in ('open', 'retry')),
      (select min(lease_until) from email_outbox where status = 'sending')
    ) - app_now()) * 1000)::bigint as ms`);
  const ms = row?.ms ?? null;
  return ms === null ? null : Math.max(0, ms);
}
