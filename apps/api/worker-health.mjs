// Container health check for the worker (deploy/compose.yaml). Plain JavaScript on purpose:
// it runs inside the worker container's memory limit, next to the worker itself, and loads
// only the database driver instead of the whole application (docs/capacity.md, 内存).
//
//   node worker-health.mjs   exit 0 if a worker finished its heartbeat job in the last two
//                            minutes, else 1. Same rule as `node src/cli.ts worker:health`
//                            (HEARTBEAT_JOB and WORKER_ALIVE_SECONDS in
//                            src/modules/system/service.ts; test/cli.test.ts checks both agree).
import pg from 'pg';

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5_000,
  query_timeout: 5_000,
  application_name: 'rooms-healthcheck',
});
try {
  await client.connect();
  const { rows } = await client.query(
    `select coalesce(last_finished_at > app_now() - interval '120 seconds', false) as alive
     from job_runs where name = 'heartbeat'`,
  );
  process.exitCode = rows[0]?.alive === true ? 0 : 1;
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
