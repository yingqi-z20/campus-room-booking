import { expect, expectNoOverflow, snap, test } from '../support/test.ts';
import { addDays } from '../support/db.ts';
import type { RoomDetail } from '../../packages/shared/src/contracts/rooms.ts';
import type { AssistantReply } from '../../packages/shared/src/contracts/assistant.ts';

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
  const selectedCode = `CHOICE-1${'W'.repeat(54)}`;
  const created = await db.rows<{ id: string }>(
    `
    insert into rooms (id, code, name, capacity, campus_id, building_id, department_id, qr_token)
    select uuidv7(), case when n = 1 then $1 else 'CHOICE-' || n end,
           '同名研讨间', 8, campus_id, building_id, department_id, uuidv7()::text
    from rooms cross join generate_series(1, 7) as n where code = 'JX-101' returning id`,
    [selectedCode],
  );
  try {
    await signIn('demo.student2');
    await page.goto('assistant');
    const chat = page.getByRole('list', { name: '对话' });
    const box = page.getByRole('textbox', { name: '描述你的需求' });
    const send = async (message: string) => {
      await box.fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    };
    await send(`查看同名研讨间和 JX-101 从 ${from} 起两天的排期和规则`);
    const choices = chat.getByRole('button', { name: /^CHOICE-\d+W* · 同名研讨间$/ });
    await expect(choices).toHaveCount(6);
    await expectNoOverflow(page);
    await chat.getByRole('link', { name: /目录/ }).click();
    await expect(page.getByLabel('搜索资源')).toHaveValue('同名研讨间');
    await expect(page.locator('main article').filter({ hasText: 'CHOICE-7' })).toBeVisible();
    await page.goBack();

    // Push the ambiguous comparison out of the short history sent to the provider.
    for (const code of ['LIB-A1', 'LIB-A2', 'LIB-A3']) {
      await send(`${code} 评分多少？`);
      await expect(chat.getByRole('article').filter({ hasText: code })).toBeVisible();
    }
    const draft = '我还想了解这些资源的配套设施';
    await box.fill(draft);
    const choice = choices.filter({ hasText: selectedCode });
    await page.route(
      '**/api/v1/assistant',
      (route) => route.fulfill({ status: 503, json: { error: { code: 'UPSTREAM_FAILED' } } }),
      { times: 1 },
    );
    await choice.click();
    await expect(page.getByText(/^没有得到回复/)).toBeVisible();
    await expect(box).toHaveValue(draft);
    const [reply] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/api/v1/assistant')),
      choice.click(),
    ]);
    expect(reply.status()).toBe(200);
    expect(await reply.json()).toMatchObject({
      kind: 'info',
      query: {
        resources: [selectedCode, 'JX-101'],
        from,
        days: 2,
        sections: ['calendar', 'rules'],
      },
      facts: {
        choices: [],
        items: [
          { code: selectedCode, calendar: [{ day: from }, { day: addDays(from, 1) }] },
          { code: 'JX-101' },
        ],
      },
    });
    await expect(chat.getByRole('heading', { name: `${selectedCode} · 同名研讨间` })).toBeVisible();
    await expect(chat.getByText(`我指的是 ${selectedCode}`, { exact: false })).toBeInViewport({
      ratio: 1,
    });
    await expectNoOverflow(page);
    await expect(chat.getByRole('article').filter({ hasText: 'JX-101' })).toHaveCount(2);
    await expect(box).toHaveValue(draft);
  } finally {
    await db.rows('delete from rooms where id = any($1::uuid[])', [created.map((r) => r.id)]);
  }
});

test('continues filtered and Unicode room lookups in the directory', async ({
  page,
  signIn,
  db,
}) => {
  // Seven names match Strasse. The other fixtures differ in capacity, campus or name.
  const created = await db.rows<{ id: string }>(`
    insert into rooms (id, code, name, capacity, campus_id, building_id, department_id, qr_token)
    select uuidv7(), 'CONT-' || n, case when n = 10 then '报告厅' else 'Straße ' || n end,
           case when n = 8 then 124 else 125 end, campus_id, building_id, department_id, uuidv7()::text
    from generate_series(1, 10) as n
    join rooms on code = case when n = 9 then 'KJ-101' else 'JX-101' end returning id`);
  try {
    await signIn('demo.student4');
    const chat = page.getByRole('list', { name: '对话' });
    const cards = page.locator('main article');
    for (const term of ['', 'Strasse']) {
      await page.goto('assistant');
      if (term) await page.getByRole('button', { name: '新对话' }).click();
      await page
        .getByRole('textbox', { name: '描述你的需求' })
        .fill(`列出主校区能容纳 125 人的${term}资源`);
      await page.getByRole('button', { name: '发送', exact: true }).click();
      if (term) {
        await expect(chat.getByRole('button', { name: /^CONT-\d+ · Straße \d+$/ })).toHaveCount(6);
        await expect(chat.getByText(/符合“Strasse”的前 6 项/)).toBeVisible();
      } else {
        await expect(chat.getByRole('article')).toHaveCount(6);
        await expect(chat.getByText(/只显示前 6 项/)).toBeVisible();
      }
      await chat.getByRole('link', { name: '在资源目录中继续筛选' }).click();
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get('q') === (term || null) &&
          url.searchParams.get('matchResource') === (term || null),
      );
      await expect(page.getByLabel('搜索资源')).toHaveValue(term);
      await expect(page.getByLabel('校区').locator('option:checked')).toHaveText('主校区');
      await expect(page.getByLabel('所需人数')).toHaveValue('125');
      await expect(cards.filter({ hasText: /^CONT-/ })).toHaveCount(term ? 7 : 8);
      await expect(cards.filter({ hasText: 'CONT-7' })).toBeVisible();
      await expect(cards.filter({ hasText: /CONT-[89]/ })).toHaveCount(0);
      await expect(cards.filter({ hasText: 'CONT-10' })).toHaveCount(term ? 0 : 1);
    }
    await page.goto('assistant');
    await page.getByRole('button', { name: '新对话' }).click();
    await page
      .getByRole('textbox', { name: '描述你的需求' })
      .fill('列出编号含短横线且评分至少为 1 分的资源');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(chat.getByRole('article')).toHaveCount(6);
    await chat.getByRole('link', { name: '在目录中查看符合“-”的资源' }).click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('matchResource') === '-' &&
        url.searchParams.get('minRating') === '1' &&
        url.searchParams.get('sort') === 'ratingDesc',
    );
    await expect(cards.nth(6)).toBeVisible();
  } finally {
    await db.rows('delete from rooms where id = any($1::uuid[])', [created.map((r) => r.id)]);
  }
});

