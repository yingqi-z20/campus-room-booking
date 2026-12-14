import type { Page } from '@playwright/test';
import type { BookingOut } from '../../packages/shared/src/contracts/bookings.ts';
import type { ReviewInput } from '../../packages/shared/src/contracts/reviews.ts';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

async function reviewFiles(page: Page) {
  const colors = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 80;
    canvas.height = 60;
    const ctx = canvas.getContext('2d')!;
    return ['#78998b', '#c4956d', '#71899f'].map((color) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
  });
  return colors.map((data, i) => ({
    name: `photo-${i}.png`,
    mimeType: 'image/png',
    buffer: Buffer.from(data, 'base64'),
  }));
}

const editorOf = (page: Page) => page.getByRole('dialog', { name: '评价这次使用' });
async function saveReview(page: Page, button = '保存') {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => ['PUT', 'PATCH'].includes(r.request().method()) && r.url().endsWith('/review'),
    ),
    editorOf(page).getByRole('button', { name: button, exact: true }).click(),
  ]);
  return response;
}

test('previews, retries, publishes and edits review photos', async ({ page, signIn, person }) => {
  await signIn('demo.student1');
  await page.goto('me/bookings?when=past');
  await page.getByRole('button', { name: '评价', exact: true }).first().click();
  const editor = editorOf(page);
  await expect(editor.getByRole('textbox')).toHaveAccessibleDescription(
    /公开评价不署名.*管理者能看到你的姓名和账号/,
  );
  const body = '白板、座位和投影都方便使用。';
  const choose = editor.locator('input[type=file]');
  const files = await reviewFiles(page);
  let uploads = 0;
  await page.route('**/bookings/*/review/photos', async (route) => {
    uploads++;
    // The second upload fails once. Retrying should reuse the first successful upload.
    if (uploads === 2) await route.fulfill({ status: 503, json: { error: { code: 'BUSY' } } });
    else await route.continue();
  });
  await choose.setInputFiles(files.slice(0, 2));
  const previews = editor.getByRole('button', { name: /查看大图/ });
  await expect(previews).toHaveCount(2);
  await previews.first().click();
  const localPreview = page.getByRole('dialog', { name: '评价图片', exact: true });
  await expect(localPreview.getByRole('img')).toHaveAttribute('src', /^blob:/);
  await localPreview.getByRole('button', { name: '关闭' }).click();
  await expect(previews.first()).toBeFocused();
  const save = editor.getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  const rating = editor.getByRole('radio', { name: '4 星' });
  await rating.press('Space');
  await editor.getByRole('textbox').fill(body);
  await expectNoOverflow(page);
  await snap(page, 'review-photos-editor', { fullPage: false });
  expect(uploads).toBe(0);
  await choose.setInputFiles(files.slice(1));
  await expect(editor.getByRole('alert')).toContainText('最多添加 3 张');
  await save.click();
  await expect(editor.getByRole('alert')).toHaveText('系统繁忙，请稍后重试');
  await expect(rating).toBeChecked();
  await expect(editor.getByRole('textbox')).toHaveValue(body);
  await expect(previews).toHaveCount(2);
  await choose.setInputFiles(files[2]!);
  const submitted = await saveReview(page);
  expect(submitted.status()).toBe(200);
  const booking = (await submitted.json()) as BookingOut;
  expect(uploads).toBe(4);
  const row = page.getByRole('listitem').filter({ hasText: body });
  const thumbnails = row.getByRole('button', { name: /查看大图/ });
  await expect(thumbnails).toHaveCount(3);
  await thumbnails.nth(1).press('Enter');
  const viewer = page.getByRole('dialog', { name: '评价图片', exact: true });
  await expect(viewer.getByRole('img')).toHaveAttribute('src', booking.review!.photos[1]!.large);
  await viewer.getByRole('button', { name: '下一张' }).click();
  await expect(viewer.getByRole('img')).toHaveAttribute('src', booking.review!.photos[2]!.large);
  await expect(viewer.getByRole('img')).toHaveJSProperty('complete', true);
  await expect
    .poll(() => viewer.getByRole('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(80);
  await page.keyboard.press('Escape');
  await expect(thumbnails.nth(1)).toBeFocused();

  const edit = row.getByRole('button', { name: '修改评价' });
  await edit.click();
  await editor.getByRole('button', { name: '移除第 2 张图片' }).click();
  await choose.setInputFiles(files[1]!);
  await editor.getByRole('button', { name: '取消' }).click();
  expect(uploads).toBe(4);
  await edit.click();
  await expect(previews).toHaveCount(3);
  await expect(previews.nth(1).locator('img')).toHaveAttribute(
    'src',
    booking.review!.photos[1]!.thumb,
  );
  await editor.getByRole('button', { name: '移除第 2 张图片' }).click();
  await save.click();
  await expect(thumbnails).toHaveCount(2);
  expect(uploads).toBe(4);

  const manager = await person('demo.admin');
  for (const path of [`room/${booking.room.id}`, `admin/reviews?roomId=${booking.room.id}`]) {
    await manager.goto(path);
    const photos = manager
      .getByRole('listitem')
      .filter({ hasText: body })
      .getByRole('button', { name: /查看大图/ });
    await expect(photos).toHaveCount(2);
    await photos.last().click();
    const large = manager.getByRole('dialog', { name: '评价图片', exact: true });
    await expect(large.getByRole('img')).toHaveAttribute('src', booking.review!.photos[2]!.large);
    await large.getByRole('button', { name: '关闭' }).click();
  }
  await edit.click();
  await editor.getByRole('button', { name: '删除评价' }).click();
  await expect(row).toHaveCount(0);
});

test('reconciles edits across tabs and retries only expired uploads', async ({
  page,
  signIn,
  db,
}) => {
  await signIn('demo.student1');
  const past = 'me/bookings?when=past';
  const original = '两处座位的使用体验';
  const draft = '已补充照片和使用体验';
  await page.goto(past);
  await page.getByRole('button', { name: '评价', exact: true }).first().click();
  const editor = editorOf(page);
  const files = await reviewFiles(page);
  await editor.getByRole('radio', { name: '4 星' }).press('Space');
  await editor.getByRole('textbox').fill(original);
  await editor.locator('input[type=file]').setInputFiles(files.slice(0, 2));
  expect((await saveReview(page)).status()).toBe(200);
  const edit = (tab: Page) =>
    tab
      .getByRole('listitem')
      .filter({ hasText: original })
      .getByRole('button', { name: '修改评价' })
      .click();
  await edit(page);
  await editor.getByRole('radio', { name: '5 星' }).press('Space');
  await editor.getByRole('textbox').fill(draft);
  await editor.getByRole('button', { name: '移除第 2 张图片' }).click();
  await editor.locator('input[type=file]').setInputFiles(files.slice(1));

  const other = await page.context().newPage();
  await other.goto(past);
  await edit(other);
  await editorOf(other).getByRole('button', { name: '移除第 1 张图片' }).click();
  await editorOf(other).locator('input[type=file]').setInputFiles(files.slice(0, 2));
  const otherSave = await saveReview(other);
  expect(otherSave.status()).toBe(200);
  const published = ((await otherSave.json()) as BookingOut).review!.photos;
  await other.close();

  let uploads = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/review/photos')) uploads++;
  });
  const conflict = await saveReview(page);
  expect(conflict.status()).toBe(409);
  const submitted = (conflict.request().postDataJSON() as ReviewInput).photoIds!;
  expect(uploads).toBe(2);
  await expect(editor.getByRole('alert')).toContainText('配图已在其他页面更改');
  await expect(editor.getByRole('textbox')).toHaveValue(draft);
  await expect(editor.getByRole('radio', { name: '5 星' })).toBeChecked();
  const previews = editor.getByRole('button', { name: /查看大图/ });
  await expect(previews).toHaveCount(4);
  await expect(previews.nth(0).locator('img')).toHaveAttribute('src', published[1]!.thumb);
  await expect(previews.nth(1).locator('img')).toHaveAttribute('src', published[2]!.thumb);
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await editor.getByRole('button', { name: '移除第 1 张图片' }).click();

  // Only the first of the two local files expires while the editor is open.
  await db.rows("update files set created_at = app_now() - interval '25 hours' where id = $1", [
    submitted[1],
  ]);
  const expired = await saveReview(page);
  expect(expired.status()).toBe(400);
  expect(await expired.json()).toMatchObject({
    error: { code: 'INVALID_REFERENCE', data: [submitted[1]] },
  });
  expect(uploads).toBe(2);
  await expect(editor.getByRole('alert')).toContainText('部分暂存图片已失效');
  const saved = await saveReview(page);
  expect(saved.status()).toBe(200);
  const result = ((await saved.json()) as BookingOut).review!;
  expect(result).toMatchObject({ score: 5, body: draft });
  expect(result.photos).toHaveLength(3);
  expect(result.photos[0]!.id).toBe(published[2]!.id);
  expect(result.photos[1]!.id).not.toBe(submitted[1]);
  expect(result.photos[2]!.id).toBe(submitted[2]);
  expect(uploads).toBe(3);
  await page
    .getByRole('listitem')
    .filter({ hasText: draft })
    .getByRole('button', { name: '修改评价' })
    .click();
  await editor.getByRole('button', { name: '删除评价' }).click();
  await expect(editor).toHaveCount(0);
});

