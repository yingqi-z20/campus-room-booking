import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

let root: string;
const folder = 'my backups';
const path = (...parts: string[]) => join(root, folder, ...parts);
const timestamp = '20261213-030000';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rooms-backup-'));
  copyFileSync(new URL('../../../deploy/backup.sh', import.meta.url), join(root, 'backup.sh'));
  const stub = (name: string, body: string) =>
    writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const hold = 'if [ "$HOLD" = yes ]; then echo ready >&2; read -r resume; fi';
  stub('date', 'echo "$STAMP"');
  stub(
    'mock-docker',
    String.raw`case "$*" in
  *pg_dump*) ${hold}; echo dump ;;
  *pg_restore*) printf 'COPY public.bookings (id) FROM stdin;\n1\n\\.\n' ;;
  *'--entrypoint tar'*) echo archive ;;
  *) exit 1 ;;
esac`,
  );
  stub('rsync', String.raw`${hold}; printf '%s\n' "$@"`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function environment(keep: string, stamp = timestamp) {
  return { PATH: `${root}:${process.env.PATH}`, DOCKER: './mock-docker', KEEP: keep, STAMP: stamp };
}

function run(args: string[], keep = '2') {
  return spawnSync('bash', ['backup.sh', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: environment(keep),
  });
}

test.each(['0', '-1', '', 'bad', '1.5', '01'])(
  'rejects KEEP=%j before creating a backup',
  (keep) => {
    const result = run([folder], keep);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('KEEP');
    expect(existsSync(path())).toBe(false);
  },
);

test('rotation and sync select only complete snapshots, even with unrelated lookalikes', () => {
  const newest = '20261212-030000';
  const oldest = '20261211-030000';
  const initial = run([folder]);
  expect(initial.status, initial.stderr).toBe(0);
  const snapshot = (name: string) => cpSync(path(timestamp), path(name), { recursive: true });
  snapshot(newest);
  writeFileSync(path('2026-12-合同.pdf'), 'unrelated');
  writeFileSync(path('20261201-030000'), 'file');
  mkdirSync(path('20261202-030000'));
  snapshot('20261203-030000');
  writeFileSync(path('20261203-030000', 'SHA256SUMS'), 'invalid');
  snapshot('20261204-030000');
  writeFileSync(path('20261204-030000', '.private'), 'other');
  snapshot('20261205-030000');
  unlinkSync(path('20261205-030000', 'db.dump'));
  symlinkSync(path(newest, 'db.dump'), path('20261205-030000', 'db.dump'));
  symlinkSync(path(newest), path('20261206-030000'));
  snapshot('20261207-030000-extra');
  snapshot('.20261208-030000.partial');
  renameSync(path(timestamp), path(oldest));
  const previous = readdirSync(path());

  const rotated = run([folder]);
  expect(rotated.status, rotated.stderr).toBe(0);
  expect(readdirSync(path()).sort()).toEqual(
    [...previous.filter((p) => p !== oldest), timestamp].sort(),
  );
  const sync = run(['--sync', 'dest/', folder], 'ignored');
  expect(sync.status, sync.stderr).toBe(0);
  expect(sync.stdout.trim().split('\n')).toEqual([
    '-a',
    '--delay-updates',
    '--',
    join(folder, newest),
    join(folder, timestamp),
    'dest/',
  ]);
});

test('retains the new snapshot after a clock rollback and refuses a timestamp collision', () => {
  expect(run([folder]).status).toBe(0);
  const collision = run([folder]);
  expect(collision.status).toBe(1);
  expect(readdirSync(path(timestamp)).length).toBe(4);
  renameSync(path(timestamp), path('20261214-030000'));
  expect(run([folder], '1').status).toBe(0);
  expect(readdirSync(path())).toEqual([timestamp]);
});

test('refuses to invoke rsync without a complete backup', () => {
  const result = run(['--sync', 'dest/', folder]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
});

test.each(['backup', 'sync'])(
  'an active %s blocks backup and sync in the same directory',
  async (mode) => {
    const sync = ['--sync', 'dest/', folder];
    const later = '20261213-030001';
    expect(run([folder], '1').status).toBe(0);
    renameSync(path(timestamp), path('20261213-025959'));
    const active = spawn('bash', ['backup.sh', ...(mode === 'sync' ? sync : [folder])], {
      cwd: root,
      env: { ...environment('1', later), HOLD: 'yes' },
    });
    const closed = once(active, 'close');
    try {
      // The fake pg_dump or rsync signals readiness, then waits on stdin.
      const first: unknown[] = await Promise.race([once(active.stderr, 'data'), closed]);
      expect(String(first[0]).trim()).toBe('ready');
      for (const args of [[folder], sync]) {
        const conflict = run(args, '1');
        expect(conflict.status).toBe(1);
        expect(conflict.stderr).toContain('无法获得备份锁');
        expect(readFileSync(path('.backup.lock', 'owner'), 'utf8')).toContain(`pid=${active.pid}`);
      }
      expect(run(['independent'], '1').status).toBe(0);
    } finally {
      active.stdin.end('resume\n');
      await closed;
    }
    expect(active.exitCode).toBe(0);
    expect(readdirSync(path())).toEqual([mode === 'sync' ? '20261213-025959' : later]);
    expect(run(sync).status).toBe(0);
  },
);

test('rsync failures propagate and release the lock', () => {
  expect(run([folder]).status).toBe(0);
  writeFileSync(join(root, 'rsync'), '#!/bin/sh\nexit 23\n');
  expect(run(['--sync', 'dest/', folder]).status).toBe(23);
  expect(readdirSync(path())).toEqual([timestamp]);
});
