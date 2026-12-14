import type { Page } from '@playwright/test';
import type { BookingPage } from '../../packages/shared/src/contracts/bookings.ts';
import { addDays, zhShortDay, type StackDb } from '../support/db.ts';
import { expect, expectNoOverflow, expectToast, snap, test } from '../support/test.ts';

/** Today's free one-hour period at `start` in a library room, or a test-data error. */
async function freeToday(db: StackDb, code: string, today: string, start: number) {
  const taken = await db.one<{ n: number }>(
    `select count(*)::int as n from bookings b join rooms r on r.id = b.room_id
     where r.code = $1 and b.day = $2 and b.status in ('pending', 'approved')
       and b.start_min < $3 and b.end_min > $4`,
    [code, today, start + 60, start],
  );
  if (taken.n > 0) throw new Error(`${code} is not free today at ${start / 60}:00`);
  return db.room(code);
}

/** Make a single attendance correction trigger an automatic restriction. */
async function restrictForNoShow(page: Page, db: StackDb, booking: string) {
  await page.getByRole('checkbox', { name: booking }).check();
  await page.getByRole('button', { name: '批量操作' }).click();
  await page.getByRole('menuitem', { name: /^记为爽约/ }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('textbox', { name: /理由/ }).fill('现场点名未到');
  await db.rows(
    `insert into settings (key, value)
     values ('noShow', '{"threshold":1,"windowDays":30,"restrictDays":7}')`,
  );
  try {
    await dialog.getByRole('button', { name: '记为爽约' }).click();
    await expectToast(page, '记为爽约：已处理 1 个场次');
  } finally {
    await db.rows("delete from settings where key = 'noShow'");
  }
}

test('checks in from My bookings once the window opens', async ({ page, signIn, db, today }) => {
  // Library room A2: approved at once, check-in in the app from 15 minutes before the start.
  const room = await freeToday(db, 'LIB-A2', today, 11 * 60);
  await signIn('demo.student3');
  await page.goto(`room/${room.id}`);
  await page.getByRole('button', { name: new RegExp(`^${zhShortDay(today)} 11:00–12:00`) }).click();
  await page.getByRole('link', { name: '填写预约信息' }).click();
  await page.getByLabel('参加人数').fill('3');
  await page.getByRole('button', { name: '逐场预览' }).click();
  await expect(page.getByText('共 1 场：1 场立即生效，0 场需审批，0 场不可预约')).toBeVisible();
  await page.getByLabel('预约用途').fill('小组讨论');
  await page.getByRole('button', { name: '确认提交' }).click();
  await expect(page).toHaveURL(/\/me\/bookings/);

  const row = page.getByRole('listitem').filter({ hasText: room.code });
  await expect(row).toContainText('已批准');
  await expect(row).toContainText('10:45 起可签到');
  await expect(row.getByRole('button', { name: '签到' })).toHaveCount(0);

  // At 10:50 the window is open.
  await db.setNow(today, '10:50');
  await page.reload();
  await expect(row.getByRole('button', { name: /^撤销 / })).toBeVisible();
  await expect(row).toContainText('签到后不能自行撤销预约');
  await row.getByRole('button', { name: '签到' }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '签到成功' })).toBeVisible();
  await expect(row).toContainText('已签到');
  await expect(row).toContainText(/10:5\d 签到/);
  await expect(row.getByRole('button', { name: /^撤销 / })).toHaveCount(0);
  await expect(row.getByRole('checkbox')).toHaveCount(0);
  await expectNoOverflow(page);
});

