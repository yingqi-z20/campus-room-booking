import { readFile } from 'node:fs/promises';
import { formatDay } from '../../packages/shared/src/i18n/index.ts';
import { addDays, zhShortDay } from '../support/db.ts';
import {
  expect,
  expectNoOverflow,
  expectToast,
  signOutThroughSso,
  snap,
  test,
} from '../support/test.ts';

test('keeps the booking draft while its attachment finishes on another page', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student3');
  await page.goto('book');
  const uploads = '**/api/v1/bookings/attachments';
  const release = Promise.withResolvers<void>();
  await page.route(
    uploads,
    async (route) => {
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await Promise.all([
      page.waitForRequest(uploads),
      page.getByLabel('附件', { exact: true }).setInputFiles({
        name: '议程.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('周会议程'),
      }),
    ]);
    const browse = page.getByRole('link', { name: '浏览资源目录' });
    const directory = page.getByRole('heading', { level: 1, name: '资源目录' });
    await browse.click();
    await expect(directory).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('button', { name: '添加附件' })).toBeDisabled();
    await page.getByLabel('预约用途').fill('讨论议程');
    await browse.click();
    await expect(directory).toBeVisible();
    const result = page.waitForResponse(uploads);
    release.resolve();
    expect((await result).status()).toBe(200);
    await page.goBack();
    await expect(page.getByRole('button', { name: '移除附件 议程.txt' })).toBeVisible();
    await expect(page.getByLabel('预约用途')).toHaveValue('讨论议程');
    await page.reload();
    await expect(page.getByRole('button', { name: '移除附件 议程.txt' })).toBeVisible();
  } finally {
    release.resolve();
  }
});

test('cancels a replacement and can discard the batch during an upload', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student3');
  await page.goto('book');
  const input = page.getByLabel('附件', { exact: true });
  const original = { name: '原议程.txt', mimeType: 'text/plain', buffer: Buffer.from('议程') };
  await input.setInputFiles(original);
  const remove = page.getByRole('button', { name: '移除附件 原议程.txt' });
  await expect(remove).toBeVisible();

  const release = Promise.withResolvers<void>();
  const uploads = '**/api/v1/bookings/attachments';
  await page.route(uploads, async (route) => {
    await release.promise;
    await route.abort();
  });
  const replace = () =>
    Promise.all([
      page.waitForRequest(uploads),
      input.setInputFiles({ ...original, name: '新议程.txt' }),
    ]);
  const cancel = page.getByRole('button', { name: '取消上传' });
  try {
    await replace();
    await cancel.scrollIntoViewIfNeeded();
    await expectNoOverflow(page);
    await snap(page, 'booking-attachment-upload', { fullPage: false });
    await cancel.click();
    await expect(remove).toBeEnabled();
    await page.getByRole('button', { name: '保留原附件' }).click();

    await replace();
    await page.getByRole('button', { name: '放弃整批' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '放弃整批' }).click();
    await expect(cancel).toHaveCount(0);
    release.resolve();
    await page.reload();
    await expect(page.getByRole('button', { name: '添加附件' })).toBeEnabled();
    await expect(remove).toHaveCount(0);
  } finally {
    release.resolve();
  }
});

test('shows an offline upload error in the selected language', async ({
  page,
  context,
  signIn,
}) => {
  await signIn('demo.student3');
  await page.goto('book');
  await expect(page.getByRole('button', { name: '添加附件' })).toBeEnabled();
  // This isolated context stays offline, including while changing the shared user's language.
  await context.setOffline(true);
  await page.getByLabel('附件', { exact: true }).setInputFiles({
    name: '材料.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('材料'),
  });
  await expect(page.getByText('无法连接服务器，请检查网络后重试')).toBeVisible();
  await expect(page.getByRole('button', { name: '不附文件' })).toBeEnabled();
  await page.getByRole('button', { name: '语言' }).click();
  await page.getByRole('menuitem', { name: 'English' }).click();
  const networkError = page.getByText(
    'Cannot reach the server. Check your connection and try again.',
  );
  await expect(networkError).toBeVisible();
  await page.getByRole('button', { name: 'Continue without a file' }).click();
  await expect(networkError).toBeHidden();
});

