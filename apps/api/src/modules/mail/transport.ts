import { isIP } from 'node:net';
import nodemailer from 'nodemailer';
import type { AppConfig } from '../../config.ts';

export interface OutgoingMail {
  to: string;
  /** Display name of the recipient (encoded by the transport). */
  toName: string | null;
  subject: string;
  text: string;
  html: string;
  /** Message-ID without angle brackets ("<id>@<host>"); fixed per digest so resends dedupe. */
  messageId: string;
}

export interface Mailer {
  send(mail: OutgoingMail): Promise<void>;
  close(): void;
}

/** A delivery failure; `permanent` ones (the server refused this message) are not retried. */
export class MailError extends Error {
  override name = 'MailError';
  readonly permanent: boolean;

  constructor(message: string, permanent: boolean, options?: ErrorOptions) {
    super(message, options);
    this.permanent = permanent;
  }
}

const SEND_TIMEOUT_MS = 120_000;

interface NodemailerError {
  code?: unknown;
  responseCode?: unknown;
  response?: unknown;
  message?: unknown;
}

/**
 * Classifies a transport error. Refusals of this recipient or message (5xx after MAIL
 * FROM / RCPT / DATA) are permanent; authentication, connection and temporary (4xx)
 * failures are retried, since they usually clear up or are fixed in the configuration.
 */
export function toMailError(err: unknown): MailError {
  if (err instanceof MailError) return err;
  const e = (err ?? {}) as NodemailerError;
  const code = typeof e.code === 'string' ? e.code : 'ERROR';
  const status = typeof e.responseCode === 'number' ? e.responseCode : null;
  const detail =
    typeof e.response === 'string'
      ? e.response
      : typeof e.message === 'string'
        ? e.message
        : String(err);
  const permanent =
    status !== null && status >= 500 && (code === 'EENVELOPE' || code === 'EMESSAGE');
  const message = `${code}${status === null ? '' : ` ${status}`}: ${detail}`
    .replace(/\s+/g, ' ')
    .slice(0, 500);
  return new MailError(message, permanent, { cause: err });
}

/** One address, no display name or list syntax; the domain has a dot. */
const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:".]+(?:\.[^\s@<>()[\]\\,;:".]+)+$/u;

/**
 * Whether mail may go to `address`: it must be a single plain address and, when
 * MAIL_RECIPIENT_DOMAINS is set, in one of those domains or their subdomains (so that a
 * test site cannot be used to send mail anywhere).
 */
export function checkRecipient(
  address: string,
  domains: readonly string[],
): 'invalid_email' | 'domain_not_allowed' | null {
  if (!ADDRESS.test(address)) return 'invalid_email';
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (domains.length > 0 && !domains.some((d) => domain === d || domain.endsWith(`.${d}`))) {
    return 'domain_not_allowed';
  }
  return null;
}

/** The host part of generated Message-IDs. */
export const messageHost = (config: Pick<AppConfig, 'baseUrl'>) => new URL(config.baseUrl).hostname;

type SmtpConfig = NonNullable<AppConfig['mail']['smtp']>;

/**
 * TLS settings: at least TLS 1.2, and the certificate must match the server name.
 *
 * nodemailer looks SMTP_HOST up with DNS queries of its own (dns.resolve4/6), not through
 * the system resolver, so /etc/hosts and Docker's extra_hosts do not apply to it. To reach
 * the server at another address than DNS gives, SMTP_HOST is that IP address (no lookup)
 * and SMTP_TLS_SERVERNAME the name its certificate is checked against.
 */
export function tlsOptions(smtp: Pick<SmtpConfig, 'host' | 'tlsServername'>): {
  minVersion: 'TLSv1.2';
  servername?: string;
} {
  // An address is never sent as the server name (RFC 6066); TLS then checks the address.
  const servername = smtp.tlsServername ?? (isIP(smtp.host) ? null : smtp.host);
  return servername ? { minVersion: 'TLSv1.2', servername } : { minVersion: 'TLSv1.2' };
}

/**
 * SMTP delivery through nodemailer. `pool` keeps connections open between messages
 * (the worker); single sends (test mails from the API) connect once.
 */
export function createSmtpMailer(mail: AppConfig['mail'], options: { pool: boolean }): Mailer {
  const smtp = mail.smtp;
  const from = mail.from;
  if (!smtp || !from) throw new Error('SMTP is not configured (SMTP_HOST, SMTP_FROM)');
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    // Port 465 is TLS from the start; otherwise insist on STARTTLS unless told not to.
    requireTLS: smtp.requireTls && !smtp.secure,
    tls: tlsOptions(smtp),
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    ...(options.pool ? { pool: true as const, maxConnections: 2, maxMessages: 100 } : {}),
  });
  return {
    async send(m) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new MailError('TIMEOUT: no answer from the mail server', false)),
          SEND_TIMEOUT_MS,
        );
      });
      try {
        await Promise.race([
          transport.sendMail({
            from,
            to: { name: m.toName ?? '', address: m.to },
            subject: m.subject,
            text: m.text,
            html: m.html,
            messageId: `<${m.messageId}>`,
            headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' },
            disableFileAccess: true,
            disableUrlAccess: true,
          }),
          timeout,
        ]);
      } catch (err) {
        throw toMailError(err);
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      transport.close();
    },
  };
}
