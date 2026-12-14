#!/usr/bin/env node
// 校园资源预约系统 · 冒烟测试
//
// 对一个启用了模拟身份源的部署（本机演练或测试站）走一遍主要流程，使用 Node 24 自带的 fetch：
//
//   1. /healthz、/readyz 和首页；
//   2. 申请人经统一身份认证（模拟身份源）登录；
//   3. 在需要审批的 JX-205 提交一场预约，计算机学院管理员 demo.cs 登录后批准，申请人看到本场的已批准状态和通知；
//   4. --mail-sink 核对收件人和批准场次。使用真实 SMTP 时核对本场通知所属邮件的投递状态，再人工查收；
//   5. 在自动批准、应用内签到的图书馆研讨间预约今天最近的时段，签到窗口打开后签到；
//   6. 尝试取消本次创建的预约，保留已签到或已开始的场次（--keep 时全部保留）。
//
//   deploy/smoke/run.sh test
//   # 测试站先通过环境变量设置 DEV_IDP_PASSPHRASE，再执行
//   node deploy/smoke/smoke.mjs --base https://test.example.edu/rooms
//
// 选项：
//   --base URL            站点地址，即 APP_BASE_URL（也可用环境变量 SMOKE_BASE）
//   --mail-sink URL       假邮件服务器（deploy/smoke/smtp-sink.mjs）的查询地址
//   --booker-email ADDR   申请人改用自定义账号 smoke.booker 登录，邮件发到这个地址（测真实投递）
//   --checkin-wait MIN    签到窗口在 MIN 分钟内会打开时，等它打开再签到；默认 0，打不开就跳过
//   --mail-wait SEC       等待邮件投递的秒数，默认 240（"已批准"邮件约 1 分钟后合并发出）
//   --keep                保留本次创建的预约
//
// 模拟身份源设了访问口令（DEV_IDP_PASSPHRASE）时，从同名环境变量读取口令，不要写在命令行里。
// 需要演示数据（node src/cli.ts seed:demo）。站点用自签证书时，用 NODE_EXTRA_CA_CERTS 指定根证书。
// 任何一步失败时退出码为 1。仅有通过或跳过时为 0，汇总会列出跳过数量。
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: opts } = parseArgs({
  options: {
    base: { type: 'string', default: process.env.SMOKE_BASE },
    'mail-sink': { type: 'string' },
    'booker-email': { type: 'string' },
    'checkin-wait': { type: 'string', default: '0' },
    'mail-wait': { type: 'string', default: '240' },
    keep: { type: 'boolean', default: false },
  },
});
if (!opts.base) {
  console.error('用法：node deploy/smoke/smoke.mjs --base https://example.edu/rooms [选项]');
  process.exit(2);
}
const BASE = opts.base.replace(/\/+$/, '');
const API = `${BASE}/api/v1`;
const PASSPHRASE = process.env.DEV_IDP_PASSPHRASE ?? '';
const CHECKIN_WAIT_MIN = Number(opts['checkin-wait']);
const MAIL_WAIT_S = Number(opts['mail-wait']);

const APPROVAL_ROOM = 'JX-205';
const APPROVER = 'demo.cs';
const CHECKIN_ROOMS = ['LIB-A1', 'LIB-A2', 'LIB-A3'];
const PURPOSE = '冒烟测试 · Smoke test';

class Skip extends Error {}

// ---- output ---------------------------------------------------------------------------------

const t0 = Date.now();
let failed = false;
let skipped = 0;

