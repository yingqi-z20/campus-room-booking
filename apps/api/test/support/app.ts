import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { SessionResponse } from '@rooms/shared/contracts';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { pino } from 'pino';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import type { AppContext } from '../../src/context.ts';
import { sql, type Queryable } from '../../src/db/client.ts';
import { randomToken, uuidv7 } from '../../src/lib/ids.ts';
import { hashPassword } from '../../src/lib/password.ts';
import { createMetrics } from '../../src/metrics.ts';
import { SsoClient } from '../../src/modules/auth/sso.ts';
import { createTestDb, type TestDb } from './db.ts';
import { TEST_CAMPUS_TZ } from './env.ts';

export const TEST_ORIGIN = 'https://rooms.test';
export const TEST_BASE = '/rooms';
export const API = `${TEST_BASE}/api/v1`;
export const WEB_FIXTURE = fileURLToPath(new URL('../fixtures/web', import.meta.url));

export interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  tdb: TestDb;
  client(): Client;
  close(): Promise<void>;
}

/** The full HTTP app on a fresh test database (or a shared one via `options.tdb`). */
export async function createTestApp(
  env: Record<string, string> = {},
  options: { tdb?: TestDb } = {},
): Promise<TestApp> {
  const tdb = options.tdb ?? (await createTestDb());
  const config = loadConfig({
    NODE_ENV: 'test',
    APP_BASE_URL: `${TEST_ORIGIN}${TEST_BASE}`,
    DATABASE_URL: tdb.url,
    CAMPUS_TZ: TEST_CAMPUS_TZ,
    LOG_LEVEL: 'silent',
    WEB_DIST_DIR: WEB_FIXTURE,
    BOOTSTRAP_ADMIN_USERNAMES: 'admin',
    ...env,
  });
  const log = pino({ level: process.env.TEST_LOG_LEVEL ?? 'silent' });
  const ctx: AppContext = {
    config,
    db: tdb.db,
    log,
    sso: config.auth.sso ? new SsoClient(config.auth.sso, log) : null,
    metrics: createMetrics(tdb.db, 'api'),
  };
  const app = await buildApp(ctx);
  await app.ready();
  return {
    app,
    ctx,
    tdb,
    client: () => new Client(app),
    async close() {
      await app.close();
      if (!options.tdb) await tdb.drop();
    },
  };
}

type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A browser stand-in: cookie jar, Origin header, CSRF token and its own client address. */
export class Client {
  readonly app: FastifyInstance;
  readonly jar = new Map<string, string>();
  csrfToken: string | null = null;
  origin: string | null = TEST_ORIGIN;
  ip = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

  constructor(app: FastifyInstance) {
    this.app = app;
  }

  async request(
    method: Method,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    const base: Record<string, string> = {};
    if (this.jar.size > 0) {
      base.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (this.origin) base.origin = this.origin;
      if (this.csrfToken) base['x-csrf-token'] = this.csrfToken;
    }
    const res = await this.app.inject({
      method,
      url,
      remoteAddress: this.ip,
      headers: { ...base, ...headers },
      ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    });
    for (const c of res.cookies as {
      name: string;
      value: string;
      maxAge?: number;
      expires?: Date;
    }[]) {
      const expired =
        c.value === '' || c.maxAge === 0 || (c.expires !== undefined && c.expires.getTime() <= 0);
      if (expired) this.jar.delete(c.name);
      else this.jar.set(c.name, c.value);
    }
    return res;
  }

  get(url: string, headers?: Record<string, string>) {
    return this.request('GET', url, undefined, headers);
  }

  post(url: string, body?: unknown, headers?: Record<string, string>) {
    return this.request('POST', url, body, headers);
  }

  patch(url: string, body?: unknown, headers?: Record<string, string>) {
    return this.request('PATCH', url, body, headers);
  }

  put(url: string, body?: unknown, headers?: Record<string, string>) {
    return this.request('PUT', url, body, headers);
  }

  del(url: string, headers?: Record<string, string>) {
    return this.request('DELETE', url, undefined, headers);
  }

  /** Signs in with a password and keeps the CSRF token for later requests. */
  async login(username: string, password: string): Promise<SessionResponse> {
    const res = await this.post(`${API}/auth/login`, { username, password });
    if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
    const session = res.json<SessionResponse>();
    this.csrfToken = session.csrfToken;
    return session;
  }
}

/** A local (password) account. */
export async function seedLocalUser(
  db: Queryable,
  username: string,
  password: string,
  extra: { enabled?: boolean; name?: string } = {},
): Promise<string> {
  const id = uuidv7();
  await db.query(sql`
    insert into users (id, username, name, source, password_hash, enabled)
    values (${id}, ${username}, ${extra.name ?? username}, 'local', ${await hashPassword(password)},
            ${extra.enabled ?? true})`);
  return id;
}

let userSeq = 0;

export interface SignedIn {
  client: Client;
  userId: string;
  username: string;
}

/**
 * A signed-in user with the given roles: `schoolAdmin`, administrator of `adminOf`
 * departments, manager (grant holder) of `grants` rooms, member of `departmentId`.
 */
export async function signIn(
  t: TestApp,
  options: {
    username?: string;
    name?: string;
    email?: string | null;
    schoolAdmin?: boolean;
    adminOf?: string[];
    grants?: string[];
    departmentId?: string | null;
  } = {},
): Promise<SignedIn> {
  const username = options.username ?? `user${++userSeq}x${process.pid % 1000}${Date.now() % 1000}`;
  const password = 'test password 2026';
  const db = t.ctx.db;
  const userId = await seedLocalUser(db, username, password, { name: options.name ?? username });
  await db.query(sql`
    update users set email = ${options.email === undefined ? `${username}@example.edu` : options.email},
      department_id = ${options.departmentId ?? null}
    where id = ${userId}`);
  const departments: (string | null)[] = [
    ...(options.schoolAdmin ? [null] : []),
    ...(options.adminOf ?? []),
  ];
  for (const departmentId of departments) {
    await db.query(sql`
      insert into admin_roles (id, user_id, department_id) values (${uuidv7()}, ${userId}, ${departmentId})`);
  }
  for (const roomId of options.grants ?? []) {
    await db.query(sql`insert into room_grants (room_id, user_id) values (${roomId}, ${userId})`);
  }
  const client = new Client(t.app);
  await client.login(username, password);
  return { client, userId, username };
}

export function errorCode(res: LightMyRequestResponse): string | undefined {
  return res.json<{ error?: { code?: string } }>().error?.code;
}

/** Resolves once at least `count` statements in the test database wait for a lock. */
export async function lockWaiters(t: TestApp, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const row = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`);
    if ((row?.n ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fewer than ${count} statements are waiting for a lock`);
}

/** A multipart/form-data body with one file and optional text fields. */
export function multipart(
  type: string,
  data: Buffer,
  filename: string | null = 'upload',
  field = 'file',
  fields: Record<string, string> = {},
) {
  const boundary = `----rooms${randomToken(8)}`;
  const text = Object.entries(fields)
    .map(
      ([name, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    )
    .join('');
  const fileParam = filename === null ? '' : `; filename="${filename}"`;
  const head = Buffer.from(
    text +
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"${fileParam}\r\n` +
      `Content-Type: ${type}\r\n\r\n`,
  );
  return {
    payload: Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}