test('a photo-only edit preserves the score and text saved in another tab', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student1');
  const past = 'me/bookings?when=past';
  const original = '设备使用记录';
  const updated = '设备使用记录，投影效果很好';
  await page.goto(past);
  await page.getByRole('button', { name: '评价', exact: true }).first().click();
  const editor = editorOf(page);
  await editor.getByRole('radio', { name: '3 星' }).press('Space');
  await editor.getByRole('textbox').fill(original);
  expect((await saveReview(page)).status()).toBe(200);

  const edit = (tab: Page) =>
    tab
      .getByRole('listitem')
      .filter({ hasText: original })
      .getByRole('button', { name: '修改评价' });
  await edit(page).click();
  await editor.locator('input[type=file]').setInputFiles((await reviewFiles(page))[0]!);
  const other = await page.context().newPage();
  await other.goto(past);
  await edit(other).click();
  await editorOf(other).getByRole('radio', { name: '5 星' }).press('Space');
  await editorOf(other).getByRole('textbox').fill(updated);
  expect((await saveReview(other)).status()).toBe(200);
  await other.close();

  const saved = await saveReview(page);
  expect(saved.status()).toBe(200);
  const { review } = (await saved.json()) as BookingOut;
  expect(review).toMatchObject({ score: 5, body: updated });
  expect(review?.photos).toHaveLength(1);
  await edit(page).click();
  await editor.getByRole('button', { name: '删除评价' }).click();
  await expect(editor).toHaveCount(0);
});

