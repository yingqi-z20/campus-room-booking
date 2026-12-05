import { ConfigError, describeConfig, loadConfig, type AppConfig } from './config.ts';
import type { AppContext } from './context.ts';
import { Database } from './db/client.ts';
import { assertSchemaReady, SchemaError } from './db/migrate.ts';
import { createLogger } from './log.ts';
import { createMetrics } from './metrics.ts';
import { createSmtpMailer } from './modules/mail/transport.ts';
import { workerJobs } from './worker/jobs.ts';
import { Worker } from './worker/runner.ts';

/** An e-mail in flight may take up to two minutes; Compose should allow for that. */
const SHUTDOWN_GRACE_MS = 150_000;

async function main(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }
  const log = createLogger(config, 'worker');
  log.info({ config: describeConfig(config) }, 'starting');

  const db = new Database({
    url: config.db.url,
    max: Math.min(config.db.poolMax, 5),
    applicationName: 'rooms-worker',
    log,
  });
  try {
    await assertSchemaReady(db.pool, config.campusTz);
  } catch (err) {
    if (err instanceof SchemaError) {
      log.fatal(err.message);
      await db.close();
      process.exit(1);
    }
    throw err;
  }

  const ctx: AppContext = { config, db, log, sso: null, metrics: createMetrics(db, 'worker') };
  const mailer = config.mail.enabled ? createSmtpMailer(config.mail, { pool: true }) : null;
  if (!mailer) log.info('mail is disabled (MAIL_ENABLED=false); digests are skipped');
  const worker = new Worker(ctx, mailer, workerJobs(ctx));
  worker.start();

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    log.info({ signal }, 'shutting down');
    setTimeout(() => {
      log.error('graceful shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    worker
      .stop()
      .then(() => db.close())
      .then(
        () => process.exit(0),
        (err: unknown) => {
          log.error({ err }, 'shutdown failed');
          process.exit(1);
        },
      );
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
