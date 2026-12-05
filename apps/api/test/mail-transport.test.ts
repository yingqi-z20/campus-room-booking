import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { tlsOptions } from '../src/modules/mail/transport.ts';

const env = {
  NODE_ENV: 'test',
  APP_BASE_URL: 'https://rooms.test/rooms',
  DATABASE_URL: 'postgres://rooms@127.0.0.1:5432/rooms',
  MAIL_ENABLED: 'true',
  SMTP_FROM: 'rooms@rooms.test',
};

describe('SMTP over TLS', () => {
  it('checks the certificate against SMTP_HOST, or SMTP_TLS_SERVERNAME when given', () => {
    expect(tlsOptions({ host: 'smtp.rooms.test', tlsServername: null })).toEqual({
      minVersion: 'TLSv1.2',
      servername: 'smtp.rooms.test',
    });
    // The mail server reached at an address of its own (Docker's host gateway, say).
    expect(tlsOptions({ host: '192.0.2.1', tlsServername: 'smtp.rooms.test' })).toEqual({
      minVersion: 'TLSv1.2',
      servername: 'smtp.rooms.test',
    });
    // An address alone is checked as the address and never sent as the server name.
    expect(tlsOptions({ host: '192.0.2.1', tlsServername: null })).toEqual({
      minVersion: 'TLSv1.2',
    });
    expect(tlsOptions({ host: '::1', tlsServername: null })).toEqual({ minVersion: 'TLSv1.2' });
  });

  it('reads SMTP_TLS_SERVERNAME, which must be a host name', () => {
    const smtp = (extra: Record<string, string>) =>
      loadConfig({ ...env, SMTP_HOST: '192.0.2.1', ...extra }).mail.smtp;
    expect(smtp({ SMTP_TLS_SERVERNAME: 'smtp.rooms.test' })).toMatchObject({
      host: '192.0.2.1',
      tlsServername: 'smtp.rooms.test',
    });
    expect(smtp({ SMTP_TLS_SERVERNAME: '' })).toMatchObject({ tlsServername: null });
    expect(() => smtp({ SMTP_TLS_SERVERNAME: '192.0.2.1' })).toThrow(ConfigError);
    expect(() => smtp({ SMTP_TLS_SERVERNAME: 'smtp.rooms.test:465' })).toThrow(ConfigError);
  });
});
