import type { ServerResponse } from 'node:http';
import type { FastifyReply } from 'fastify';
import type { AppConfig } from '../../config.ts';
import { AppError } from '../../lib/errors.ts';
import type { Metrics } from '../../metrics.ts';

type Endpoint = 'preview' | 'submit';
type Stage = 'session' | 'classify' | 'preview' | 'auto' | 'manual';
type Waiter = () => void;
type StopReason = 'timeout' | 'disconnect';
type BookingWork<T> = (check: () => void) => Promise<T>;
export type RunBooking = <T>(stage: Stage, work: BookingWork<T>) => Promise<T>;

/** Other endpoints and the offline demo seed do not use booking admission. */
export const runDirect: RunBooking = (_, work) => work(() => undefined);

declare module 'fastify' {
  interface FastifyContextConfig {
    booking?: Endpoint;
  }
  interface FastifyRequest {
    runBooking: RunBooking;
  }
}

/**
 * One scheduler per API instance. Each running stage uses at most one connection.
 * Round-robin between stages, FIFO within each stage. Neither queue order nor the
 * mode found at admission decides who wins a room.
 */
export class BookingAdmission {
  private readonly limits: AppConfig['booking'];
  private readonly metrics: Metrics;
  private readonly budget: number;
  private readonly inFlight = { preview: 0, submit: 0 };
  private readonly order: Stage[] = ['session', 'classify', 'preview', 'auto', 'manual'];
  private readonly waiting: Record<Stage, Set<Waiter>> = {
    session: new Set(),
    classify: new Set(),
    preview: new Set(),
    auto: new Set(),
    manual: new Set(),
  };
  private readonly running = { session: 0, classify: 0, preview: 0, auto: 0, manual: 0 };
  private active = 0;

  constructor(config: AppConfig, metrics: Metrics) {
    this.limits = config.booking;
    this.metrics = metrics;
    // Leave at least one fifth of the pool for non-booking traffic.
    this.budget = Math.floor(config.db.poolMax * 0.8);
  }

  /** Bound both endpoints before session lookup, including requests still reading their body. */
  enter(endpoint: Endpoint, response: ServerResponse): RunBooking {
    // Earlier HTTP hooks may have yielded past the socket's close event.
    if (response.destroyed || response.closed) {
      this.metrics.bookingRejected.inc({ stage: endpoint, reason: 'disconnect' });
      throw new AppError('BUSY');
    }
    if (this.inFlight[endpoint] >= this.limits.maxInFlight) {
      this.metrics.bookingRejected.inc({ stage: endpoint, reason: 'full' });
      throw new AppError('BUSY');
    }
    this.inFlight[endpoint]++;
    let released = false;
    const release = () => {
      released = true;
      response.off('finish', release);
      response.off('close', release);
      this.inFlight[endpoint]--;
    };
    response.once('finish', release);
    response.once('close', release);

    const arrival = performance.now();
    return (stage, work) => {
      const timeout =
        stage === 'manual' ? this.limits.manualQueueTimeoutMs : this.limits.queueTimeoutMs;
      const deadline = arrival + timeout;
      const stopped = (): StopReason | undefined => {
        if (released || response.writableEnded || response.destroyed || response.closed)
          return 'disconnect';
        if (performance.now() >= deadline) return 'timeout';
      };
      return this.schedule(stage, response, deadline, stopped, work);
    };
  }

  /** The body deadline runs in parallel with session queueing and lookup. */
  watchBody(endpoint: Endpoint, reply: FastifyReply): void {
    const req = reply.request;
    if (req.raw.complete || req.raw.destroyed || reply.raw.destroyed) return;
    const remaining = Math.max(1, Math.ceil(this.limits.queueTimeoutMs - reply.elapsedTime));
    const timer = setTimeout(() => {
      if (reply.sent || reply.raw.destroyed || req.raw.destroyed || req.raw.complete) return;
      this.metrics.bookingRejected.inc({ stage: endpoint, reason: 'body_timeout' });
      void reply.send(new AppError('BUSY'));
    }, remaining).unref();
    const clear = () => {
      clearTimeout(timer);
      req.raw.off('end', clear);
      reply.raw.off('finish', clear);
      reply.raw.off('close', clear);
    };
    req.raw.once('end', clear);
    reply.raw.once('finish', clear);
    reply.raw.once('close', clear);
  }

  private available(stage: Stage): boolean {
    if (stage === 'preview') return this.running.preview < this.limits.previewConcurrency;
    if (stage === 'auto' || stage === 'manual')
      return this.running.auto + this.running.manual < this.limits.submitConcurrency;
    return true;
  }

  private dispatch(): void {
    while (this.active < this.budget) {
      const stage = this.order.find((s) => this.waiting[s].size > 0 && this.available(s));
      if (!stage) return;
      this.order.splice(this.order.indexOf(stage), 1);
      this.order.push(stage);
      const [start] = this.waiting[stage];
      start?.();
    }
  }

  private schedule<T>(
    stage: Stage,
    response: ServerResponse,
    deadline: number,
    stopped: () => StopReason | undefined,
    work: BookingWork<T>,
  ): Promise<T> {
    const queue = this.waiting[stage];
    const metrics = this.metrics;
    const label = { stage };
    const since = performance.now();
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const dequeue = () => {
        queue.delete(start);
        clearTimeout(timer);
        response.off('close', cancel);
        metrics.bookingWaiting.set(label, queue.size);
        metrics.bookingWait.observe(label, (performance.now() - since) / 1000);
      };
      const rejection = (reason: StopReason) => {
        // A body timeout has already counted the rejection and ended the response.
        if (!response.writableEnded) metrics.bookingRejected.inc({ stage, reason });
        return new AppError('BUSY');
      };
      const fail = (reason: StopReason) => {
        dequeue();
        reject(rejection(reason));
      };
      const cancel = () => fail('disconnect');
      // Other routes can still occupy the entire pool after dispatch.
      const check = () => {
        const reason = stopped();
        if (reason) throw rejection(reason);
      };
      const execute = async () => {
        this.active++;
        metrics.bookingRunning.set(label, ++this.running[stage]);
        try {
          return await work(check);
        } finally {
          // Closing a socket must not free a running transaction's slot.
          this.active--;
          metrics.bookingRunning.set(label, --this.running[stage]);
          this.dispatch();
        }
      };
      const start = () => {
        // Timers can fire late when the event loop is busy.
        const reason = stopped();
        if (reason) return fail(reason);
        dequeue();
        resolve(execute());
      };

      const reason = stopped();
      if (reason) return fail(reason);
      queue.add(start);
      this.dispatch();
      if (queue.has(start)) {
        metrics.bookingWaiting.set(label, queue.size);
        response.once('close', cancel);
        timer = setTimeout(() => fail('timeout'), Math.ceil(deadline - since)).unref();
      }
    });
  }
}
