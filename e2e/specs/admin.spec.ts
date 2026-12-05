import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

const SCHOOL = [
  '待审批',
  '预约记录',
  '房间',
  '开放时段模板',
  '排期调整',
  '房间管理员',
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
const MANAGER = ['待审批', '预约记录', '房间', '评价管理', '使用统计', '操作日志'];

/** The three kinds of administrator, the menu each one gets and the rooms in their care. */
const ROLES = [
  { username: 'demo.admin', role: '校级管理员', pages: SCHOOL, rooms: 14 },
  {
    username: 'demo.cs',
    role: '院系管理员',
    pages: SCHOOL.filter((p) => !SCHOOL_ONLY.includes(p)),
    rooms: 4,
  },
  { username: 'demo.teacher', role: '房间管理员', pages: MANAGER, rooms: 2 },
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
    await menu.getByRole('link', { name: '房间', exact: true }).click();
    await expect(page.getByRole('list', { name: '房间' }).getByRole('listitem')).toHaveCount(rooms);
  });
}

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
