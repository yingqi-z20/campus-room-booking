import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

// The language model is a stand-in (see stack.ts): it searches "tomorrow" when asked about
// it and asks back otherwise. The rooms and times always come from the real booking rules.
test('the assistant turns a request into times to pick', async ({ page, signIn }) => {
  await signIn('demo.student3');
  await page
    .getByRole('navigation', { name: '菜单' })
    .getByRole('link', { name: '预约助手' })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: '预约助手' })).toBeVisible();
  const box = page.getByRole('textbox', { name: '描述你的需求' });
  await box.fill('明天下午找一间能坐 30 人、带投影的房间');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  await expect(
    page.getByRole('heading', { level: 2, name: /^找到 \d+ 个可以申请的时段$/ }),
  ).toBeVisible();
  // The model read the rooms' descriptions and says why its picks fit.
  await expect(
    page.getByRole('list', { name: '对话' }).getByText('这几间房的简介都符合你的要求。'),
  ).toBeVisible();
  const pick = page.getByRole('button', { name: /^加入预约清单：/ }).first();
  await pick.click();
  await expect(pick).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('link', { name: /填写预约信息/ })).toBeVisible();
  await expectNoOverflow(page);
  await snap(page, 'assistant');

  await box.fill('随便找个房间');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByRole('list', { name: '对话' }).getByText('请问是哪一天？')).toBeVisible();

  // The chosen time is in the booking list.
  await page.getByRole('link', { name: /填写预约信息/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: '批量预约' })).toBeVisible();
  await expect(page.getByLabel('参加人数')).toHaveValue('30');
});