test('keeps a draft when another tab creates the review before a retry', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student1');
  const past = 'me/bookings?when=past';
  await page.goto(past);
  const openEditor = (tab: Page) =>
    tab.getByRole('button', { name: '评价', exact: true }).first().click();
  await openEditor(page);
  const editor = editorOf(page);
  const draft = '第一份评价草稿';
  const published = '另一标签页已发表的评价';
  const rating = editor.getByRole('radio', { name: '3 星' });
  await rating.press('Space');
  await editor.getByRole('textbox').fill(draft);
  await page.route('**/bookings/*/review', (route) => route.abort('connectionreset'), { times: 1 });
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor.getByRole('alert')).toBeVisible();

  const other = await page.context().newPage();
  await other.goto(past);
  await openEditor(other);
  await editorOf(other).getByRole('radio', { name: '5 星' }).press('Space');
  await editorOf(other).getByRole('textbox').fill(published);
  await editorOf(other)
    .locator('input[type=file]')
    .setInputFiles((await reviewFiles(other))[0]!);
  const otherReview = ((await (await saveReview(other)).json()) as BookingOut).review!;
  await other.close();

  expect((await saveReview(page)).status()).toBe(409);
  await expect(editor.getByRole('alert')).toContainText(published);
  await expect(editor.getByRole('textbox')).toHaveValue(draft);
  await expect(rating).toBeChecked();
  await expect(editor.getByRole('button', { name: /查看大图/ })).toHaveCount(1);
  const updated = await saveReview(page);
  expect(updated.request().method()).toBe('PATCH');
  expect(((await updated.json()) as BookingOut).review).toMatchObject({
    score: 3,
    body: draft,
    photos: otherReview.photos,
  });
  await page
    .getByRole('listitem')
    .filter({ hasText: draft })
    .getByRole('button', { name: '修改评价' })
    .click();
  await editor.getByRole('button', { name: '删除评价' }).click();
  await expect(editor).toHaveCount(0);
});

