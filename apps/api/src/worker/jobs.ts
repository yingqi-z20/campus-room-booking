import type { AppContext } from '../context.ts';
import { scanNoShows } from '../modules/attendance/service.ts';
import { expirePending } from '../modules/bookings/expire.ts';
import { cleanup, sweepAttachmentFiles } from '../modules/system/cleanup.ts';
import { HEARTBEAT_JOB } from '../modules/system/service.ts';
import type { PeriodicJob } from './runner.ts';

/** What the worker runs, and how often. */
export function workerJobs(ctx: AppContext): PeriodicJob[] {
  return [
    { name: HEARTBEAT_JOB, everyMs: 30_000, run: async () => undefined },
    { name: 'expire-pending', everyMs: 60_000, run: () => expirePending(ctx) },
    { name: 'no-shows', everyMs: 60_000, run: () => scanNoShows(ctx, { maxUsers: 500 }) },
    { name: 'cleanup', everyMs: 3_600_000, run: () => cleanup(ctx) },
    { name: 'sweep-attachments', everyMs: 86_400_000, run: () => sweepAttachmentFiles(ctx) },
  ];
}
