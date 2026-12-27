import * as client from '@prometheus-io/client';
import type { Database } from './db/client.ts';

// Manual requests can wait up to 120 s. Leave room for late timers and transaction time.
const longWaitBuckets = [15, 20, 25, 30, 35, 45, 60, 90, 120, 125];
const longRequestBuckets = [...longWaitBuckets, 150, 180];

export interface Metrics {
  registry: client.Registry;
  httpDuration: client.Histogram<'method' | 'route' | 'status'>;
  bookingWaiting: client.Gauge<'stage'>;
  bookingRunning: client.Gauge<'stage'>;
  bookingWait: client.Histogram<'stage'>;
  bookingRejected: client.Counter<'stage' | 'reason'>;
  bookingEarlyConflicts: client.Counter;
}

export function createMetrics(db: Database, component: 'api' | 'worker'): Metrics {
  const registry = new client.Registry();
  registry.setDefaultLabels({ component });
  client.collectDefaultMetrics({ register: registry, prefix: 'rooms_' });

  const httpDuration = new client.Histogram({
    name: 'rooms_http_request_duration_seconds',
    help: 'HTTP request duration by route',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, ...longRequestBuckets],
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
    'rooms_db_pool_timeouts',
    'Requests that timed out waiting for an available database connection',
    () => db.stats.poolTimeouts,
  );
  stat(
    'rooms_db_pool_waiting',
    'Requests waiting for a database connection',
    () => db.pool.waitingCount,
  );

  const stage = { registers: [registry], labelNames: ['stage'] as const };
  const bookingWaiting = new client.Gauge({
    ...stage,
    name: 'rooms_booking_waiting',
    help: 'Booking requests queued for this stage',
  });
  const bookingRunning = new client.Gauge({
    ...stage,
    name: 'rooms_booking_running',
    help: 'Booking requests executing this stage',
  });
  const bookingWait = new client.Histogram({
    ...stage,
    name: 'rooms_booking_wait_seconds',
    help: 'Time spent waiting for each booking stage, including expired waits',
    buckets: [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, ...longWaitBuckets],
  });
  const bookingRejected = new client.Counter({
    name: 'rooms_booking_rejected_total',
    help: 'Booking requests rejected before execution by stage and reason',
    labelNames: ['stage', 'reason'] as const,
    registers: [registry],
  });
  const bookingEarlyConflicts = new client.Counter({
    name: 'rooms_booking_early_conflicts_total',
    help: 'Occupied slots confirmed before taking the room lock',
    registers: [registry],
  });
  return {
    registry,
    httpDuration,
    bookingWaiting,
    bookingRunning,
    bookingWait,
    bookingRejected,
    bookingEarlyConflicts,
  };
}