test('checks in after a manager marked a no-show before the window closed', async ({
  page,
  signIn,
  person,
  db,
  today,
}) => {
  // Library room A3: approved at once, check-in in the app from 14:45 to 15:15.
  const room = await freeToday(db, 'LIB-A3', today, 15 * 60);
  await signIn('demo.student3');
  await page.goto(`room/${room.id}`);
  await page.getByRole('button', { name: new RegExp(`^${zhShortDay(today)} 15:00–16:00`) }).click();
  await page.getByRole('link', { name: '填写预约信息' }).click();
  await page.getByLabel('参加人数').fill('2');
  await page.getByRole('button', { name: '逐场预览' }).click();
  await expect(page.getByText('共 1 场：1 场立即生效，0 场需审批，0 场不可预约')).toBeVisible();
  await page.getByLabel('预约用途').fill('小组讨论');
  await page.getByRole('button', { name: '确认提交' }).click();
  await expect(page).toHaveURL(/\/me\/bookings/);

  // At 15:05 the librarian records a no-show although the window is still open.
  await db.setNow(today, '15:05');
  const librarian = await person('demo.library');
  await librarian.goto(`admin/bookings?roomId=${room.id}&from=${today}&to=${today}`);
  await restrictForNoShow(
    librarian,
    db,
    `选择 ${room.code} ${zhShortDay(today)} 15:00–16:00 演示 · 赵同学`,
  );

  // Checking in within the window also removes the restriction banner without a reload.
  await page.reload();
  const banner = page.getByRole('status').filter({ hasText: '你的预约权限受限' });
  await expect(banner).toBeVisible();
  const row = page
    .getByRole('listitem')
    .filter({ hasText: room.code })
    .filter({ hasText: zhShortDay(today) })
    .filter({ hasText: '15:00–16:00' });
  await expect(row).toContainText('爽约');
  await row.getByRole('button', { name: '签到' }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '签到成功' })).toBeVisible();
  await expect(row).toContainText('已签到');
  await expect(row).not.toContainText('爽约');
  await expect(banner).toHaveCount(0);
});

for (const action of ['disable', 'reschedule'] as const) {
  test(`clears the manager's restriction after a bulk revocation (${action})`, async ({
    page,
    signIn,
    db,
    today,
  }) => {
    // Leave seeded bookings and the calendar used by other tests untouched.
    const day = addDays(today, action === 'disable' ? 28 : 35);
    await db.setNow(day, '09:30');
    const room = await freeToday(db, 'LIB-A2', day, 11 * 60);
    await signIn('demo.admin');
    await page.goto(`room/${room.id}`);
    const slot = `${zhShortDay(day)} 11:00–12:00`;
    await page.getByRole('button', { name: new RegExp(`^${slot}`) }).click();
    await page.getByRole('link', { name: '填写预约信息' }).click();
    await page.getByLabel('参加人数').fill('2');
    await page.getByRole('button', { name: '逐场预览' }).click();
    await page.getByLabel('预约用途').fill('工作讨论');
    await page.getByRole('button', { name: '确认提交' }).click();
    await expect(page).toHaveURL(/\/me\/bookings/);

    await db.setNow(day, '10:50');
    await page.goto(`admin/bookings?roomId=${room.id}&from=${day}&to=${day}`);
    await restrictForNoShow(page, db, `选择 ${room.code} ${slot} 演示 · 校级管理员`);
    const banner = page.getByRole('status').filter({ hasText: '你的预约权限受限' });
    await expect(banner).toBeVisible();
    await page.goto(`admin/rooms/${room.id}`);
    await expect(banner).toBeVisible();
    try {
      if (action === 'disable') {
        await page.getByRole('button', { name: '停用资源' }).click();
        await page.getByRole('alertdialog').getByRole('button', { name: '停用资源' }).click();
      } else {
        await page.getByRole('link', { name: '调整排期' }).click();
        await page.getByRole('button', { name: '预览影响' }).click();
        await page.getByRole('radio', { name: '撤销，并通知申请人' }).check();
        await page.getByRole('button', { name: '确认调整' }).click();
      }
      await expectToast(page, '撤销 1 个预约');
      await expect(banner).toHaveCount(0);
    } finally {
      if (action === 'disable') {
        await db.rows(
          'update rooms set enabled = true, revision = revision + 1 where id = $1 and not enabled',
          [room.id],
        );
      } else {
        await db.rows('delete from room_day_exceptions where room_id = $1 and day = $2', [
          room.id,
          day,
        ]);
      }
    }
  });
}

