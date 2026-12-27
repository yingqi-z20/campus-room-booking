import type { Page } from '@playwright/test';
import { formatDay } from '../../packages/shared/src/i18n/index.ts';
import { addDays, type StackDb } from '../support/db.ts';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

function requestsFor(db: StackDb, roomId: string, day: string) {
  return (student: number, start: number) =>
    db.one<{ id: string }>(
      `with batch as (
        insert into booking_batches (id,user_id,idempotency_key,request_hash,purpose,attendees,result)
        select uuidv7(),id,uuidv7()::text,'test','抽签测试',4,'{}'::jsonb from users where username=$1
        returning id,user_id
      )
      insert into bookings (id,batch_id,user_id,room_id,day,start_min,end_min,status,attendees)
      select uuidv7(),id,user_id,$2,$3,$4::int,$4::int+100,'pending',4 from batch returning id`,
      [`demo.student${student}`, roomId, day, start],
    );
}

async function openSingleGroup(page: Page, db: StackDb, day: string) {
  const room = await db.room('KJ-402');
  const add = requestsFor(db, room.id, day);
  await add(1, 480);
  await add(2, 480);
  await page.goto(`admin/approvals?roomId=${room.id}&from=${day}&to=${day}`);
  await page.getByRole('checkbox', { name: /选择 KJ-402 .*王同学/ }).click();
  await page.getByRole('button', { name: '随机抽签' }).click();
  const dialog = page.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: '确认抽签' });
  await expect(confirm).toBeEnabled();
  return { dialog, confirm };
}

test('does not queue an offline draw for automatic submission on reconnect', async ({
  page,
  context,
  signIn,
  db,
  today,
}) => {
  await signIn('demo.teacher');
  const { dialog, confirm } = await openSingleGroup(
    page,
    db,
    addDays(today, 45 + test.info().retry * 7),
  );
  let submissions = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/admin/bookings/lottery/apply')) submissions++;
  });
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await confirm.click();
  await expect(dialog.getByText(/抽签未提交/)).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);

  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  await page.getByRole('button', { name: '随机抽签' }).click();
  await expect(dialog.getByText('共 1 组，2 份申请参与抽签')).toBeVisible();
  expect(submissions).toBe(0);
  await confirm.click();
  await expect(dialog.getByText('已批准 1 份，未中签 1 份')).toBeVisible();
  expect(submissions).toBe(1);
});

test('refreshes a stale session on reconnect without replaying the draw', async ({
  page,
  context,
  signIn,
  db,
  today,
}) => {
  await signIn('demo.teacher');
  const { dialog, confirm } = await openSingleGroup(
    page,
    db,
    addDays(today, 71 + test.info().retry * 7),
  );
  let submissions = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/admin/bookings/lottery/apply')) submissions++;
  });
  await page.route(
    '**/admin/bookings/lottery/apply',
    async (route) => {
      // The click was online, but the session refresh must wait for reconnection.
      await context.setOffline(true);
      await page.waitForFunction(() => !navigator.onLine);
      await route.fulfill({ status: 403, json: { error: { code: 'CSRF_FAILED' } } });
    },
    { times: 1 },
  );
  await confirm.click();
  await expect(dialog.getByText(/登录状态已变化，抽签未执行/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeEnabled();

  const refreshed = page.waitForResponse('**/api/v1/auth/session');
  await context.setOffline(false);
  expect((await refreshed).status()).toBe(200);
  await expect(confirm).toBeEnabled();
  expect(submissions).toBe(1);
  await confirm.click();
  await expect(dialog.getByText('已批准 1 份，未中签 1 份')).toBeVisible();
  expect(submissions).toBe(2);
});

test('keeps the preview available for manual retry after a BUSY response', async ({
  page,
  signIn,
  db,
  today,
}) => {
  await signIn('demo.teacher');
  const { dialog, confirm } = await openSingleGroup(
    page,
    db,
    addDays(today, 46 + test.info().retry * 7),
  );
  await page.route(
    '**/admin/bookings/lottery/apply',
    (route) => route.fulfill({ status: 503, json: { error: { code: 'BUSY' } } }),
    { times: 1 },
  );
  await confirm.click();
  await expect(dialog.getByText('系统繁忙，请稍后重试')).toBeVisible();
  await expect(dialog.getByText('共 1 组，2 份申请参与抽签')).toBeVisible();
  await confirm.click();
  await expect(dialog.getByText('已批准 1 份，未中签 1 份')).toBeVisible();
});

