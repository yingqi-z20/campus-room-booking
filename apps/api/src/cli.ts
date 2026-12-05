import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, type AppConfig } from './config.ts';
import { Database } from './db/client.ts';
import { assertSchemaReady, runMigrations, SchemaError } from './db/migrate.ts';
import { createLogger } from './log.ts';
import { passwordProblem } from './lib/password.ts';
import { DemoSeedError, seedDemo } from './modules/demo/seed.ts';
import { workerHeartbeat } from './modules/system/service.ts';
import { createLocalAdmin, LocalAdminError } from './modules/users/local-admin.ts';
import { createMetrics } from './metrics.ts';

const HELP = `空间预约系统命令行 · Space Booking CLI

用法 Usage: pnpm cli <command> [options]

  migrate                    应用数据库迁移（可重复执行）
                             Apply pending database migrations (idempotent)
  admin:create <username>    创建本地应急管理员，或重置其密码
                             Create a local break-glass administrator, or reset its password
      --name <name>          显示名称 Display name (default: 系统管理员)
      --password-stdin       从标准输入读取密码；否则生成随机密码并只显示一次
                             Read the password from stdin; otherwise a random one is printed once
  seed:demo                  向空库灌入演示数据（校区、院系、房间、演示用户与预约）
                             Fill an empty database with demo data (campuses, rooms, people, bookings)
  worker:health              后台进程两分钟内有心跳则退出码为 0（供容器健康检查）
                             Exit 0 if a worker reported in within two minutes (container health check)
`;

class UsageError extends Error {
  override name = 'UsageError';
}

const USERNAME = /^[\p{L}\p{N}._@+-]{1,64}$/u;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function generatePassword(username: string): string {
  for (;;) {
    const candidate = randomBytes(18).toString('base64url');
    if (!passwordProblem(candidate, username)) return candidate;
  }
}

async function adminCreate(config: AppConfig, db: Database, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, 'password-stdin': { type: 'boolean' } },
  });
  const username = positionals[0]?.trim().toLowerCase() ?? '';
  if (!USERNAME.test(username) || positionals.length > 1) {
    throw new UsageError('需要一个合法的用户名 A single valid username is required');
  }
  await assertSchemaReady(db.pool, config.campusTz);

  let password: string;
  const fromStdin = values['password-stdin'] === true;
  if (fromStdin) {
    password = (await readStdin()).replace(/\r?\n$/, '');
    const rule = passwordProblem(password, username);
    if (rule) {
      throw new UsageError(
        `密码不符合要求（${rule}）：至少 12 位、不含用户名、不过于简单 ` +
          '(at least 12 characters, not containing the username, not too simple)',
      );
    }
  } else {
    password = generatePassword(username);
  }

  const name = values.name?.trim() || '系统管理员';
  const { created } = await createLocalAdmin(db, { username, name, password });
  console.log(
    created
      ? `已创建全校管理员 ${username} · Created school administrator ${username}`
      : `已重置 ${username} 的密码并撤销其全部会话 · Reset the password of ${username} and signed it out`,
  );
  if (!fromStdin) {
    console.log(`密码 Password: ${password}`);
    console.log('（只显示这一次，请妥善保存 · Shown once; store it safely）');
  }
  if (!config.auth.localEnabled) {
    console.warn('注意：AUTH_LOCAL_ENABLED=false，当前无法用密码登录 · Local sign-in is disabled');
  }
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return command ? 0 : 64;
  }
  const config = loadConfig();
  const log = createLogger({ logLevel: 'warn' }, 'cli');
  const db = new Database({ url: config.db.url, max: 2, applicationName: 'rooms-cli', log });
  try {
    switch (command) {
      case 'migrate': {
        const { applied } = await runMigrations(db.pool, config.campusTz);
        console.log(
          applied > 0
            ? `已应用 ${applied} 个迁移 · Applied ${applied} migration(s)`
            : '数据库已是最新 · Database is up to date',
        );
        return 0;
      }
      case 'admin:create':
        await adminCreate(config, db, args);
        return 0;
      case 'seed:demo': {
        await assertSchemaReady(db.pool, config.campusTz);
        const summary = await seedDemo({
          config,
          db,
          log,
          sso: null,
          metrics: createMetrics(db, 'worker'),
        });
        console.log(
          `已灌入演示数据 · Demo data loaded: ${summary.rooms} rooms, ` +
            `${summary.pastBookings} past and ${summary.upcomingBookings} upcoming bookings`,
        );
        console.log(
          `演示用户（通过统一身份认证以同名账号登录）· Demo people (sign in through SSO): ` +
            summary.users.join(', '),
        );
        return 0;
      }
      case 'worker:health': {
        const { lastSeenAt, alive } = await workerHeartbeat(db);
        const seen = lastSeenAt?.toISOString() ?? 'never';
        console.log(alive ? `ok (${seen})` : `no recent heartbeat (last: ${seen})`);
        return alive ? 0 : 1;
      }
      default:
        console.error(`未知命令 Unknown command: ${command}\n\n${HELP}`);
        return 64;
    }
  } finally {
    await db.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (
      err instanceof ConfigError ||
      err instanceof SchemaError ||
      err instanceof UsageError ||
      err instanceof LocalAdminError ||
      err instanceof DemoSeedError
    ) {
      console.error(err.message);
      process.exitCode = err instanceof ConfigError ? 78 : 1;
    } else {
      console.error(err);
      process.exitCode = 1;
    }
  },
);