test('retries a committed review after its response is lost', async ({ page, signIn, db }) => {
  await signIn('demo.student1');
  await page.goto('me/bookings?when=past');
  await page.getByRole('button', { name: '评价', exact: true }).first().click();
  const editor = editorOf(page);
  const text = editor.getByRole('textbox');
  const stars = (n: number) => editor.getByRole('radio', { name: `${n} 星` });
  const original = '白板书写流畅';
  const otherBody = '白板书写流畅，投影也清晰';
  await stars(3).press('Space');
  await text.fill(original);
  const interruptSave = async (committed: boolean) => {
    await page.route(
      '**/bookings/*/review',
      async (route) => {
        if (committed) expect((await route.fetch()).status()).toBe(200);
        await route.abort('connectionreset');
      },
      { times: 1 },
    );
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor.getByRole('alert')).toBeVisible();
  };

  await interruptSave(true);
  // A retry recognizes the committed creation and applies the latest draft.
  await text.fill(original + '。');
  const [retry] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith('/review')),
    editor.getByRole('button', { name: '保存', exact: true }).click(),
  ]);
  const booking = (await retry.json()) as BookingOut;
  expect(booking.review?.body).toBe(original + '。');
  const edit = page
    .getByRole('listitem')
    .filter({ hasText: original })
    .getByRole('button', { name: '修改评价' });
  await edit.click();
  await stars(5).press('Space');
  await editor.locator('input[type=file]').setInputFiles((await reviewFiles(page))[0]!);
  await interruptSave(true);
  await db.rows('update reviews set body = $2 where booking_id = $1', [booking.id, otherBody]);
  await stars(3).press('Space');
  await editor.getByRole('button', { name: '移除第 1 张图片' }).click();
  // The retry is disconnected before the server handles it. The next one must still
  // revert the committed five stars and remove the uploaded photo.
  await interruptSave(false);
  const revertedScore = await saveReview(page);
  expect(revertedScore.status()).toBe(200);
  expect(((await revertedScore.json()) as BookingOut).review).toMatchObject({
    score: 3,
    body: otherBody,
    photos: [],
  });

  await expect(page.getByText(otherBody, { exact: true })).toBeVisible();
  await edit.click();
  const delayedBody = '重新编辑的正文';
  await text.fill(delayedBody);
  await interruptSave(false);
  await db.rows('update reviews set score = 4 where booking_id = $1', [booking.id]);
  await text.fill(otherBody);
  // Apply the interrupted edit after the retry has already chosen its PATCH fields.
  await page.route(
    '**/bookings/*/review',
    async (route) => {
      expect((await route.fetch({ postData: { body: delayedBody } })).status()).toBe(200);
      await route.continue();
    },
    { times: 1 },
  );
  const revertedText = await saveReview(page);
  expect(revertedText.status()).toBe(200);
  expect(((await revertedText.json()) as BookingOut).review).toMatchObject({
    score: 4,
    body: otherBody,
  });
  // A lost edit can also arrive after its replacement. Return every field to its original
  // value so this retry must advance the editor sequence even when it changes nothing.
  await edit.click();
  await stars(1).press('Space');
  await text.fill(delayedBody);
  await editor.locator('input[type=file]').setInputFiles((await reviewFiles(page))[0]!);
  const [delayed] = await Promise.all([
    page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/review')),
    interruptSave(false),
  ]);
  await stars(4).press('Space');
  await text.fill(otherBody);
  await editor.getByRole('button', { name: '移除第 1 张图片' }).click();
  const latest = await saveReview(page);
  expect(latest.status()).toBe(200);
  await expect(editor).toHaveCount(0);
  const late = await page.request.patch(delayed.url(), {
    headers: delayed.headers(),
    data: delayed.postData()!,
  });
  expect(late.status()).toBe(200);
  const stored = await page.request.get(`api/v1/bookings/${booking.id}`);
  expect(((await stored.json()) as BookingOut).review).toMatchObject({
    score: 4,
    body: otherBody,
    photos: [],
  });
  await edit.click();
  await editor.getByRole('button', { name: '删除评价' }).click();
  await expect(editor).toHaveCount(0);
});