test('clears skipped selections only after the draw succeeds', async ({
  page,
  signIn,
  db,
  today,
}) => {
  const room = await db.room('KJ-402');
  const day = addDays(today, 85 + test.info().retry * 7);
  const add = requestsFor(db, room.id, day);
  await add(1, 480);
  await add(2, 480);
  await add(1, 810);
  await signIn('demo.teacher');
  await page.goto(`admin/approvals?roomId=${room.id}&from=${day}&to=${day}`);
  const competing = page.getByRole('checkbox', { name: /选择 KJ-402 .*08:00.*王同学/ });
  const skipped = page.getByRole('checkbox', { name: /选择 KJ-402 .*13:30.*王同学/ });
  await competing.check();
  await skipped.check();
  const draw = page.getByRole('button', { name: '随机抽签' });
  await draw.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/本次跳过/)).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(competing).toBeChecked();
  await expect(skipped).toBeChecked();

  await draw.click();
  await dialog.getByRole('button', { name: '确认抽签' }).click();
  await expect(dialog.getByText('已批准 1 份，未中签 1 份')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(competing).toHaveCount(0);
  await expect(skipped).toBeVisible();
  await expect(skipped).not.toBeChecked();
  await expect(page.getByRole('button', { name: '批准所选' })).toHaveCount(0);
});

test('reviews the whole lottery again when one group changes and submits both together', async ({
  page,
  signIn,
  db,
  today,
}) => {
  const room = await db.room('KJ-402');
  const day = addDays(today, 43 + test.info().retry * 7);
  const add = requestsFor(db, room.id, day);
  for (const start of [480, 810]) {
    await add(1, start);
    await add(2, start);
  }
  await signIn('demo.teacher');
  await page.goto(`admin/approvals?roomId=${room.id}&from=${day}&to=${day}`);
  const selected = page.getByRole('checkbox', { name: /选择 KJ-402 .*王同学/ });
  await expect(selected).toHaveCount(2);
  await selected.nth(0).click();
  await selected.nth(1).click();
  await page.getByRole('button', { name: '随机抽签' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('共 2 组，4 份申请参与抽签')).toBeVisible();
  await expect(dialog.getByText('demo.student2')).toHaveCount(2);
  await expectNoOverflow(page);
  await snap(page, 'lottery-preview', { fullPage: false });

  await add(3, 480);
  const confirm = dialog.getByRole('button', { name: '确认抽签' });
  await confirm.click();
  await expect(dialog.getByText(/抽签名单有变化/)).toBeVisible();
  await expect(dialog.getByText('共 2 组，5 份申请参与抽签')).toBeVisible();
  const statuses = () =>
    db.rows<{ status: string; n: number }>(
      'select status,count(*)::int n from bookings where room_id=$1 and day=$2 group by status order by status',
      [room.id, day],
    );
  expect(await statuses()).toEqual([{ status: 'pending', n: 5 }]);
  await expect(confirm).toBeDisabled();
  await expectNoOverflow(page);
  await snap(page, 'lottery-updated', { fullPage: false });
  await dialog.getByRole('checkbox', { name: '我已核对新名单' }).check();
  await confirm.click();
  await expect(dialog.getByText('已批准 2 份，未中签 3 份', { exact: true })).toBeVisible();
  expect(await statuses()).toEqual([
    { status: 'approved', n: 2 },
    { status: 'rejected', n: 3 },
  ]);
  await expect(dialog.getByText('已批准', { exact: true })).toHaveCount(2);
  await expect(dialog.getByText('未中签', { exact: true })).toHaveCount(3);
  await expectNoOverflow(page);
  await snap(page, 'lottery-result', { fullPage: false });
  await page.keyboard.press('Escape');
  await expect(page.getByText('没有符合条件的申请')).toBeVisible();
  await page.goto(`admin/audit?roomId=${room.id}`);
  // The same room can still have audit entries from previous attempts on other days.
  const ranks = page.getByText(/随机抽签 · 第 [12] 组 · 顺位/);
  await expect(ranks.filter({ hasText: formatDay(day, 'zh-CN') })).toHaveCount(5);
});

test('requires a fresh review after each change, even on double-click', async ({
  page,
  signIn,
  db,
  today,
}) => {
  const room = await db.room('KJ-402');
  const day = addDays(today, 57 + test.info().retry * 7);
  const add = requestsFor(db, room.id, day);
  await signIn('demo.teacher');
  const { dialog, confirm } = await openSingleGroup(page, db, day);
  const review = dialog.getByRole('checkbox', { name: '我已核对新名单' });
  let submissions = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/admin/bookings/lottery/apply')) submissions++;
  });

  for (const student of [3, 4]) {
    await add(student, 480);
    await confirm.dblclick({ delay: 100 });
    await expect(dialog.getByText(`共 1 组，${student} 份申请参与抽签`)).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expect(review).not.toBeChecked();
    expect(submissions).toBe(student - 2);
    await review.check();
    await expect(confirm).toBeEnabled();
  }
  await confirm.click();
  await expect(dialog.getByText('已批准 1 份，未中签 3 份')).toBeVisible();
  expect(submissions).toBe(3);
});

