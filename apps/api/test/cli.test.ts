import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { HEARTBEAT_JOB } from '../src/modules/system/service.ts';
import { createLocalAdmin, LocalAdminError } from '../src/modules/users/local-admin.ts';
import { recordRun } from '../src/worker/runner.ts';
import { API, TEST_ORIGIN, createTestApp, type TestApp } from './support/app.ts';
import { TEST_CAMPUS_TZ } from './support/env.ts';

let t: TestApp;
const API_DIR = fileURLToPath(new URL('..', import.meta.url));

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

function runNode(
  args: string[],
  stdin = '',
  overrides: NodeJS.ProcessEnv = {},
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: API_DIR,
      env: {
        // Keep what libpq-style defaults need (user name, home, PG* variables).
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) => ['PATH', 'HOME', 'USER', 'LOGNAME'].includes(k) || k.startsWith('PG'),
          ),
        ),
        NODE_ENV: 'test',
        APP_BASE_URL: `${TEST_ORIGIN}/rooms`,
        DATABASE_URL: t.tdb.url,
        CAMPUS_TZ: TEST_CAMPUS_TZ,
        ...overrides,
      },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    child.stdin.end(stdin);
  });
}

const runCli = (args: string[], stdin = '') => runNode(['src/cli.ts', ...args], stdin);

describe('local administrators', () => {
  it('creates a school administrator who can sign in with a password', async () => {
    const { created, userId } = await createLocalAdmin(t.ctx.db, {
      username: 'rescue',
      name: '应急管理员',
      password: 'campus duty shift 2026',
    });
    expect(created).toBe(true);
    const session = await t.client().login('rescue', 'campus duty shift 2026');
    expect(session.user).toMatchObject({ id: userId, roles: { schoolAdmin: true } });
  });

  it('resets the password and signs the account out everywhere', async () => {
    const c = t.client();
    await c.login('rescue', 'campus duty shift 2026');
    const { created } = await createLocalAdmin(t.ctx.db, {
      username: 'rescue',
      name: '应急管理员',
      password: 'another campus duty shift',
    });
    expect(created).toBe(false);
    const res = await c.get(`${API}/auth/session`);
    expect(res.json<{ user: unknown }>().user).toBeNull();
    await t.client().login('rescue', 'another campus duty shift');
  });

  it('never takes over an account that signs in through SSO', async () => {
    const [user] = await t.ctx.db.query<{ id: string }>(sql`
      insert into users (id, username, name, source)
      values (gen_random_uuid(), 'sso.person', 'SSO', 'sso') returning id`);
    await t.ctx.db.query(sql`
      insert into user_identities (id, user_id, provider, subject)
      values (gen_random_uuid(), ${user?.id}, 'oidc:https://idp.example/', 'abc')`);
    await expect(
      createLocalAdmin(t.ctx.db, {
        username: 'sso.person',
        name: 'x',
        password: 'long enough pass',
      }),
    ).rejects.toBeInstanceOf(LocalAdminError);
  });
});

describe('command line', () => {
  it('exits with EX_CONFIG for a malformed site URL before migration', async () => {
    const res = await runNode(['src/cli.ts', 'migrate'], '', {
      NODE_ENV: 'production',
      APP_BASE_URL: 'rooms.example.edu',
    });
    expect(res.code, res.err).toBe(78);
    expect(res.err).toMatch(/Invalid configuration:[\s\S]*APP_BASE_URL/);
  });

  it('migrates idempotently', async () => {
    const res = await runCli(['migrate']);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain('Database is up to date');
  });

  it('creates an administrator with a password from stdin', async () => {
    const res = await runCli(
      ['admin:create', 'Breakglass', '--name', '值班管理员', '--password-stdin'],
      'stdin supplied secret\n',
    );
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain('Created school administrator breakglass');
    expect(res.out).not.toContain('stdin supplied secret');
    await t.client().login('breakglass', 'stdin supplied secret');
  });

  it('prints a generated password once', async () => {
    const res = await runCli(['admin:create', 'generated.admin']);
    expect(res.code, res.err).toBe(0);
    const password = /Password: (\S+)/.exec(res.out)?.[1] ?? '';
    expect(password.length).toBeGreaterThanOrEqual(24);
    await t.client().login('generated.admin', password);
  });

  it.each([
    ['bmp', '界'],
    ['astral', '🌿'],
  ])('applies the sign-in length limit to %s passwords', async (name, character) => {
    const username = `boundary.${name}`;
    const args = ['admin:create', username, '--password-stdin'];
    const password = character.repeat(252) + 'aB3!';
    const created = await runCli(args, password);
    expect(created.code, created.err).toBe(0);

    const reset = await runCli(args, password + character);
    expect(reset.code).toBe(1);
    expect(reset.err).toContain('256 Unicode code points');
    await t.client().login(username, password);
  });

  it('rejects weak passwords and unknown commands', async () => {
    const weak = await runCli(['admin:create', 'weak.admin', '--password-stdin'], 'short\n');
    expect(weak.code).toBe(1);
    expect(weak.err).toContain('12 to 256 Unicode code points');
    const unknown = await runCli(['frobnicate']);
    expect(unknown.code).toBe(64);
  });

  it('reports whether a worker has a recent heartbeat', async () => {
    // worker-health.mjs is the containers' lightweight copy of the same rule.
    const health = () => runNode(['worker-health.mjs']);
    const before = await runCli(['worker:health']);
    expect(before.code).toBe(1);
    expect(before.out).toContain('no recent heartbeat (last: never)');
    expect((await health()).code).toBe(1);

    const at = Date.now();
    await t.tdb.setClock(new Date(at));
    await recordRun(t.ctx.db, HEARTBEAT_JOB, async () => undefined);
    const after = await runCli(['worker:health']);
    expect(after.code, after.err).toBe(0);
    expect(after.out).toMatch(/^ok \(/);
    const fresh = await health();
    expect(fresh.code, fresh.err).toBe(0);

    // Just inside and just past two minutes.
    await t.tdb.setClock(new Date(at + 119_000));
    expect((await runCli(['worker:health'])).code).toBe(0);
    expect((await health()).code).toBe(0);
    await t.tdb.setClock(new Date(at + 121_000));
    expect((await runCli(['worker:health'])).code).toBe(1);
    expect((await health()).code).toBe(1);
    await t.tdb.setClock(null);
  });
});

describe('demo data command', () => {
  it('loads demo data into an empty database once', async () => {
    const first = await runCli(['seed:demo']);
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain('demo.admin');
    const again = await runCli(['seed:demo']);
    expect(again.code).toBe(1);
    expect(again.err).toContain('demo data needs an empty one');
  });
});
