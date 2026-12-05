import { zhShortDay, type StackDb } from '../support/db.ts';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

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
  await row.getByRole('button', { name: '签到' }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '签到成功' })).toBeVisible();
  await expect(row).toContainText('已签到');
  await expect(row).toContainText(/10:5\d 签到/);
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
  await librarian
    .getByRole('checkbox', {
      name: `选择 ${room.code} ${zhShortDay(today)} 15:00–16:00 演示 · 赵同学`,
    })
    .check();
  await librarian.getByRole('button', { name: '批量操作' }).click();
  await librarian.getByRole('menuitem', { name: /^记为爽约/ }).click();
  const dialog = librarian.getByRole('alertdialog');
  await dialog.getByRole('textbox', { name: /理由/ }).fill('开始五分钟仍无人');
  await dialog.getByRole('button', { name: '记为爽约' }).click();
  await expect(
    librarian.locator('[data-sonner-toast]').filter({ hasText: '记为爽约：已处理 1 个场次' }),
  ).toBeVisible();

  // Checking in within the window overturns it.
  await page.reload();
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
});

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
  await expectNoOverflow(page);
  await snap(page, 'qr-checkin');
  await page.getByRole('link', { name: '查看我的预约' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: room.code })).toContainText('已签到');

  // A wrong code is refused.
  await page.goto(`checkin/${room.id}?t=not-the-code`);
  await expect(page.getByRole('heading', { name: '未能签到' })).toBeVisible();
});