test('clears the open booking form when another account signs in on a second tab', async ({
  page,
  context,
  signIn,
}) => {
  await signIn('demo.student2');
  await page.goto('book');
  const purpose = page.getByLabel('预约用途');
  await purpose.fill('上一位同学的预约');
  await page.getByLabel('附件', { exact: true }).setInputFiles({
    name: 'agenda.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('agenda'),
  });
  const attachment = page.getByRole('button', { name: '移除附件 agenda.txt' });
  await expect(attachment).toBeVisible();

  const other = await context.newPage();
  await other.goto('book');
  await other.getByRole('button', { name: /^当前账号/ }).click();
  // The confirmed logout must hide the form even if this tab cannot recheck the cookie.
  const session = '**/api/v1/auth/session';
  await page.route(session, (route) => route.fulfill({ status: 503 }));
  await Promise.all([
    page.waitForResponse((res) => res.url().endsWith('/auth/session') && res.status() === 503),
    signOutThroughSso(other),
  ]);
  await expect(page).toHaveURL(/\/rooms\/login/);
  await expect(purpose).toHaveCount(0);
  await page.unroute(session);
  await signIn('demo.student1', other);

  // The original tab learns about the new SSO session while its cache is still fresh.
  await expect(page.getByRole('button', { name: '当前账号：演示 · 王同学' })).toBeVisible();
  await page.bringToFront();
  await expect(purpose).toHaveValue('');
  await expect(attachment).toHaveCount(0);
  await purpose.fill('新预约');
  await page.reload();
  await expect(purpose).toHaveValue('新预约');
  await expect(attachment).toHaveCount(0);
});

test('clears a saved draft when another tab signs out during the first session request', async ({
  page,
  context,
  signIn,
}) => {
  await signIn('demo.student2');
  const opening = await context.newPage();
  await opening.goto('book');
  const purpose = opening.getByLabel('预约用途');
  await purpose.fill('退出前的预约草稿');
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await opening.route(
    '**/api/v1/auth/session',
    async (route) => {
      const previousSession = await route.fetch();
      received.resolve();
      await release.promise;
      await route.fulfill({ response: previousSession });
    },
    { times: 1 },
  );
  try {
    await opening.reload();
    await received.promise;
    await page.getByRole('button', { name: /^当前账号/ }).click();
    await signOutThroughSso(page);
    await expect(opening).toHaveURL(/\/rooms\/login/);
  } finally {
    release.resolve();
  }
  // The same user would recover an uncleared draft on their next sign-in.
  await signIn('demo.student2');
  await expect(purpose).toHaveValue('');
  await opening.reload();
  await expect(purpose).toHaveValue('');
});

test('waits for the fresh token when another tab opens during an upload retry', async ({
  page,
  context,
  signIn,
}) => {
  await signIn('demo.student3');
  const session = '**/api/v1/auth/session';
  await page.route(
    session,
    async (route) => {
      const res = await route.fetch();
      const sessionData = (await res.json()) as Record<string, unknown>;
      await route.fulfill({
        response: res,
        json: { ...sessionData, csrfToken: 'old-token' },
      });
    },
    { times: 1 },
  );
  await page.goto('book');
  await expect(page.getByRole('button', { name: '添加附件' })).toBeEnabled();

  const refreshing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    session,
    async (route) => {
      refreshing.resolve();
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    const rejected = page.waitForResponse(
      (res) => res.url().endsWith('/bookings/attachments') && res.status() === 403,
    );
    await page.getByLabel('附件', { exact: true }).setInputFiles({
      name: '课表.txt',
      mimeType: 'text/plain',
      buffer: Buffer.alloc(9 * 1024 * 1024, 'a'),
    });
    expect(await (await rejected).json()).toMatchObject({ error: { code: 'CSRF_FAILED' } });
    await refreshing.promise;
    const other = await context.newPage();
    await other.goto('book');
    await expect(page.getByRole('button', { name: '移除附件 课表.txt' })).toBeVisible();
  } finally {
    release.resolve();
  }
});