test('checks in by scanning the room QR code after approval', async ({
  page,
  signIn,
  person,
  db,
  today,
}) => {
  // The library lecture hall needs approval and a scan of the code posted in the room.
  const room = await freeToday(db, 'LIB-B1', today, 14 * 60);
  await signIn('demo.student4');
  await page.goto(`room/${room.id}`);
  await page.getByRole('button', { name: new RegExp(`^${zhShortDay(today)} 14:00–15:00`) }).click();
  await page.getByRole('link', { name: '填写预约信息' }).click();
  await page.getByLabel('参加人数').fill('40');
  await page.getByRole('button', { name: '逐场预览' }).click();
  await expect(page.getByText('共 1 场：0 场立即生效，1 场需审批，0 场不可预约')).toBeVisible();
  await page.getByLabel('预约用途').fill('读书会');
  await page.getByRole('button', { name: '确认提交' }).click();
  await expect(page).toHaveURL(/\/me\/bookings/);

  const librarian = await person('demo.library');
  await librarian.goto('admin/approvals');
  await librarian
    .getByRole('button', {
      name: `批准 ${room.code} ${zhShortDay(today)} 14:00–15:00 演示 · 刘同学`,
    })
    .click();
  await expect(
    librarian.locator('[data-sonner-toast]').filter({ hasText: '已批准 1 个申请' }),
  ).toBeVisible();

  // Before the window the scan is refused; at 13:55 it works.
  await page.goto(`checkin/${room.id}?t=${room.qr_token}`);
  await expect(page.getByRole('heading', { name: '未能签到' })).toBeVisible();
  await db.setNow(today, '13:55');
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByRole('heading', { name: '签到成功' })).toBeVisible();
  await expect(page.getByText(`${zhShortDay(today)} 14:00–15:00`, { exact: true })).toBeVisible();
  await expect(page.getByText(/再次扫码可能会为下一场签到/)).toBeVisible();
  await expectNoOverflow(page);
  await snap(page, 'qr-checkin');
  await page.getByRole('link', { name: '查看我的预约' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: room.code })).toContainText('已签到');

  // A wrong code is refused.
  await page.goto(`checkin/${room.id}?t=not-the-code`);
  await expect(page.getByRole('heading', { name: '未能签到' })).toBeVisible();
});

test('offers only an excusal for no-shows on previously withdrawn bookings', async ({
  page,
  signIn,
}) => {
  await signIn('demo.admin');
  // New withdrawals clear attendance. Recreate the two legacy states without changing shared data.
  await page.route('**/api/v1/admin/bookings?*', async (route) => {
    const response = await route.fetch();
    const data = (await response.json()) as BookingPage;
    const items = data.items.slice(0, 2).map((booking, i) => ({
      ...booking,
      status: i === 0 ? 'cancelled' : 'revoked',
      checkin: { ...booking.checkin, attendance: 'no_show' },
    }));
    await route.fulfill({ response, json: { ...data, items, total: items.length } });
  });
  await page.goto('admin/bookings');
  const rows = page.getByRole('list', { name: '预约记录' }).getByRole('listitem');
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) {
    await expect(row.getByText('爽约', { exact: true })).toBeVisible();
    await row.getByRole('checkbox').check();
  }
  await page.getByRole('button', { name: '批量操作' }).click();
  await expect(page.getByRole('menuitem', { name: /^记为已签到/ })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: /^记为爽约/ })).toBeDisabled();
  await page.getByRole('menuitem', { name: /^记为免签/ }).click();
  await expect(page.getByRole('alertdialog')).toContainText('记为免签：2 个场次');
});

test('updates the banner when an administrator restricts and restores their own account', async ({
  page,
  signIn,
  db,
}) => {
  await signIn('demo.admin');
  const admin = await db.one<{ id: string }>("select id from users where username = 'demo.admin'");
  await page.goto(`admin/users/${admin.id}`);
  const banner = page.getByRole('status').filter({ hasText: '你的预约权限受限' });
  await page.getByRole('button', { name: '限制预约', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '限制预约' });
  await dialog.getByRole('textbox', { name: /原因/ }).fill('测试本人预约限制');
  await dialog.getByRole('button', { name: '限制预约' }).click();
  await expect(banner).toBeVisible();

  await page.getByRole('button', { name: '解除', exact: true }).click();
  const lift = page.getByRole('alertdialog');
  await lift.getByRole('textbox', { name: /原因/ }).fill('测试结束');
  await lift.getByRole('button', { name: '解除' }).click();
  await expect(lift).toHaveCount(0);
  await expect(banner).toHaveCount(0);
});
