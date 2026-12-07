import { addDays, zhShortDay } from '../support/db.ts';
import { expect, expectNoOverflow, expectToast, snap, test } from '../support/test.ts';

test('books from the week calendar; the manager approves one and rejects the other', async ({
  page,
  signIn,
  person,
  db,
  today,
  phone,
}) => {
  const room = await db.room('KJ-402');
  // Two weeks ahead, past the demo bookings: Tuesday and Wednesday afternoon.
  const monday = addDays(today, 14);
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
  await expectNoOverflow(page);
  await page.getByRole('button', { name: '确认提交' }).click();

  await expect(page).toHaveURL(/\/me\/bookings/);
  await expect(page.getByText('预约已提交，请在这里跟踪各场次的审批进度。')).toBeVisible();
  const row = (day: string) =>
    page
      .getByRole('listitem')
      .filter({ hasText: zhShortDay(day) })
      .filter({ hasText: room.code });
  await expect(row(tuesday)).toContainText('待审批');
  await expect(row(wednesday)).toContainText('待审批');
  await expect(row(tuesday)).toContainText('课题组周会 · 8 人');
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
  // Approving one request needs no confirmation; rejecting asks for an optional reason.
  await manager.getByRole('button', { name: `批准 ${label(tuesday)}` }).click();
  await expectToast(manager, '已批准 1 个申请');
  await manager.getByRole('button', { name: `驳回 ${label(wednesday)}` }).click();
  const dialog = manager.getByRole('alertdialog');
  await dialog.getByLabel('驳回理由（选填）').fill('当天有学院活动');
  await dialog.getByRole('button', { name: '驳回' }).click();
  await expectToast(manager, '已驳回 1 个申请');
  await expect(manager.getByRole('button', { name: `批准 ${label(tuesday)}` })).toHaveCount(0);
  await expectNoOverflow(manager);
  await snap(manager, 'approvals');

  // The student is told about both decisions.
  await page.reload();
  expect(await unread()).toBe(before + 2);
  const bell = page.getByRole('link', { name: `通知 · ${before + 2} 条未读` });
  await expect(bell).toBeVisible();
  await bell.click();
  await expect(page.getByRole('heading', { level: 1, name: '站内通知' })).toBeVisible();
  await expect(page.getByText('预约已批准').first()).toBeVisible();
  await expect(page.getByText('预约未通过')).toBeVisible();
  await expect(page.getByText('当天有学院活动')).toBeVisible();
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
