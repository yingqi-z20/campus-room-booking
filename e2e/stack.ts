/**
 * Starts one piece of the end-to-end setup for Playwright's `webServer` (see stacks.ts):
 *
 *   node e2e/stack.ts idp           the development identity provider
 *   node e2e/stack.ts llm           a stand-in for the assistant's language model
 *   node e2e/stack.ts api <stack>   recreates the stack's database (migrations, the movable
 *                                   clock, demo data), then serves the API and the built web app
 *
 * Children get an explicit environment, never the developer's .env or shell settings.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { addDays } from './support/db.ts';
import {
  BASE_PATH,
  CAMPUS_TZ,
  databaseName,
  databaseUrl,
  IDP_CLIENT,
  IDP_ISSUER,
  IDP_PASSPHRASE,
  IDP_PORT,
  LLM_PORT,
  maintenanceUrl,
  STACKS,
  type StackName,
} from './support/stacks.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLOCK_SQL = new URL('./support/clock.sql', import.meta.url);

/** Only what a process needs to run; nothing from the developer's environment leaks in. */
function baseEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'LANG'];
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => keep.includes(k) || k.startsWith('PG')),
  );
}

function apiEnv(stack: StackName): NodeJS.ProcessEnv {
  const { port } = STACKS[stack];
  return {
    ...baseEnv(),
    NODE_ENV: 'test',
    APP_BASE_URL: `http://localhost:${port}${BASE_PATH}`,
    HOST: '127.0.0.1',
    PORT: String(port),
    TRUST_PROXY: 'loopback',
    RATE_LIMIT_PER_MINUTE: '0',
    LOG_LEVEL: 'warn',
    DATABASE_URL: databaseUrl(databaseName(stack)),
    DATABASE_POOL_MAX: '10',
    CAMPUS_TZ,
    DEFAULT_LOCALE: 'zh-CN',
    AUTH_LOCAL_ENABLED: 'true',
    AUTH_SSO_MODE: 'oidc',
    SSO_ISSUER_URL: IDP_ISSUER,
    SSO_CLIENT_ID: IDP_CLIENT.id,
    SSO_CLIENT_SECRET: IDP_CLIENT.secret,
    SSO_ALLOW_HTTP: 'true',
    BOOTSTRAP_ADMIN_USERNAMES: '',
    MAIL_ENABLED: 'false',
    UPLOAD_DIR: join(tmpdir(), `rooms-e2e-${stack}`, 'uploads'),
    SITE_NOINDEX: 'true',
    LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    LLM_API_KEY: 'e2e-not-a-secret',
    LLM_MODEL: 'e2e-model',
  };
}

function idpEnv(): NodeJS.ProcessEnv {
  return {
    ...baseEnv(),
    DEV_IDP_HOST: '127.0.0.1',
    DEV_IDP_PORT: String(IDP_PORT),
    DEV_IDP_ISSUER: IDP_ISSUER,
    DEV_IDP_CLIENT_ID: IDP_CLIENT.id,
    DEV_IDP_CLIENT_SECRET: IDP_CLIENT.secret,
    DEV_IDP_REDIRECT_URIS: Object.values(STACKS)
      .map(({ port }) => `http://localhost:${port}${BASE_PATH}/api/v1/auth/sso/callback`)
      .join(','),
    DEV_IDP_PASSPHRASE: IDP_PASSPHRASE,
    DEV_IDP_EMAIL_DOMAIN: 'example.edu',
  };
}

