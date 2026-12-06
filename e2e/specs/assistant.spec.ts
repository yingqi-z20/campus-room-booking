import { expect, expectNoOverflow, snap, test } from '../support/test.ts';
import { addDays } from '../support/db.ts';
import type { RoomDetail } from '../../packages/shared/src/contracts/rooms.ts';

// The model is a stand-in. Resource facts, personal records and available times come from the API.
test('the assistant finds bookable times, looks up resource facts and reads my bookings', async ({
  page,
  signIn,
  db,
}) => {
  await signIn('demo.student3');
  await page
    .getByRole('navigation', { name: '菜单' })
    .getByRole('link', { name: '预约助手' })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: '预约助手' })).toBeVisible();
  const box = page.getByRole('textbox', { name: '描述你的需求' });
  await expect(page.getByRole('button', { name: '明天下午用两小时显微镜' })).toBeVisible();
  await expect(page.getByRole('button', { name: '周五晚上预约羽毛球场' })).toBeVisible();
  await box.fill('明天下午找一间能坐 30 人、带投影的房间');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  await expect(
    page.getByRole('heading', { level: 2, name: /^找到 \d+ 个可以申请的时段$/ }),
  ).toBeVisible();
  // The model read the rooms' descriptions and says why its picks fit.
  await expect(
    page.getByRole('list', { name: '对话' }).getByText('这些资源的简介都符合你的要求。'),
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

  await test.step('look up a rating, follow the room into rules and booking, then check my attendance times', async () => {
    await page.goto('assistant');
    await page.getByRole('button', { name: '新对话' }).click();
    const send = async (message: string) => {
      await page.getByRole('textbox', { name: '描述你的需求' }).fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    };
    const room = await db.room('LIB-A2');
    const detail = (await (await page.request.get(`api/v1/rooms/${room.id}`)).json()) as RoomDetail;
    await send('LIB-A2 评分多少？');
    const data = page.getByRole('article').filter({ hasText: 'LIB-A2' }).first();
    const { average, count } = detail.rating;
    const rating =
      average === null ? '暂无评价' : `评分 ${Math.round(average * 10) / 10}（${count} 条评价）`;
    await expect(data).toContainText(rating);
    await page.reload();
    await expect(data).toContainText(rating);
    await send('第一间的预约规则呢？');
    await expect(page.getByText('提交后自动批准', { exact: true })).toBeVisible();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await snap(page, 'assistant-info', { fullPage: false });
    await send('这间明天可以预约哪些时段？');
    const slot = page.getByRole('button', { name: /^加入预约清单：/ }).first();
    await slot.click();
    await expect(slot).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('link', { name: '填写预约信息' })).toBeVisible();
    const own = await db.one<{ day: string; code: string; opens: string }>(
      `select b.day, r.code, to_char(b.checkin_opens_at at time zone 'Asia/Shanghai', 'HH24:MI') as opens
         from bookings b join users u on u.id = b.user_id join rooms r on r.id = b.room_id
        where u.username = 'demo.student3' and b.status = 'approved' and b.checkin_opens_at is not null
        order by b.day desc, b.start_min limit 1`,
    );
    await send(`我在 ${own.day} 的 ${own.code} 预约几点签到？`);
    await expect(page.getByRole('heading', { name: '本人预约' })).toBeVisible();
    await expect(
      page.getByRole('article').filter({ hasText: '已批准' }).filter({ hasText: own.code }).first(),
    ).toContainText(own.opens);
    await expectNoOverflow(page);
  });
});

test('resolves an older room choice with its original comparison, dates and sections', async ({
  page,
  db,
  signIn,
  today,
}) => {
  const from = addDays(today, 2);
  const created = await db.rows<{ id: string }>(`
    insert into rooms (id, code, name, capacity, campus_id, building_id, department_id, qr_token)
    select uuidv7(), 'CHOICE-' || n, '同名研讨间', 8, campus_id, building_id, department_id,
           uuidv7()::text
    from rooms cross join generate_series(1, 7) as n where code = 'JX-101' returning id`);
  try {
    await signIn('demo.student2');
    await page.goto('assistant');
    const chat = page.getByRole('list', { name: '对话' });
    const send = async (message: string) => {
      await page.getByRole('textbox', { name: '描述你的需求' }).fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    };
    await send(`查看同名研讨间和 JX-101 从 ${from} 起两天的排期和规则`);
    const choices = chat.getByRole('button', { name: /^CHOICE-\d+ · 同名研讨间$/ });
    await expect(choices).toHaveCount(6);
    await chat.getByRole('link', { name: /目录/ }).click();
    await expect(page.getByLabel('搜索资源')).toHaveValue('同名研讨间');
    await expect(page.locator('main article').filter({ hasText: 'CHOICE-7' })).toBeVisible();
    await page.goBack();

    // Push the ambiguous comparison out of the short history sent to the provider.
    for (const code of ['LIB-A1', 'LIB-A2', 'LIB-A3']) {
      await send(`${code} 评分多少？`);
      await expect(chat.getByRole('article').filter({ hasText: code })).toBeVisible();
    }
    const [reply] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/api/v1/assistant')),
      choices.filter({ hasText: 'CHOICE-2' }).click(),
    ]);
    expect(reply.status()).toBe(200);
    expect(await reply.json()).toMatchObject({
      kind: 'info',
      query: { resources: ['CHOICE-2', 'JX-101'], from, days: 2, sections: ['calendar', 'rules'] },
      facts: {
        choices: [],
        items: [
          { code: 'CHOICE-2', calendar: [{ day: from }, { day: addDays(from, 1) }] },
          { code: 'JX-101' },
        ],
      },
    });
    await expect(chat.getByRole('article').filter({ hasText: 'CHOICE-2' })).toBeVisible();
    await expect(chat.getByRole('article').filter({ hasText: 'JX-101' })).toHaveCount(2);
  } finally {
    await db.rows('delete from rooms where id = any($1::uuid[])', [created.map((r) => r.id)]);
  }
});

test('a failed model pick keeps unrelated resources out of a microscope search', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student3');
  await page
    .getByRole('navigation', { name: '菜单' })
    .getByRole('link', { name: '预约助手' })
    .click();
  await page.getByRole('button', { name: '明天下午用两小时显微镜' }).click();
  const heading = page.getByRole('heading', { name: '暂时无法确认哪些资源符合你的需求' });
  await expect(heading).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '暂时无法确认' })).toHaveCount(1);
  await page.reload();
  await expect(heading).toBeVisible();
  await expect(page.getByText('“显微镜”', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^加入预约清单：/ })).toHaveCount(0);
  await expectNoOverflow(page);
  await snap(page, 'assistant-unconfirmed');
  await page.getByRole('link', { name: '去资源目录' }).click();
  await expect(page.getByLabel('搜索资源')).toHaveValue('显微镜');
});