test('shows feedback at the end of a long roster and returns to the remaining requests', async ({
  page,
  context,
  signIn,
  db,
  today,
}) => {
  const room = await db.room('KJ-402');
  const day = addDays(today, 58 + test.info().retry * 7);
  // The last competitor and an unrelated afternoon request both start on page two.
  await db.rows(
    `with applicants as (
       insert into users (id,username,name,source)
       select uuidv7(), 'draw-' || uuidv7()::text, '抽签同学' || n, 'admin'
       from generate_series(1,51) n returning id
     ), batches as (
       insert into booking_batches (id,user_id,idempotency_key,request_hash,purpose,attendees,result)
       select uuidv7(),id,uuidv7()::text,'test','抽签测试',4,'{}'::jsonb from applicants
       returning id,user_id
     )
     insert into bookings (id,batch_id,user_id,room_id,day,start_min,end_min,status,attendees)
     select uuidv7(),id,user_id,$1,$2,480,580,'pending',4 from batches`,
    [room.id, day],
  );
  const add = requestsFor(db, room.id, day);
  await add(1, 810);
  await signIn('demo.teacher');
  await page.goto(`admin/approvals?roomId=${room.id}&from=${day}&to=${day}&page=2`);
  await page.getByRole('checkbox', { name: /选择 KJ-402 .*抽签同学/ }).check();
  await page.getByRole('button', { name: '随机抽签' }).click();
  const dialog = page.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: '确认抽签' });
  const last = dialog.getByRole('listitem').last();
  await expect(dialog.getByText('共 1 组，51 份申请参与抽签')).toBeVisible();
  await last.scrollIntoViewIfNeeded();
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await confirm.click();
  await expect(dialog.getByText(/抽签未提交/)).toBeInViewport();
  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);

  await page.route(
    '**/admin/bookings/lottery/apply',
    (route) => route.fulfill({ status: 503, json: { error: { code: 'BUSY' } } }),
    { times: 1 },
  );
  await last.scrollIntoViewIfNeeded();
  await confirm.click();
  await expect(dialog.getByText('系统繁忙，请稍后重试')).toBeInViewport();

  // With a full-height dialog both clicks land at the same point, even after a refresh.
  await add(2, 480);
  await last.scrollIntoViewIfNeeded();
  await confirm.dblclick({ delay: 100 });
  await expect(dialog.getByText(/抽签名单有变化/)).toBeInViewport();
  await expect(dialog.getByText('共 1 组，52 份申请参与抽签')).toBeInViewport();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '我已核对新名单' }).check();
  await last.scrollIntoViewIfNeeded();
  await confirm.click();
  await expect(dialog.getByText('已批准 1 份，未中签 51 份')).toBeInViewport();
  await expect(dialog.getByText(/抽签批次/)).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(`admin/approvals?roomId=${room.id}&from=${day}&to=${day}`);
  await expect(page.getByRole('checkbox', { name: /选择 KJ-402 .*13:30.*王同学/ })).toBeVisible();
});

test('does not offer another draw after a gateway loses the committed result', async ({
  page,
  signIn,
  db,
  today,
}) => {
  await signIn('demo.teacher');
  const { dialog, confirm } = await openSingleGroup(
    page,
    db,
    addDays(today, 44 + test.info().retry * 7),
  );
  await page.route('**/admin/bookings/lottery/apply', async (route) => {
    expect((await route.fetch()).status()).toBe(200);
    await route.fulfill({ status: 504, body: 'Gateway timeout' });
  });
  await confirm.click();
  await expect(dialog.getByText(/未收到抽签结果/)).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByText('没有符合条件的申请')).toBeVisible();
});