test('chooses a campus for a shared building and explicitly broadens a personal booking search', async ({
  page,
  db,
  signIn,
}) => {
  const booking = await db.one<{ day: string; code: string; term: string }>(
    `select b.day, r.code, left(r.name, 3) as term
       from bookings b join users u on u.id = b.user_id join rooms r on r.id = b.room_id
      where u.username = 'demo.student3' and length(r.name) > 3
        and not exists (select 1 from rooms x where left(r.name, 3) in (x.name, x.code))
      order by b.day desc, b.id limit 1`,
  );
  const building = await db.one<{ id: string }>(
    `insert into buildings (id, code, name, campus_id) select uuidv7(), 'other-library', '图书馆', id
      from campuses where code <> 'main' order by sort limit 1 returning id`,
  );
  try {
    await db.rows(
      `insert into rooms (id, code, name, capacity, campus_id, building_id, department_id, qr_token)
        select uuidv7(), 'BOOKING-NAME', $1, 8, campus_id, building_id, department_id, uuidv7()::text
          from rooms where code = $2`,
      [booking.term, booking.code],
    );
    await signIn('demo.student3');
    await page.goto('assistant');
    const chat = page.getByRole('list', { name: '对话' });
    const send = async (message: string) => {
      await page.getByRole('textbox', { name: '描述你的需求' }).fill(message);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    };
    await send('图书馆里有哪些能坐 8 人的资源？');
    await expect(chat.getByRole('button', { name: /图书馆 · other-library/ })).toBeVisible();
    await chat.getByRole('button', { name: '主校区 · 图书馆 · lib', exact: true }).click();
    await expect(chat.getByRole('article').filter({ hasText: 'LIB-A2' })).toBeVisible();
    await expect(chat.getByRole('article').filter({ hasText: 'LIB-A1' })).toHaveCount(0);
    await send(`查我在 ${booking.day} 的“${booking.term}”预约`);
    const expand = chat.getByRole('button', { name: `查看资源名称含“${booking.term}”的本人预约` });
    await expect(expand).toBeVisible();
    const [expanded] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/v1/assistant')),
      expand.click(),
    ]);
    const result = (await expanded.json()) as AssistantReply;
    if (result.kind !== 'info' || result.facts.topic !== 'bookings')
      throw new Error('Expected personal bookings');
    expect(result.query).toMatchObject({
      resourceNameContains: booking.term,
      from: booking.day,
      to: booking.day,
    });
    const count = result.facts.items.length;
    expect(count).toBeGreaterThan(0);
    await send('第七条预约');
    await expect(
      chat.getByText(`上一页共 ${count} 条记录，请选择第 1 至 ${count} 条。`),
    ).toBeVisible();
    await page.reload();
    const [detail] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/v1/assistant')),
      send('第一条预约'),
    ]);
    expect(await detail.json()).toMatchObject({
      facts: { items: [{ id: result.facts.items[0]!.id }] },
    });
  } finally {
    await db.rows("delete from rooms where code = 'BOOKING-NAME'");
    await db.rows('delete from buildings where id = $1', [building.id]);
  }
});

test('keeps rating preferences when continuing an empty time search in the directory', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student4');
  for (const preference of ['至少 4.5 星', '优先高分']) {
    await page.goto('assistant');
    if (preference === '优先高分') await page.getByRole('button', { name: '新对话' }).click();
    await page
      .getByRole('textbox', { name: '描述你的需求' })
      .fill(`明天找 99999 人的资源，${preference}`);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByRole('link', { name: '去资源目录' }).click();
    await expect(page.getByLabel('所需人数')).toHaveValue('99999');
    await expect(page.getByLabel('排序')).toHaveValue('ratingDesc');
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('minRating') === (preference === '至少 4.5 星' ? '4.5' : null),
    );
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