test('books from the week calendar; the manager approves one and rejects the other', async ({
  page,
  signIn,
  person,
  db,
  today,
  phone,
}) => {
  const room = await db.room('KJ-402');
  // Start past the demo bookings. A retry shares the database with the previous attempt.
  const monday = addDays(today, 14 + 7 * test.info().retry);
  const tuesday = addDays(monday, 1);
  const wednesday = addDays(monday, 2);

  await signIn('demo.student2');
  await page.goto(`room/${room.id}?week=${monday}`);
  await expect(page.getByRole('heading', { level: 1, name: room.name })).toBeVisible();
  const slot = (day: string) =>
    page.getByRole('button', { name: new RegExp(`^${zhShortDay(day)} 13:30–15:10`) });
  await expect(slot(tuesday)).toHaveAccessibleName(/空闲$/);
  await slot(tuesday).click();
  await slot(wednesday).click();
  await expect(slot(tuesday)).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByRole('status').filter({ hasText: '预约清单中有 2 个场次' }),
  ).toBeAttached();
  await expectNoOverflow(page);
  await snap(page, 'room-calendar');

  await page.getByRole('link', { name: '填写预约信息' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '批量预约' })).toBeVisible();
  await page.getByLabel('参加人数').fill('8');
  await page.getByRole('button', { name: '逐场预览' }).click();
  await expect(page.getByText('共 2 场：0 场立即生效，2 场需审批，0 场不可预约')).toBeVisible();
  await page.getByLabel('预约用途').fill('课题组周会');
  await expect(
    page.getByRole('button', { name: '添加附件', exact: true }),
  ).toHaveAccessibleDescription(/同批场次共用.*各项资源的管理者都能下载.*自动批准.*长期保留/);
  const attachmentInput = page.getByLabel('附件', { exact: true });
  const confirm = page.getByRole('button', { name: '确认提交' });
  const empty = { name: '空文件.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) };
  await attachmentInput.setInputFiles(empty);
  await expect(confirm).toBeDisabled();
  await page.getByRole('button', { name: '不附文件' }).click();
  await expect(confirm).toBeEnabled();

  // The attachment uploads as soon as it is picked; submitting claims it.
  const plan = Buffer.from('%PDF-1.4 课题组周会议程');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '添加附件', exact: true }).click(),
  ]);
  await chooser.setFiles({ name: '活动方案.pdf', mimeType: 'application/pdf', buffer: plan });
  await expect(page.getByRole('button', { name: '移除附件 活动方案.pdf' })).toBeVisible();
  await expect(page.getByRole('button', { name: '更换附件', exact: true })).toBeEnabled();
  await snap(page, 'booking-attachment-form', { fullPage: false });
  const replacement = { name: '新议程.txt', mimeType: 'text/plain', buffer: Buffer.from('新议程') };
  await attachmentInput.setInputFiles(empty);
  await expect(confirm).toBeDisabled();
  await expectNoOverflow(page);
  await snap(page, 'booking-attachment-choice');
  await page.getByRole('button', { name: '保留原附件' }).click();
  await expect(confirm).toBeEnabled();

  await page.route('**/api/v1/bookings/attachments', (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });
  await attachmentInput.setInputFiles(replacement);
  await expect(page.getByRole('button', { name: '保留原附件' })).toBeVisible();
  await expect(confirm).toBeDisabled();
  await page.reload();
  await page.getByRole('button', { name: '逐场预览' }).click();
  await expect(page.getByText('共 2 场：0 场立即生效，2 场需审批，0 场不可预约')).toBeVisible();
  await expect(confirm).toBeDisabled();
  await page.getByRole('button', { name: '保留原附件' }).click();
  await expectNoOverflow(page);
  await confirm.click();

  await expect(page).toHaveURL(/\/me\/bookings/);
  await expect(page.getByText('预约已提交，请在这里跟踪各场次的审批进度。')).toBeVisible();
  // My bookings spells out the year for sessions after New Year.
  const row = (day: string) =>
    page
      .getByRole('listitem')
      .filter({
        hasText: day.slice(0, 4) === today.slice(0, 4) ? zhShortDay(day) : formatDay(day, 'zh-CN'),
      })
      .filter({ hasText: room.code });
  await expect(row(tuesday)).toContainText('待审批');
  await expect(row(wednesday)).toContainText('待审批');
  await expect(row(tuesday)).toContainText('课题组周会 · 8 人');
  const attachment = `下载附件：活动方案.pdf（${plan.length} B）`;
  await expect(row(tuesday).getByRole('link', { name: attachment })).toBeVisible();
  await expect(row(wednesday).getByRole('link', { name: attachment })).toBeVisible();
  await expectNoOverflow(page);

  // The teacher who manages the room decides.
  const unread = async () =>
    (
      await db.one<{ n: number }>(
        `select count(*)::int as n from notifications n join users u on u.id = n.user_id
         where u.username = 'demo.student2' and n.read_at is null`,
      )
    ).n;
  const before = await unread();
  const manager = await person('demo.teacher');
  // The room's calendar names the applicant and the purpose once the manager asks for them.
  await manager.goto(`room/${room.id}?week=${monday}`);
  const requested = manager.getByRole('button', {
    name: new RegExp(`^${zhShortDay(tuesday)} 13:30–15:10`),
  });
  await expect(requested).toHaveAccessibleName(/有待审$/);
  await expect(requested).not.toContainText('课题组周会');
  const details = manager.getByRole('switch', { name: '显示预约详情' });
  await expect(details).not.toBeChecked();
  await details.click();
  await expect(requested).toContainText('演示 · 陈同学 (demo.student2)');
  await expect(requested).toContainText('课题组周会');
  await expect(requested).toContainText('8 人');
  await expect(requested).toHaveAccessibleDescription(/课题组周会/);
  if (!phone) {
    // The slot grew with the details; the other days' rows grew with it.
    const top = async (day: string) =>
      Math.round(
        (await manager
          .getByRole('button', { name: new RegExp(`^${zhShortDay(day)} 15:10–16:50`) })
          .boundingBox())!.y,
      );
    expect(await top(monday)).toBe(await top(tuesday));
  }
  await expectNoOverflow(manager);
  await snap(manager, 'room-calendar-details');
  await manager.goto('admin/approvals');
  await expect(manager.getByRole('heading', { level: 1, name: '待审批' })).toBeVisible();
  const label = (day: string) => `${room.code} ${zhShortDay(day)} 13:30–15:10 演示 · 陈同学`;
  const approve = manager.getByRole('button', { name: `批准 ${label(tuesday)}` });
  // The managers can download what the applicant attached, never opened in the site.
  const managerFile = manager
    .getByRole('listitem')
    .filter({ has: approve })
    .getByRole('link', { name: attachment });
  const [download] = await Promise.all([manager.waitForEvent('download'), managerFile.click()]);
  expect(download.suggestedFilename()).toBe('活动方案.pdf');
  expect(await readFile(await download.path())).toEqual(plan);
  await snap(manager, 'booking-attachment-download', { fullPage: false });
  await manager.route(
    '**/api/v1/bookings/*/attachment',
    (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }),
    { times: 1 },
  );
  await managerFile.click();
  await expectToast(manager, '此附件已不可用。');
  // Approving one request needs no confirmation; rejecting asks for an optional reason.
  await approve.click();
  await expectToast(manager, '已批准 1 个申请');
  await manager.getByRole('button', { name: `驳回 ${label(wednesday)}` }).click();
  const dialog = manager.getByRole('alertdialog');
  await dialog.getByLabel('驳回理由（选填）').fill('当天有学院活动');
  await dialog.getByRole('button', { name: '驳回' }).click();
  await expectToast(manager, '已驳回 1 个申请');
  await expect(approve).toHaveCount(0);
  await expectNoOverflow(manager);
  await snap(manager, 'approvals');

  // The student is told about both decisions.
  await page.reload();
  expect(await unread()).toBe(before + 2);
  const bell = page.getByRole('link', { name: `通知 · ${before + 2} 条未读` });
  await expect(bell).toBeVisible();
  await bell.click();
  await expect(page.getByRole('heading', { level: 1, name: '站内通知' })).toBeVisible();
  const notice = (day: string) =>
    page.getByRole('listitem').filter({ hasText: formatDay(day, 'zh-CN') });
  await expect(notice(tuesday).getByText('预约已批准')).toBeVisible();
  await expect(notice(wednesday).getByText('预约未通过')).toBeVisible();
  await expect(notice(wednesday).getByText('当天有学院活动')).toBeVisible();
  await expectNoOverflow(page);
  await snap(page, 'notifications');

  await page.goto('me/bookings?when=all');
  await expect(row(tuesday)).toContainText('已批准');
  await expect(row(wednesday)).toContainText('未通过');
  await expect(row(wednesday)).toContainText('当天有学院活动');
  await snap(page, 'my-bookings');

  // The applicant can have the calendar spell out their own bookings, and nobody else's;
  // the choice stays with the tab.
  await page.goto(`room/${room.id}?week=${monday}`);
  await expect(slot(wednesday)).toBeVisible();
  await expect(page.getByText('课题组周会')).toHaveCount(0);
  await page.getByRole('switch', { name: '显示预约详情' }).click();
  await expect(page.getByText('课题组周会')).toBeVisible();
  await expect(page.getByText('他人预约的申请人和用途不公开')).toBeVisible();
  await expect(page.getByText('demo.student2')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('switch', { name: '显示预约详情' })).toBeChecked();
  await expect(page.getByText('课题组周会')).toBeVisible();
  await expectNoOverflow(page);

  await page.goto('me/bookings?when=all');
  const file = row(tuesday).getByRole('link', { name: attachment });
  await expect(file).toBeVisible();
  await page.context().clearCookies();
  await file.click();
  await expect(page).toHaveURL(/\/rooms\/login/);
  await expectToast(page, '请先登录');
});

