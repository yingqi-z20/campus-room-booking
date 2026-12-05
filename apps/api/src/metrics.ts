import * as client from '@prometheus-io/client';
import type { Database } from './db/client.ts';

export interface Metrics {
  registry: client.Registry;
  httpDuration: client.Histogram<'method' | 'route' | 'status'>;
}

export function createMetrics(db: Database, component: 'api' | 'worker'): Metrics {
  const registry = new client.Registry();
  registry.setDefaultLabels({ component });
  client.collectDefaultMetrics({ register: registry, prefix: 'rooms_' });

  const httpDuration = new client.Histogram({
    name: 'rooms_http_request_duration_seconds',
    help: 'HTTP request duration by route',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });

  const stat = (name: string, help: string, read: () => number) =>
    new client.Gauge({
      name,
      help,
      registers: [registry],
      collect() {
        this.set(read());
      },
    });
  stat(
    'rooms_db_tx_retries',
    'Transactions retried after deadlock or serialization failure',
    () => db.stats.retries,
  );
  stat(
    'rooms_db_tx_busy',
    'Transactions failed with BUSY (lock or statement timeout)',
    () => db.stats.busy,
  );
  stat(
    'rooms_db_invariant_violations',
    'Database invariant violations (should stay 0)',
    () => db.stats.invariantViolations,
  );
  stat('rooms_db_pool_total', 'Database pool connections', () => db.pool.totalCount);
  stat('rooms_db_pool_idle', 'Idle database pool connections', () => db.pool.idleCount);
  stat(
    'rooms_db_pool_waiting',
    'Requests waiting for a database connection',
    () => db.pool.waitingCount,
  );

  return { registry, httpDuration };
}