/** Runs a script to completion; fails loudly with its output. */
function run(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${script} ${args.join(' ')} exited with ${code}`)),
    );
  });
}

/** Runs a long-lived child and mirrors its fate: signals go to it, its exit ends us. */
function serve(script: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, [script], { cwd: ROOT, env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
  return child;
}

async function prepareDatabase(stack: StackName, env: NodeJS.ProcessEnv): Promise<void> {
  const name = databaseName(stack);
  const admin = new pg.Client({ connectionString: maintenanceUrl() });
  await admin.connect();
  try {
    await admin.query(`drop database if exists "${name}" with (force)`);
    await admin.query(
      `create database "${name}" template template0 encoding 'UTF8' locale_provider libc locale 'C'`,
    );
  } finally {
    await admin.end();
  }
  await run('apps/api/src/cli.ts', ['migrate'], env);

  // Every run starts at 09:30 on the next Monday (campus time), whatever the real date.
  const db = new pg.Client({ connectionString: databaseUrl(name) });
  await db.connect();
  try {
    await db.query(readFileSync(CLOCK_SQL, 'utf8'));
    await db.query(
      `update _e2e_clock set offset_ms = (extract(epoch from (
         ((date_trunc('week', (clock_timestamp() at time zone $1) + interval '7 days')
           + interval '9 hours 30 minutes') at time zone $1) - clock_timestamp())) * 1000)::bigint`,
      [CAMPUS_TZ],
    );
  } finally {
    await db.end();
  }
  await run('apps/api/src/cli.ts', ['seed:demo'], env);
}

/**
 * Answers like an OpenAI-compatible provider: a search for "tomorrow" (明天) with the head
 * count, afternoon and projector when mentioned; a question back for anything else. Given
 * the search's options, it picks the first ones. For the microscope example, the pick fails.
 */
function fakeModel(): void {
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: { role: string; content: string }[];
        tools?: unknown[];
      };
      const today = /Today is (\d{4}-\d{2}-\d{2})/.exec(body.messages[0]?.content ?? '')?.[1];
      const last = body.messages.at(-1);
      const text = last?.content ?? '';
      const request = body.messages.findLast((message) => message.role === 'user')?.content ?? '';
      const microscope = /显微镜|microscope/i.test(request);
      const roomCode = /\b[A-Z]+-[A-Z0-9]+\b/.exec(request)?.[0];
      const dayInRequest = /\d{4}-\d{2}-\d{2}/.exec(request)?.[0];
      const bookingName = /的“([^”]+)”预约/.exec(text)?.[1];
      const previous = body.messages.findLast(
        (m) => m.role === 'tool' && m.content.startsWith('{"shown":'),
      );
      const firstRoom =
        previous &&
        (JSON.parse(previous.content) as { shown: { resource?: string }[] }).shown[0]?.resource;
      const resource = roomCode ?? firstRoom;
      const lookup = (name: string, args: Record<string, unknown>) => ({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_e2e_info',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      let message: Record<string, unknown>;
      if (!body.tools?.length && last?.role === 'user') {
        message = { role: 'assistant', content: '查询结果如下。' };
      } else if (last?.role === 'tool') {
        if (microscope) {
          res.writeHead(503).end('Model selection unavailable');
          return;
        }
        const found = (JSON.parse(text) as { options: { n: number }[] }).options;
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_e2e_pick',
              type: 'function',
              function: {
                name: 'show_options',
                arguments: JSON.stringify({
                  options: found.slice(0, 6).map((o) => o.n),
                  message: '这些资源的简介都符合你的要求。',
                }),
              },
            },
          ],
        };
      } else if (text === '列出编号含短横线且评分至少为 1 分的资源') {
        message = lookup('get_room_info', { resources: ['-'], minRating: 1, sections: ['rating'] });
      } else if (text === '图书馆里有哪些能坐 8 人的资源？') {
        message = lookup('get_room_info', { building: '图书馆', attendees: 8 });
      } else if (bookingName) {
        message = lookup('get_my_bookings', {
          from: dayInRequest,
          to: dayInRequest,
          resource: bookingName,
        });
      } else if (text === '第七条预约' || text === '第一条预约') {
        message = lookup('get_my_bookings', { item: text === '第七条预约' ? 7 : 1 });
      } else if (/我.*签到/.test(text)) {
        const day = dayInRequest ?? (today && addDays(today, 1));
        message = lookup('get_my_bookings', { from: day, to: day, resource });
      } else if (text.startsWith('列出主校区')) {
        message = lookup('get_room_info', {
          campus: 'main',
          attendees: Number(/(\d+) 人/.exec(text)?.[1]),
          resources: text.includes('Strasse') ? ['Strasse'] : [],
        });
      } else if (text.includes('同名研讨间') && text.includes('排期')) {
        message = lookup('get_room_info', {
          resources: ['同名研讨间', ...(roomCode ? [roomCode] : [])],
          sections: ['calendar', 'rules'],
          from: dayInRequest,
          days: 2,
        });
      } else if (/评分|规则/.test(text)) {
        message = lookup('get_room_info', {
          resources: resource ? [resource] : ['教室'],
          highestRated: text.includes('最高'),
          sections: [text.includes('评分') ? 'rating' : 'rules'],
        });
      } else if (today && /明天|tomorrow/i.test(text)) {
        const day = addDays(today, 1);
        const people = /(\d+)\s*(人|people|person)/i.exec(text)?.[1];
        const minRating = /至少 ([\d.]+) 星/.exec(text)?.[1];
        const args = {
          day,
          resource: microscope ? '显微镜' : (resource ?? null),
          ...(microscope ? { duration: 120 } : {}),
          ...(people ? { attendees: Number(people) } : {}),
          ...(minRating ? { minRating: Number(minRating) } : {}),
          ...(text.includes('优先高分') ? { highestRated: true } : {}),
          ...(/下午|afternoon/i.test(text) ? { earliest: '13:00', latest: '18:00' } : {}),
          ...(/投影|projector/i.test(text) ? { tags: ['projector'] } : {}),
        };
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_e2e',
              type: 'function',
              function: { name: 'find_rooms', arguments: JSON.stringify(args) },
            },
          ],
        };
      } else {
        message = {
          role: 'assistant',
          content: /[a-z]/i.test(text) ? 'Which day?' : '请问是哪一天？',
        };
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  server.listen(LLM_PORT, '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

async function main(): Promise<void> {
  const [mode, name] = process.argv.slice(2);
  if (mode === 'idp') {
    serve('tools/dev-idp/src/main.ts', idpEnv());
    return;
  }
  if (mode === 'llm') {
    fakeModel();
    return;
  }
  if (mode === 'api' && (name === 'desk' || name === 'mob')) {
    if (!existsSync(join(ROOT, 'apps/web/dist/index.html'))) {
      throw new Error('apps/web/dist is missing: run `pnpm build` first (pnpm e2e does)');
    }
    const env = apiEnv(name);
    rmSync(join(tmpdir(), `rooms-e2e-${name}`), { recursive: true, force: true });
    await prepareDatabase(name, env);
    serve('apps/api/src/main.ts', env);
    return;
  }
  throw new Error('usage: node e2e/stack.ts idp | llm | api <desk|mob>');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
