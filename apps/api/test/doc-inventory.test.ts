import { expect, it } from 'vitest';
import { referenceNames } from '../../../tools/doc-inventory.ts';

it('only counts configuration entries, including multiple variables per cell', () => {
  const prose = [
    '| 变量 | 默认 | 说明 |',
    '| ---- | ---- | ---- |',
    '| `NODE_ENV` | `development` | 生产环境必须设置 `APP_BASE_URL` |',
    '',
    '| 变量 | 默认 | 说明 |',
    '| :--- | ---: | ---- |',
    '| `SMTP_USER`、`SMTP_PASS` | 不设 | 与 `SMTP_HOST` 一起使用 |',
    '',
    '| 变量 | 程序默认 | 开发模板 |',
    '| ---- | -------- | -------- |',
    '| `TRUST_PROXY` | 不设 | `loopback` |',
  ].join('\n');
  expect(referenceNames(prose, '变量')).toEqual(new Set(['NODE_ENV', 'SMTP_USER', 'SMTP_PASS']));
});

it('reads table and worker names from their respective reference columns', () => {
  const tables = '| 分组 | 表 |\n| --- | --- |\n| 登录 | `sessions`、`auth_requests`（登录中） |';
  const jobs =
    '| 任务 | 频率 | 作用 |\n| --- | --- | --- |\n| 爽约（`no-shows`） | 每分钟 | 读取 `bookings` |';
  expect(referenceNames(tables, '表')).toEqual(new Set(['sessions', 'auth_requests']));
  expect(referenceNames(jobs, '任务')).toEqual(new Set(['no-shows']));
});