async function step(name, fn) {
  const t = Date.now();
  try {
    const detail = await fn();
    console.log(`✔ ${name}${detail ? `：${detail}` : ''}（${Date.now() - t} ms）`);
    return true;
  } catch (err) {
    if (err instanceof Skip) {
      skipped++;
      console.log(`– ${name}：跳过，${err.message}`);
      return false;
    }
    failed = true;
    console.log(`✘ ${name}：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

const hhmm = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const unescapeHtml = (s) =>
  s.replace(
    /&(amp|lt|gt|quot|#39);/g,
    (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e],
  );

// ---- a minimal browser: cookies per origin, no automatic redirects -----------------------------

class Browser {
  cookies = new Map();
  csrf = null;
  user = null;

  async request(url, { method = 'GET', body, headers = {}, json } = {}) {
    const u = new URL(url);
    const h = { ...headers };
    const jar = [...this.cookies].filter(([k]) => k.startsWith(`${u.origin} `));
    if (jar.length)
      h.cookie = jar.map(([k, v]) => `${k.slice(u.origin.length + 1)}=${v}`).join('; ');
    if (json !== undefined) {
      h['content-type'] = 'application/json';
      body = JSON.stringify(json);
    }
    if (this.csrf && method !== 'GET') h['x-csrf-token'] = this.csrf;
    const res = await fetch(u, {
      method,
      body,
      headers: h,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const key = `${u.origin} ${pair.slice(0, eq).trim()}`;
      const value = pair.slice(eq + 1).trim();
      const gone = !value || attrs.some((a) => /^\s*max-age=(0|-)/i.test(a));
      if (gone) this.cookies.delete(key);
      else this.cookies.set(key, value);
    }
    return res;
  }

  async api(method, path, json) {
    const res = await this.request(`${API}${path}`, { method, json });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON: reported below
    }
    if (!res.ok) {
      const code = data?.error?.code ?? text.slice(0, 200);
      throw new Error(`${method} ${path} → ${res.status} ${code}`);
    }
    return data;
  }
}

function location(res, from) {
  const to = res.headers.get('location');
  if (res.status < 300 || res.status >= 400 || !to) {
    throw new Error(`${new URL(from).pathname} 应当跳转，实际是 ${res.status}`);
  }
  return new URL(to, from);
}

/** Sign in through the development identity provider, as a preset account or a custom one. */
async function signIn(account) {
  const b = new Browser();
  const start = `${API}/auth/sso/start`;
  const authorize = location(await b.request(start), start);

  let res = await b.request(authorize);
  const page = await res.text();
  if (res.status !== 200) throw new Error(`身份源登录页 → ${res.status}`);
  const action = /<form method="post" action="([^"]*)"/.exec(page)?.[1];
  if (!action) throw new Error('身份源登录页里没有登录表单');
  const form = new URLSearchParams(
    [...page.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map(([, k, v]) => [
      unescapeHtml(k),
      unescapeHtml(v),
    ]),
  );
  if (page.includes('name="passphrase"')) {
    if (!PASSPHRASE) throw new Error('身份源要求访问口令：设置环境变量 DEV_IDP_PASSPHRASE');
    form.set('passphrase', PASSPHRASE);
  }
  if (account.preset) {
    form.set('account', account.preset);
  } else {
    form.set('account', 'custom');
    for (const key of ['username', 'name', 'department', 'email'])
      form.set(key, account[key] ?? '');
  }
  const post = new URL(unescapeHtml(action), authorize);
  res = await b.request(post, {
    method: 'POST',
    body: form,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  if (res.status !== 302) {
    const error = /role="alert">([^<]*)</.exec(await res.text())?.[1];
    throw new Error(`身份源拒绝登录（${res.status}${error ? ` ${unescapeHtml(error)}` : ''}）`);
  }
  const callback = location(res, post);
  const landing = location(await b.request(callback), callback);
  const error = landing.searchParams.get('error');
  if (error) throw new Error(`登录回调失败：${error}`);

  const session = await b.api('GET', '/auth/session');
  if (!session.user) throw new Error('登录后没有会话');
  b.csrf = session.csrfToken;
  b.user = session.user;
  b.site = session.site;
  return b;
}

// ---- booking helpers ----------------------------------------------------------------------

async function findRoom(b, code) {
  const page = await b.api('GET', `/rooms?q=${encodeURIComponent(code)}`);
  const room = page.items.find((r) => r.code === code);
  if (!room) throw new Error(`找不到资源 ${code}：先运行 seed:demo`);
  return room;
}

/** Open slots without any pending or approved booking, from `from` for `days` days. */
async function freeSlots(b, room, from, days) {
  const cal = await b.api('GET', `/rooms/${room.id}/calendar?from=${from}&days=${days}`);
  return cal.days.flatMap((d) =>
    d.slots
      .filter((s) => !d.bookings.some((x) => x.start < s.end && s.start < x.end))
      .map((s) => ({ roomId: room.id, day: d.day, start: s.start, end: s.end })),
  );
}

/** Book the first candidate the preview puts in `wanted` ('pending' or 'auto'). */
async function book(b, candidates, wanted) {
  if (candidates.length === 0) return null;
  const preview = await b.api('POST', '/bookings/preview', {
    rows: candidates.slice(0, 20),
    attendees: 2,
  });
  const row = preview.rows.find((r) => r.class === wanted);
  if (!row) {
    const why = [...new Set(preview.rows.flatMap((r) => r.reasons.map((x) => x.code)))].join(', ');
    throw new Error(`没有可预约的时段（${why || '全部不可用'}）`);
  }
  const result = await b.api('POST', '/bookings', {
    idempotencyKey: randomBytes(12).toString('base64url'),
    purpose: PURPOSE,
    attendees: 2,
    rows: [{ roomId: row.roomId, day: row.day, start: row.start, end: row.end, stamp: row.stamp }],
  });
  return { id: result.bookingIds[0], row, result };
}

// ---- the run --------------------------------------------------------------------------------

console.log(`冒烟测试 ${BASE}（${new Date().toISOString()}）`);
const created = [];
let booker;
let approval;
let approvedAt;
let approvalNotificationId;

const healthy = await step('健康检查', async () => {
  const origin = new URL(BASE).origin;
  const parts = [];
  for (const path of [`${BASE}/healthz`, `${BASE}/readyz`]) {
    const res = await fetch(path, { signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) throw new Error(`${path.slice(origin.length)} → ${res.status}`);
    parts.push(`${path.slice(BASE.length + 1)} 200`);
  }
  return parts.join('，');
});

await step('首页', async () => {
  const res = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(10_000) });
  const html = await res.text();
  if (res.status !== 200 || !html.includes('<div id="root">')) {
    throw new Error(`/ → ${res.status}，不是应用页面`);
  }
  const noindex = /noindex/.test(res.headers.get('x-robots-tag') ?? '') || html.includes('noindex');
  return `${(html.length / 1024).toFixed(1)} KB${noindex ? '，带 noindex' : ''}`;
});

if (healthy) {
  await step('申请人登录', async () => {
    booker = await signIn(
      opts['booker-email']
        ? {
            username: 'smoke.booker',
            name: '冒烟测试 · 申请人',
            department: 'cs',
            email: opts['booker-email'],
          }
        : { preset: 'demo.student1' },
    );
    return `${booker.user.username}（今天 ${booker.site.today}，${booker.site.campusTz}）`;
  });
}

if (booker) {
  await step(`提交需审批的预约（${APPROVAL_ROOM}）`, async () => {
    const room = await findRoom(booker, APPROVAL_ROOM);
    const tomorrow = new Date(`${booker.site.today}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const from = tomorrow.toISOString().slice(0, 10);
    const booked = await book(booker, await freeSlots(booker, room, from, 14), 'pending');
    if (!booked) throw new Error('两周内没有空闲时段');
    created.push(booked.id);
    approval = { ...booked, room };
    const r = booked.row;
    return `${r.day} ${hhmm(r.start)}–${hhmm(r.end)}，待审批`;
  });
}

