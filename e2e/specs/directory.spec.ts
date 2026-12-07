import { randomUUID } from 'node:crypto';
import { CalendarResponse, type Person } from '../../packages/shared/src/contracts/rooms.ts';
import { addDays } from '../support/db.ts';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

test('sorts across pages and keeps the choice through filtering and navigation', async ({
  page,
  signIn,
  db,
}) => {
  await signIn('demo.student3');
  const sort = page.getByRole('combobox', { name: '排序', exact: true });
  const cards = page.locator('main article');
  // The demo has 12 rooms with at least three seats. Add enough to reach a second page.
  const extra = await db.rows<{ id: string }>(`
    insert into rooms (id, code, name, capacity, campus_id, building_id, department_id, qr_token)
    select uuidv7(), 'SORT-' || n, '排序测试 ' || n, 3, campus_id, building_id, department_id,
           uuidv7()::text
    from rooms cross join generate_series(1, 13) as n where code = 'JX-101' returning id`);
  try {
    await page.getByLabel('所需人数').fill('3');
    await expect(page.getByText('共 25 项资源', { exact: true }).first()).toBeVisible();
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(cards).toHaveCount(1);
    await sort.selectOption('capacityDesc');
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('sort') === 'capacityDesc' &&
        url.searchParams.get('seats') === '3' &&
        !url.searchParams.has('page'),
    );
    await expect(cards.first()).toContainText('KJ-101');
    const sortedUrl = page.url();
    await page.reload();
    await expect(sort).toHaveValue('capacityDesc');
    await expect(cards.first()).toContainText('KJ-101');
    await cards.first().getByRole('link').click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('科技楼报告厅');
    await page.getByRole('main').getByRole('link', { name: '资源目录', exact: true }).click();
    await expect(page).toHaveURL(sortedUrl);
    await expect(sort).toHaveValue('capacityDesc');
  } finally {
    await db.rows('delete from rooms where id = any($1::uuid[])', [extra.map((r) => r.id)]);
  }
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page).toHaveURL(/\?sort=capacityDesc$/);
  await expect(page.getByText('共 14 项资源', { exact: true })).toBeVisible();
  await expect(cards.first()).toContainText('KJ-101');
  await sort.evaluate((select) => window.scrollBy(0, select.getBoundingClientRect().top - 120));
  await expectNoOverflow(page);
  await snap(page, 'directory-sort', { fullPage: false });

  await sort.selectOption('nameAsc');
  await expect(cards.first()).toContainText('多媒体教室 101');
  await page.getByRole('button', { name: '语言' }).click();
  await page.getByRole('menuitem', { name: 'English' }).click();
  const englishSort = page.getByRole('combobox', { name: 'Sort by', exact: true });
  await expect(englishSort).toHaveValue('nameAsc');
  await expect(cards.first()).toContainText('Computer Lab 301');
  await expectNoOverflow(page);
  await englishSort.selectOption('default');
  await expect(page).toHaveURL((url) => !url.search);
  await page.getByRole('button', { name: 'Language' }).click();
  await page.getByRole('menuitem', { name: '中文' }).click();
  await expect(sort).toHaveValue('default');
});

test('keeps a time typed digit by digit', async ({ page, signIn, phone }) => {
  test.skip(phone, 'typing into the parts of a native time field is a keyboard habit');
  await signIn('demo.student3');
  await page.getByRole('switch', { name: '按空闲时段筛选' }).click();
  const start = page.getByLabel('开始时间');
  await expect(start).not.toHaveValue('');
  // Two digits into the hour, slower than the filter is written to the address: the field
  // used to be set back in between, so the second digit started the hour over (11 became 01).
  await start.click({ position: { x: 18, y: 10 } });
  await page.keyboard.type('11', { delay: 400 });
  await expect(start).toHaveValue(/^(11|23):/);
  await expect(page).toHaveURL(/start=(11|23)%3A/);
});