test('adds sessions by teaching week and from CSV, then submits them as one batch', async ({
  page,
  signIn,
  db,
  today,
}) => {
  // Two weekdays this fortnight when library room A1 is free 10:00–11:00.
  const free = await db.rows<{ day: string }>(
    `select d::date::text as day
     from generate_series($1::date + 2, $1::date + 13, interval '1 day') d
     where extract(isodow from d) <= 5 and not exists (
       select 1 from bookings b join rooms r on r.id = b.room_id
       where r.code = 'LIB-A1' and b.day = d::date and b.status in ('pending', 'approved')
         and b.start_min < 660 and b.end_min > 600)
     order by d limit 2`,
    [today],
  );
  const [first, second] = free.map((r) => r.day);
  if (!first || !second) throw new Error('no free library mornings in the demo data');

  await signIn('demo.student1');
  await page
    .getByRole('navigation', { name: '菜单' })
    .first()
    .getByRole('link', { name: '批量预约' })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: '批量预约' })).toBeVisible();

  // Thursdays of teaching weeks 13 and 14 (today is in week 10), after the demo bookings.
  await page.getByRole('tab', { name: '按教学周重复' }).click();
  await page.getByRole('combobox', { name: '资源' }).fill('KJ-410');
  await page.getByRole('option', { name: /^KJ-410 / }).click();
  await expect(page.getByLabel('学期')).not.toHaveValue('');
  await page.getByRole('button', { name: '周四', exact: true }).click();
  await page.getByLabel('指定教学周').fill('13-14');
  await page.getByLabel('时段').fill('13:30-15:10');
  await expect(page.getByText('将生成 2 个场次')).toBeVisible();
  await expectNoOverflow(page);
  await page.getByRole('button', { name: '加入清单' }).click();
  await expectToast(page, '已加入清单，现有 2 个场次');

  // The CSV must still select LIB-A1 exactly when another enabled room differs only by case.
  await page.getByRole('tab', { name: '导入 CSV' }).click();
  const csv = page.getByLabel('CSV 内容');
  const variants = await db.rows<{ id: string }>(
    `insert into rooms (id, code, name, campus_id, building_id, department_id, capacity, qr_token)
     select uuidv7(), v.code, '另一间自习室', campus_id, building_id, department_id, 10, uuidv7()::text
     from rooms r cross join (values ('lib-a1'), ('İ-101')) v(code)
     where r.code = 'LIB-A1' returning id`,
  );
  try {
    await csv.fill(`房间编号,日期,开始,结束\ni\u0307-101,${first},10:00,11:00`);
    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expect(page.getByText('1 个场次可以加入清单')).toBeVisible();

    await csv.fill(
      [
        '资源编号,日期,开始,结束',
        `LIB-A1,${first},10:00,11:00`,
        `NOPE-1,${second},10:00,11:00`,
        `LiB-A1,${second},10:00,11:00`,
      ].join('\n'),
    );
    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expect(page.getByText('第 3 行：找不到可预约的资源“NOPE-1”')).toBeVisible();
    await expect(
      page.getByText('第 4 行：“LiB-A1”匹配多项资源，请按资源编号的原始大小写填写'),
    ).toBeVisible();
    await csv.fill(
      `资源编号,日期,开始,结束\nLIB-A1,${first},10:00,11:00\nLIB-A1,${second},10:00,11:00`,
    );
    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expect(page.getByText('2 个场次可以加入清单')).toBeVisible();
    await page.getByRole('button', { name: '加入清单' }).click();
    await expectToast(page, '已加入清单，现有 4 个场次');
  } finally {
    await db.rows('delete from rooms where id = any($1::uuid[])', [variants.map((r) => r.id)]);
  }

  await page.getByLabel('参加人数').fill('4');
  await page.getByRole('button', { name: '逐场预览' }).click();
  await expect(page.getByText('共 4 场：4 场立即生效，0 场需审批，0 场不可预约')).toBeVisible();
  await page.getByLabel('预约用途').fill('课程小组讨论');
  await expectNoOverflow(page);
  await snap(page, 'batch-preview');
  await page.getByRole('button', { name: '确认提交' }).click();

  await expect(page).toHaveURL(/\/me\/bookings/);
  const fresh = page.getByRole('listitem').filter({ hasText: '课程小组讨论' });
  await expect(fresh).toHaveCount(4);
  for (const item of await fresh.all()) await expect(item).toContainText('已批准');
  await expectNoOverflow(page);
});