if (approval) {
  await step(`管理员批准（${APPROVER}）`, async () => {
    const manager = await signIn({ preset: APPROVER });
    const page = await manager.api(
      'GET',
      `/admin/approvals?roomId=${approval.room.id}&pageSize=100`,
    );
    if (!page.items.some((i) => i.id === approval.id)) throw new Error('待审批列表里没有这场预约');
    const started = Date.now();
    const decided = await manager.api('POST', '/admin/bookings/decide', {
      action: 'approve',
      ids: [approval.id],
    });
    if (decided.succeeded !== 1) throw new Error(`批准失败：${decided.results[0]?.code}`);
    approvedAt = started;
    return '已批准';
  });

  await step('申请人看到结果', async () => {
    const booking = await booker.api('GET', `/bookings/${approval.id}`);
    if (booking.status !== 'approved') throw new Error(`状态是 ${booking.status}`);
    let cursor = null;
    do {
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) params.set('cursor', cursor);
      const page = await booker.api('GET', `/notifications?${params}`);
      const note = page.items.find(
        (n) =>
          n.type === 'booking_approved' && n.payload.items.some((i) => i.bookingId === approval.id),
      );
      if (note) {
        approvalNotificationId = note.id;
        return '状态 approved，本场预约的批准通知已送达';
      }
      // Notifications are newest first. An approval cannot predate its booking.
      if (page.items.some((n) => n.createdAt < booking.createdAt)) break;
      cursor = page.nextCursor;
    } while (cursor);
    throw new Error(`找不到本场预约 ${approval.id} 的批准通知`);
  });
}