test('finds rooms by text, place, size, equipment and free time', async ({ page, signIn, db }) => {
  await signIn('demo.student3');
  const results = page.getByText(/^共 \d+ 项资源$/);
  const cards = page.locator('main article');
  await expect(results).toHaveText('共 14 项资源');
  await expectNoOverflow(page);

  await page.getByLabel('搜索资源').fill('研讨');
  await expect(results).toHaveText('共 6 项资源');
  await expect(cards.first()).toContainText('研讨');
  await page.getByLabel('搜索资源').fill('');
  await expect(results).toHaveText('共 14 项资源');

  await page.getByLabel('校区').selectOption({ label: '东校区' });
  await expect(results).toHaveText('共 6 项资源');
  await page.getByLabel('所需人数').fill('30');
  await expect(results).toHaveText('共 2 项资源');
  await page.getByRole('button', { name: '钢琴' }).click();
  await expect(results).toHaveText('共 1 项资源');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('排练厅');
  await expect(cards.first()).toContainText(/最多可供 \d+ 人使用/);

  // The filters live in the address, so a reload (or a shared link) keeps them.
  await page.reload();
  await expect(results).toHaveText('共 1 项资源');
  await expect(page.getByRole('button', { name: '钢琴' })).toHaveAttribute('aria-pressed', 'true');
  await expectNoOverflow(page);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(results).toHaveText('共 14 项资源');

  // Free at a time: a room with an approved booking then drops out of the list.
  const today = (await db.now()).day;
  const taken = await db.one<{ name: string; day: string; start_min: number; end_min: number }>(
    `select r.name, b.day, b.start_min, b.end_min
     from bookings b join rooms r on r.id = b.room_id
     where b.status = 'approved' and b.day > $1
     order by b.day, b.start_min, r.code limit 1`,
    [today],
  );
  await page.getByLabel('搜索资源').fill(taken.name);
  await expect(cards).toHaveCount(1);
  // Switching it on starts from the next whole hour, so it filters at once.
  await page.getByRole('switch', { name: '按空闲时段筛选' }).click();
  await expect(page.getByLabel('开始时间')).not.toHaveValue('');
  await expect(page.getByLabel('结束时间')).not.toHaveValue('');
  await page.getByLabel('日期').fill(taken.day);
  await page.getByLabel('开始时间').fill(clock(taken.start_min));
  await page.getByLabel('结束时间').fill(clock(taken.end_min));
  await expect(page.getByText('没有符合条件的资源')).toBeVisible();
  // Half a span does not filter, and says so.
  await page.getByLabel('结束时间').fill('');
  await expect(page.getByText('填好日期、开始和结束时间后，才会按时段筛选。')).toBeVisible();
  await expect(cards).toHaveCount(1);
  await page.getByLabel('结束时间').fill(clock(taken.end_min));
  await expect(page.getByText('没有符合条件的资源')).toBeVisible();
  await page.getByLabel('搜索资源').fill('');
  await expect(results).not.toHaveText('共 14 项资源');
  await expect(cards.first()).toContainText('该时段');

  // The span need not match the rooms' slots: rooms open throughout it are found too.
  const [start, end] = [taken.start_min + 10, taken.end_min - 10];
  const answer = page.waitForResponse((r) => r.url().includes(`start=${start}&end=${end}`));
  await page.getByLabel('开始时间').fill(clock(start));
  await page.getByLabel('结束时间').fill(clock(end));
  expect(((await (await answer).json()) as { total: number }).total).toBeGreaterThan(0);
  await expect(cards.first()).toContainText('该时段');
  await expectNoOverflow(page);
  await snap(page, 'directory');

  // A card leads to the room's own page.
  const first = cards.first().locator('h2 a');
  const name = (await first.innerText()).trim();
  await first.click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('heading', { name: '资源周日历' })).toBeVisible();
  await expectNoOverflow(page);
});

test('keeps a time at the same height in every day of the week calendar', async ({
  page,
  signIn,
  db,
  today,
  phone,
}) => {
  test.skip(phone, 'a narrow screen stacks the days');
  // The study rooms open at 8 on weekdays and at 9 at the weekend.
  const room = await db.room('LIB-A1');
  await signIn('demo.student3');
  await page.goto(`room/${room.id}?week=${addDays(today, 7)}`);
  const top = async (weekday: string, span: string) => {
    const box = await page
      .getByRole('region', { name: new RegExp(`^${weekday}`) })
      .getByText(span, { exact: true })
      .boundingBox();
    if (!box) throw new Error(`no slot ${span} on ${weekday}`);
    return Math.round(box.y);
  };
  const saturdayNine = await top('周六', '09:00–10:00');
  expect(saturdayNine).toBe(await top('周五', '09:00–10:00'));
  expect(saturdayNine).toBeGreaterThan(await top('周五', '08:00–09:00'));
  expect(await top('周日', '17:00–18:00')).toBe(await top('周一', '17:00–18:00'));
  await expectNoOverflow(page);
  await snap(page, 'room-calendar-aligned');
});

