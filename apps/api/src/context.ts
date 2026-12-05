import type { Logger } from 'pino';
import type { AppConfig } from './config.ts';
import type { Database } from './db/client.ts';
import type { Metrics } from './metrics.ts';
import type { SsoClient } from './modules/auth/sso.ts';

/** Process-wide dependencies handed to every module. */
export interface AppContext {
  config: AppConfig;
  db: Database;
  log: Logger;
  sso: SsoClient | null;
  metrics: Metrics;
}
