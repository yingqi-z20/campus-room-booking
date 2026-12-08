import { randomUUID } from 'node:crypto';
import { SessionResponse } from '../../packages/shared/src/contracts/auth.ts';
import { addDays, zhShortDay } from '../support/db.ts';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

const SCHOOL = [
  '待审批',
  '预约记录',
  '资源',
  '开放时段模板',
  '排期调整',
  '资源管理员',
  '用户',
  '预约限制',
  '评价管理',
  '使用统计',
  '操作日志',
  '批量导入',
  '目录与学期',
  '系统设置',
  '运行状态',
];
const SCHOOL_ONLY = ['预约限制', '目录与学期', '运行状态'];
const MANAGER = ['待审批', '预约记录', '资源', '评价管理', '使用统计', '操作日志'];

/** The three kinds of administrator, the menu each one gets and the rooms in their care. */
const ROLES = [
  { username: 'demo.admin', role: '校级管理员', pages: SCHOOL, rooms: 14 },
  {
    username: 'demo.cs',
    role: '院系管理员',
    pages: SCHOOL.filter((p) => !SCHOOL_ONLY.includes(p)),
    rooms: 4,
  },
  { username: 'demo.teacher', role: '资源管理员', pages: MANAGER, rooms: 2 },
];

for (const { username, role, pages, rooms } of ROLES) {
  test(`${role} sees and opens exactly their part of the admin area`, async ({ page, signIn }) => {
    await signIn(username);
    await page
      .getByRole('navigation', { name: '菜单' })
      .getByRole('link', { name: '管理' })
      .click();
    await expect(page).toHaveURL(/\/admin\/approvals$/);
    const menu = page.getByRole('navigation', { name: '管理菜单' });
    await expect(menu.getByRole('link')).toHaveText(pages);

    for (const name of pages) {
      await menu.getByRole('link', { name, exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expectNoOverflow(page);
      if (username === 'demo.admin') await snap(page, `admin-${pages.indexOf(name) + 1}`);
    }

    // Only the rooms they look after.
    await menu.getByRole('link', { name: '资源', exact: true }).click();
    await expect(page.getByRole('list', { name: '资源' }).getByRole('listitem')).toHaveCount(rooms);
  });
}

test('shows a renamed department in the administrator’s profile without reloading', async ({
  page,
  signIn,
  db,
}) => {
  await signIn('demo.admin');
  const department = await db.one<{ id: string }>(
    `insert into departments (id, code, name) values (uuidv7(), $1, '测试院系') returning id`,
    [randomUUID()],
  );
  try {
    await db.rows(`update users set department_id = $1 where username = 'demo.admin'`, [
      department.id,
    ]);
    await page.goto('admin/catalog');
    await page.getByRole('tab', { name: '院系' }).click();
    await page.getByRole('button', { name: '编辑「测试院系」' }).click();
    const dialog = page.getByRole('dialog', { name: '编辑院系' });
    await dialog.getByRole('textbox', { name: /^名称/ }).fill('更名后的院系');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: /^当前账号/ }).click();
    await page.getByRole('menuitem', { name: '个人设置' }).click();
    await expect(page.getByText('更名后的院系', { exact: true })).toBeVisible();
  } finally {
    await db.rows('delete from departments where id = $1', [department.id]);
  }
});

test('keeps two filters changed in quick succession', async ({ page, signIn }) => {
  await signIn('demo.admin');
  await page.goto('admin/bookings');
  // Dates reach the address after a typing pause. The one committing last used to start from
  // the address as it was when it was typed, and so dropped the other.
  await page.getByLabel(/^起始日期/).fill('2026-12-01');
  await page.getByLabel(/^结束日期/).fill('2026-12-31');
  await expect(page).toHaveURL(/\?from=2026-12-01&to=2026-12-31$/);
  await expect(page.getByLabel(/^起始日期/)).toHaveValue('2026-12-01');
});

test('a student has no admin area', async ({ page, signIn }) => {
  await signIn('demo.student1');
  await expect(
    page.getByRole('navigation', { name: '菜单' }).getByRole('link', { name: '管理' }),
  ).toHaveCount(0);
  await page.goto('admin/approvals');
  await expect(page.getByRole('heading', { name: '找不到页面' })).toBeVisible();
});

test('keeps a booking approved after the disable dialog opened with zero bookings', async ({
  page,
  signIn,
  person,
  db,
  today,
}) => {
  const room = await db.room('JX-206');
  // Move the test clock past all seeded upcoming bookings before either user signs in.
  const monday = addDays(today, 21);
  await db.setNow(monday, '09:30');
  await signIn('demo.admin');
  await page.goto(`admin/rooms/${room.id}`);
  await page.getByRole('button', { name: '停用资源' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('group', { name: '已批准且尚未开始的预约（0 场）' })).toBeVisible();
  await dialog.getByRole('radio', { name: '保留' }).check();
  await expectNoOverflow(page);
  await snap(page, 'disable-room-keep', { fullPage: false });

  const student = await person('demo.student2');
  const session = await student.request.get('api/v1/auth/session');
  const { csrfToken } = SessionResponse.parse(await session.json());
  if (!csrfToken) throw new Error('Expected a signed-in student to cancel the test booking');
  await student.goto(`room/${room.id}?week=${monday}`);
  const tuesday = zhShortDay(addDays(monday, 1));
  await student.getByRole('button', { name: new RegExp(`^${tuesday} 13:30–15:10`) }).click();
  await student.getByRole('link', { name: '填写预约信息' }).click();
  await student.getByLabel('参加人数').fill('2');
  await student.getByRole('button', { name: '逐场预览' }).click();
  const purpose = `停用前获批的预约 ${randomUUID()}`;
  await student.getByLabel('预约用途').fill(purpose);
  try {
    await student.getByRole('button', { name: '确认提交' }).click();
    await expect(student).toHaveURL(/\/me\/bookings/);
    const booking = student.getByRole('listitem').filter({ hasText: purpose });
    await expect(booking).toContainText('已批准');

    await dialog.getByRole('button', { name: '停用资源' }).click();
    await expect(page.getByRole('button', { name: '启用资源' })).toBeVisible();
    await student.reload();
    await expect(booking).toContainText('已批准');
    await page.getByRole('button', { name: '启用资源' }).click();
    await dialog.getByRole('button', { name: '启用资源' }).click();
    await expect(page.getByRole('button', { name: '停用资源' })).toBeVisible();
  } finally {
    await db.rows(
      'update rooms set enabled = true, revision = revision + 1 where id = $1 and not enabled',
      [room.id],
    );
    const active = await db.rows<{ id: string }>(
      `select b.id from bookings b join booking_batches bb on bb.id = b.batch_id
       where b.room_id = $1 and bb.purpose = $2 and b.status in ('pending', 'approved')`,
      [room.id, purpose],
    );
    if (active.length) {
      const cancel = await student.request.post('api/v1/bookings/cancel', {
        headers: { 'X-CSRF-Token': csrfToken },
        data: { ids: active.map((booking) => booking.id) },
      });
      await expect(cancel).toBeOK();
      expect(await cancel.json()).toMatchObject({ succeeded: active.length, failed: 0 });
    }
  }
});