test('shows past bookings when calendar details are enabled', async ({
  page,
  signIn,
  db,
  today,
  phone,
}) => {
  const booking = await db.one<{
    room_id: string;
    day: string;
    username: string;
    purpose: string;
    attendees: number;
  }>(
    `select b.room_id, b.day, u.username, bb.purpose, b.attendees from bookings b
     join booking_batches bb on bb.id = b.batch_id
     join users u on u.id = b.user_id
     join rooms r on r.id = b.room_id
     where b.day < $1 and extract(isodow from b.day) = 5 and b.status = 'approved'
       and u.username like 'demo.student%' and r.enabled
     order by b.day desc, r.code, b.start_min limit 1`,
    [today],
  );
  await signIn(booking.username);
  await page.goto(`room/${booking.room_id}?week=${booking.day}`);
  const friday = page.getByRole('region', { name: /^周五/ });
  const mine = friday.getByText('我的预约', { exact: true });
  const details = page.getByRole('switch', { name: '显示预约详情' });
  await expect(friday).toBeVisible();
  await expect(mine).toBeVisible({ visible: !phone });
  await details.check();
  await expect(friday.getByText(booking.purpose, { exact: true })).toBeVisible();
  await expect(friday.getByText(`${booking.attendees} 人`, { exact: true })).toBeVisible();
  await details.uncheck();
  await expect(friday.getByText(booking.purpose, { exact: true })).toBeHidden();
  await expect(mine).toBeVisible({ visible: !phone });
});

test('shows the exact span and full purpose of a retained booking after a timetable change', async ({
  page,
  signIn,
  db,
  today,
  phone,
}) => {
  const room = await db.room('LIB-A1');
  const week = addDays(today, 21);
  const applicant = await db.one<Person>(
    "select id, name, username from users where username = 'demo.student3'",
  );
  const purpose = '学生研究讨论与自习'.repeat(20);
  await signIn(applicant.username);
  await page.route(`**/rooms/${room.id}/calendar?*`, async (route) => {
    const response = await route.fetch();
    const calendar = CalendarResponse.parse(await response.json());
    // Tuesday now opens at ten; Wednesday is closed. Both kept the original 09:00–11:00 booking.
    for (const day of calendar.days.slice(1, 3)) {
      day.exception = true;
      day.slots = day.day === addDays(week, 1) ? [{ start: 600, end: 720, label: '' }] : [];
      day.bookings = [
        {
          id: randomUUID(),
          start: 540,
          end: 660,
          status: 'approved',
          mine: true,
          applicant,
          purpose,
          attendees: 3,
        },
      ];
    }
    await route.fulfill({ response, json: calendar });
  });
  await page.goto(`room/${room.id}?week=${week}`);
  const tuesday = page.getByRole('region', { name: /^周二/ });
  const wednesday = page.getByRole('region', { name: /^周三/ });
  await expect(tuesday.getByText('整段不可预约')).toBeVisible();
  await expect(tuesday.getByRole('button', { name: /10:00–12:00/ })).toHaveCount(0);
  await expect(wednesday.getByText('不开放')).toBeVisible();
  await page.getByRole('switch', { name: '显示预约详情' }).click();
  for (const day of [tuesday, wednesday]) {
    const card = day.getByRole('group', { name: /09:00–11:00.*我的预约/ });
    const text = card.getByText(purpose, { exact: true });
    await expect(text).toBeVisible();
    expect(await text.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    if (!phone) {
      const monday = page.getByRole('region', { name: /^周一/ });
      const first = await monday.getByRole('button', { name: /09:00–10:00/ }).boundingBox();
      const last = await monday.getByRole('button', { name: /10:00–11:00/ }).boundingBox();
      const actual = await card.boundingBox();
      if (!first || !last || !actual) throw new Error('missing calendar card');
      expect(actual.y).toBeCloseTo(first.y, 0);
      expect(actual.y + actual.height).toBeCloseTo(last.y + last.height, 0);
    }
  }
  await expectNoOverflow(page);
  await snap(page, 'room-calendar-retained');
});