if (approvedAt) {
  const to = booker.user.email;
  const { row, room } = approval;
  const slot = `${room.code} ${row.day} ${hhmm(row.start)}–${hhmm(row.end)}`;
  const deadline = approvedAt + MAIL_WAIT_S * 1000;
  if (!opts['mail-sink']) {
    const sent = await step('批准邮件交给 SMTP', async () => {
      if (!booker.site.mail && !opts['booker-email']) throw new Skip('站点没有开启邮件');
      if (!booker.site.mail) throw new Error('指定了测试收件人，站点须开启邮件');
      if (!to || (opts['booker-email'] && to !== opts['booker-email'].trim())) {
        throw new Error('申请人的实际邮箱与测试收件地址不符或为空');
      }
      if (!approvalNotificationId) throw new Error('缺少本场批准通知，无法核对邮件');
      while (Date.now() < deadline) {
        const { status } = await booker.api('GET', `/notifications/${approvalNotificationId}/mail`);
        if (status === 'sent') return `本场通知所属的汇总邮件已交给 SMTP，收件人 ${to}`;
        if (status !== 'open' && status !== 'sending') {
          throw new Error(`本场批准邮件未发出（${status ?? '未入队'}）`);
        }
        await sleep(5_000);
      }
      throw new Error(`${MAIL_WAIT_S} 秒内未确认本场批准邮件交给 SMTP`);
    });
    if (sent)
      await step('收件箱中的批准明细', () => {
        throw new Skip(`请到 ${to} 人工核对批准邮件的场次 ${slot}`);
      });
  } else {
    await step('"已批准"邮件', async () => {
      if (!to) throw new Error('申请人没有邮箱');
      const { catalogs, formatSession } = await import('../../packages/shared/src/i18n/index.ts');
      const locale = booker.user.locale;
      const title = catalogs[locale].notifications.booking_approved.title;
      const name = locale === 'en' ? (room.nameEn ?? room.name) : room.name;
      const session = `${formatSession(row, locale)} · ${room.code} ${name}`;
      const messagesUrl = `${opts['mail-sink'].replace(/\/+$/, '')}/messages`;
      while (Date.now() < deadline) {
        const res = await fetch(messagesUrl, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`假邮件服务器返回 HTTP ${res.status}`);
        const messages = await res.json();
        if (messages.some((m) => !Array.isArray(m.sections))) {
          throw new Error(
            '假邮件服务器未返回正文场次，请用当前版本的 smtp-sink.mjs 重启 mail-sink',
          );
        }
        const mail = messages.find(
          (m) =>
            m.to.includes(to) &&
            Date.parse(m.receivedAt) >= approvedAt &&
            m.sections.some((s) => s.title === title && s.sessions.includes(session)),
        );
        if (mail) return `${to} 收到"${mail.subject}"，已核对 ${slot}`;
        await sleep(5_000);
      }
      throw new Error(`${MAIL_WAIT_S} 秒内未收到给 ${to} 且含本场批准结果的邮件（${slot}）`);
    });
  }
}

if (booker) {
  await step('签到', async () => {
    const now = booker.site.nowMinute;
    const today = booker.site.today;
    let candidates = [];
    let openBefore = 15;
    for (const code of CHECKIN_ROOMS) {
      const room = await findRoom(booker, code);
      if (room.checkin.mode !== 'app') continue;
      openBefore = room.checkin.openBefore;
      candidates.push(
        ...(await freeSlots(booker, room, today, 1)).filter((s) => s.start > now + 1),
      );
    }
    candidates = candidates.sort((a, b) => a.start - b.start);
    const first = candidates[0];
    if (!first) throw new Skip('今天已经没有空闲时段');
    const waitMin = first.start - openBefore - now;
    if (waitMin > CHECKIN_WAIT_MIN) {
      throw new Skip(
        `最近的空闲时段 ${hhmm(first.start)} 开始，签到窗口 ${hhmm(first.start - openBefore)} 才打开` +
          `（加 --checkin-wait ${Math.ceil(waitMin)} 可等待）`,
      );
    }
    const booked = await book(
      booker,
      candidates.filter((c) => c.start === first.start),
      'auto',
    );
    created.push(booked.id);
    let booking = await booker.api('GET', `/bookings/${booked.id}`);
    const opensAt = Date.parse(booking.checkin.opensAt);
    if (opensAt > Date.now()) {
      console.log(
        `  已预约 ${hhmm(first.start)} 开始的时段，等签到窗口打开（${booking.checkin.opensAt}）…`,
      );
      await sleep(opensAt - Date.now() + 3_000);
    }
    booking = await booker.api('POST', `/bookings/${booked.id}/checkin`, {});
    if (booking.checkin.attendance !== 'checked_in') {
      throw new Error(`签到后状态是 ${booking.checkin.attendance}`);
    }
    return `${booking.room.code} ${hhmm(booking.start)}–${hhmm(booking.end)}，已签到`;
  });
}

if (created.length && !opts.keep) {
  await step('取消冒烟预约', async () => {
    const result = await booker.api('POST', '/bookings/cancel', { ids: created });
    if (result.failed) {
      const codes = result.results.filter((r) => !r.ok).map((r) => r.code);
      // Check-in prevents cancellation even when the booking has yet to start.
      if (codes.some((c) => c !== 'NOT_CANCELLABLE')) throw new Error(codes.join(', '));
    }
    return `取消 ${result.succeeded} 场${result.failed ? `，${result.failed} 场不可取消（如已签到或已开始）` : ''}`;
  });
}

const summary = failed ? '有失败' : skipped ? '已执行的检查通过' : '全部通过';
console.log(`${summary}，跳过 ${skipped} 项，用时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
process.exitCode = failed ? 1 : 0;
