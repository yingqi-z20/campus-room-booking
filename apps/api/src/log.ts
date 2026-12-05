import { pino, type Logger } from 'pino';
import type { AppConfig } from './config.ts';

/** JSON logs on stdout; credentials and cookies never reach the log. */
export function createLogger(config: Pick<AppConfig, 'logLevel'>, component: string): Logger {
  return pino({
    level: config.logLevel,
    base: { component },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: [
        'req.headers.cookie',
        'req.headers.authorization',
        'req.headers["x-csrf-token"]',
        'password',
        '*.password',
        '*.pass',
        '*.apiKey',
        '*.token',
        '*.idToken',
      ],
      censor: '[redacted]',
    },
  });
}
