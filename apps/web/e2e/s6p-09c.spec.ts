import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { shownAtBothWidths } from './composer-pictures.ts';
import { category, sidebar } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const line = (page: Page, text: string) => messages(page).locator('li.message', { hasText: text });
const fixture = (name: string) => decodeURIComponent(new URL('./fixtures/s6p-09b/' + name, import.meta.url).pathname);
const live = { timeout: 5000 };

test('私訊（真 API）：編輯、刪除、附檔，對方即時看到；設定頁顯示附檔保存期限', async ({ browser }) => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const [heidi, grace] = await Promise.all([signIn(browser, 'heidi'), signIn(browser, 'grace')]);
  for (const page of [heidi, grace]) await category(page, '訊息');

  // Heidi opens the DM and says something; Grace opens it too.
  await sidebar(heidi).getByRole('button', { name: '＋新私訊' }).click();
  await heidi.getByRole('button', { name: '傳私訊給 Grace' }).click();
  const box = heidi.getByRole('textbox', { name: '訊息' });
  await box.fill('第一版 ' + suffix);
  await heidi.getByRole('button', { name: '送出' }).click();
  await expect(line(heidi, '第一版 ' + suffix)).toBeVisible();
  await sidebar(grace).locator('[data-section="dms"]').getByText('Heidi', { exact: true }).click();
  await expect(line(grace, '第一版 ' + suffix)).toBeVisible();
  // Only the author gets 編輯 and 刪除.
  await expect(line(grace, '第一版 ' + suffix).getByRole('button', { name: '編輯' })).toHaveCount(0);
  await expect(line(grace, '第一版 ' + suffix).getByRole('button', { name: '刪除' })).toHaveCount(0);

  // Heidi edits it: Grace sees the new text and 「已編輯」 without reloading.
  await line(heidi, '第一版 ' + suffix).getByRole('button', { name: '編輯' }).click();
  const edit = heidi.getByRole('form', { name: '編輯訊息' });
  await expect(edit).toContainText('已經發出的通知和 Agent 回答不會跟著改。');
  await edit.getByRole('textbox', { name: '訊息內容' }).fill('第二版 ' + suffix);
  await edit.getByRole('button', { name: '儲存' }).click();
  await expect(line(heidi, '第二版 ' + suffix).getByText('已編輯')).toBeVisible();
  await expect(line(grace, '第二版 ' + suffix).getByText('已編輯')).toBeVisible(live);
  await expect(messages(grace).getByText('第一版 ' + suffix)).toHaveCount(0);

  // A refused type comes back from the server with the reason and is not sent.
  await heidi.getByLabel('附加檔案').setInputFiles(fixture('x.svg'));
  const pending = heidi.getByRole('list', { name: '要送出的附檔' });
  await expect(pending).toContainText('只能附文字、Markdown、PDF 或圖片。');
  const audience = heidi.getByRole('note').filter({ hasText: '看得到這些檔案' });
  await expect(audience).toHaveCount(0);
  await heidi.getByRole('button', { name: '移除 x.svg' }).click();

  // Heidi sends a file with text; Grace downloads exactly those bytes, as an attachment.
  await heidi.getByLabel('附加檔案').setInputFiles(fixture('筆記.txt'));
  await expect(pending).toContainText('27 B');
  await expect(audience).toHaveText('送出後，對方看得到這些檔案。');
  await shownAtBothWidths(heidi, audience, test.info(), 'dm-file-audience');
  await box.fill('附上筆記 ' + suffix);
  await heidi.getByRole('button', { name: '送出' }).click();
  await expect(pending).toHaveCount(0);
  const link = line(grace, '附上筆記 ' + suffix).getByRole('link', { name: '📎 筆記.txt' });
  await expect(link).toBeVisible(live);
  const href = await link.getAttribute('href');
  if (!href) throw new Error('the file has a download address');
  const download = await grace.request.get(href);
  expect(download.status()).toBe(200);
  expect(download.headers()['content-disposition']).toMatch(/^attachment/);
  expect(await download.text()).toBe('FAKE 筆記（示範用）\n');
  const outsider = await signIn(browser, 'bob');
  expect((await outsider.request.get(href)).status()).toBe(404);
  await heidi.screenshot({ path: test.info().outputPath('s6p-09c-heidi-file.png') });

  // Heidi deletes it after confirming: Grace sees 「已刪除」 in its place and the file no longer downloads.
  const sent = line(heidi, '附上筆記 ' + suffix);
  const messageId = await sent.getAttribute('data-id');
  await sent.getByRole('button', { name: '刪除' }).click();
  const confirm = heidi.getByRole('alertdialog', { name: '刪除訊息' });
  await expect(confirm).toContainText('對方可能已經看過');
  await confirm.getByRole('button', { name: '刪除' }).click();
  const tombstone = (page: Page) => messages(page).locator(`li[data-id="${messageId ?? ''}"]`);
  await expect(tombstone(heidi)).toHaveText(/已刪除/);
  await expect(tombstone(grace)).toHaveText(/已刪除/, live);
  await expect(messages(grace).getByText('附上筆記 ' + suffix)).toHaveCount(0);
  for (const page of [grace, heidi, outsider]) expect((await page.request.get(href)).status()).toBe(404);
  await grace.screenshot({ path: test.info().outputPath('s6p-09c-grace-deleted.png') });

  // A message may be files only.
  const graceFiles = messages(grace).getByRole('link', { name: '📎 筆記.txt' });
  const before = await graceFiles.count();
  await heidi.getByLabel('附加檔案').setInputFiles(fixture('筆記.txt'));
  await expect(pending).toContainText('27 B');
  await heidi.getByRole('button', { name: '送出' }).click();
  await expect(pending).toHaveCount(0);
  await expect(graceFiles).toHaveCount(before + 1, live);

  // The settings page shows the server's retention (the fixture leaves ATTACHMENT_RETENTION_DAYS unset: 365).
  await category(heidi, '設定');
  const retention = heidi.getByRole('region', { name: '附檔保存期限' });
  await expect(retention).toContainText('Agent 私訊附檔：工作結束後 365 天刪除。');
  await expect(retention).toContainText('人與人私訊附檔：送出後 365 天刪除。');
  await expect(retention).toContainText('還沒送出的附檔：上傳後 24 小時刪除。');
  await retention.screenshot({ path: test.info().outputPath('s6p-09c-settings.png') });
});