test('keeps a draft for confirmed republication when another tab deletes the review', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student1');
  const past = 'me/bookings?when=past';
  await page.goto(past);
  await page.getByRole('button', { name: '评价', exact: true }).first().click();
  const editor = editorOf(page);
  const files = await reviewFiles(page);
  const original = '课后使用评价';
  const draft = '补充了投影和照明的使用情况';
  await editor.getByRole('radio', { name: '3 星' }).press('Space');
  await editor.getByRole('textbox').fill(original);
  await editor.locator('input[type=file]').setInputFiles(files[0]!);
  const created = (await (await saveReview(page)).json()) as BookingOut;
  const edit = (tab: Page) =>
    tab
      .getByRole('listitem')
      .filter({ hasText: original })
      .getByRole('button', { name: '修改评价' })
      .click();
  await edit(page);
  await editor.getByRole('radio', { name: '4 星' }).press('Space');
  await editor.getByRole('textbox').fill(draft);
  await editor.locator('input[type=file]').setInputFiles(files[1]!);

  const other = await page.context().newPage();
  await other.goto(past);
  await edit(other);
  await editorOf(other).getByRole('button', { name: '删除评价' }).click();
  await expect(editorOf(other)).toHaveCount(0);
  await other.close();

  let uploads = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/review/photos')) uploads++;
  });
  expect((await saveReview(page)).status()).toBe(404);
  await expect(editor.getByRole('alert')).toContainText('原评价已删除');
  await expect(editor.getByRole('textbox')).toHaveValue(draft);
  await expect(editor.getByRole('radio', { name: '4 星' })).toBeChecked();
  const preview = editor.getByRole('button', { name: /查看大图/ });
  await expect(preview).toHaveCount(1);
  await expect(preview.locator('img')).toHaveAttribute('src', /^blob:/);
  await expect(editor.getByRole('button', { name: '删除评价' })).toHaveCount(0);
  const fresh = await page.request.get(`api/v1/bookings/${created.id}`);
  expect(((await fresh.json()) as BookingOut).review).toBeNull();

  const saved = await saveReview(page, '重新发表');
  expect(saved.status()).toBe(200);
  expect(saved.request().method()).toBe('PUT');
  expect(saved.request().postDataJSON()).toMatchObject({ createOnly: true });
  const result = ((await saved.json()) as BookingOut).review!;
  expect(result).toMatchObject({ body: draft, score: 4 });
  expect(result.photos).toHaveLength(1);
  expect(result.photos[0]!.id).not.toBe(created.review!.photos[0]!.id);
  expect(uploads).toBe(1);
  await page
    .getByRole('listitem')
    .filter({ hasText: draft })
    .getByRole('button', { name: '修改评价' })
    .click();
  await editor.getByRole('button', { name: '删除评价' }).click();
  await expect(editor).toHaveCount(0);
});
