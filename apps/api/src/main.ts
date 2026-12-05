import { buildApp } from './app.ts';
import { ConfigError, describeConfig, loadConfig, type AppConfig } from './config.ts';
import type { AppContext } from './context.ts';
import { Database } from './db/client.ts';
import { assertSchemaReady, SchemaError } from './db/migrate.ts';
import { createLogger } from './log.ts';
import { createMetrics } from './metrics.ts';
import { SsoClient } from './modules/auth/sso.ts';

const SHUTDOWN_GRACE_MS = 15_000;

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
  const log = createLogger(config, 'api');
  log.info({ config: describeConfig(config) }, 'starting');

  const db = new Database({
    url: config.db.url,
    max: config.db.poolMax,
    applicationName: 'rooms-api',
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

  const ctx: AppContext = {
    config,
    db,
    log,
    sso: config.auth.sso ? new SsoClient(config.auth.sso, log.child({ module: 'sso' })) : null,
    metrics: createMetrics(db, 'api'),
  };
  const app = await buildApp(ctx);
  await app.listen({ host: config.http.host, port: config.http.port });

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    log.info({ signal }, 'shutting down');
    setTimeout(() => {
      log.error('graceful shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    app
      .close()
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
