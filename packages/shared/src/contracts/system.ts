import { z } from 'zod';
import { Email } from './users.ts';
import { Id, Instant } from './common.ts';

/** Mail digests: open (collecting) → sending → sent / retry → … → failed; or skipped. */
export const MAIL_STATUSES = ['open', 'sending', 'retry', 'sent', 'failed', 'skipped'] as const;
export const MailStatus = z.enum(MAIL_STATUSES);
export type MailStatus = z.infer<typeof MailStatus>;

/** Why a digest was not sent (stored as its last_error). */
export const MAIL_SKIP_REASONS = [
  'mail_disabled',
  'account_disabled',
  'no_email',
  'invalid_email',
  'domain_not_allowed',
  'opted_out',
  'empty',
] as const;
export type MailSkipReason = (typeof MAIL_SKIP_REASONS)[number];

export const MailDigest = z.object({
  id: Id,
  user: z.object({ id: Id, username: z.string(), name: z.string() }),
  status: MailStatus,
  attempts: z.number().int(),
  /** Notifications collected in this digest. */
  notifications: z.number().int(),
  sendAfter: Instant,
  sentAt: Instant.nullable(),
  /** The last delivery error, or the skip reason (a MAIL_SKIP_REASONS code). */
  lastError: z.string().nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
export type MailDigest = z.infer<typeof MailDigest>;

export const JobRun = z.object({
  name: z.string(),
  lastStartedAt: Instant.nullable(),
  lastFinishedAt: Instant.nullable(),
  lastStatus: z.enum(['ok', 'error']).nullable(),
  lastError: z.string().nullable(),
  runs: z.number().int(),
});
export type JobRun = z.infer<typeof JobRun>;

export const SystemStatus = z.object({
  mail: z.object({
    enabled: z.boolean(),
    from: z.string().nullable(),
    /** Empty: any domain. */
    recipientDomains: z.array(z.string()),
    /** Digests waiting or in flight (all), and outcomes of the last 7 days. */
    counts: z.record(MailStatus, z.number().int()),
    /** Failed, retrying and skipped digests, newest first (at most 50). */
    problems: z.array(MailDigest),
  }),
  worker: z.object({
    /** Last heartbeat of a worker process. */
    lastSeenAt: Instant.nullable(),
    /** A heartbeat within the last two minutes. */
    alive: z.boolean(),
  }),
  jobs: z.array(JobRun),
  now: Instant,
});
export type SystemStatus = z.infer<typeof SystemStatus>;

export const MailRetryRequest = z.object({ ids: z.array(Id).min(1).max(200) });
export type MailRetryRequest = z.input<typeof MailRetryRequest>;
export const MailRetryResult = z.object({ requeued: z.number().int() });

export const MailTestRequest = z.object({
  /** Defaults to the administrator's own address. */
  to: Email.optional(),
});
export type MailTestRequest = z.input<typeof MailTestRequest>;
export const MailTestResult = z.object({ to: z.string() });
