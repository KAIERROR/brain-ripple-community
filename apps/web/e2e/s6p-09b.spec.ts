import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, signInHere } from './nav.ts';
import { picture } from './picture.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const fixture = (name: string) => decodeURIComponent(new URL('./fixtures/s6p-09b/' + name, import.meta.url).pathname);

async function openBobDm(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await sidebar(page).locator('[data-section="dms"]').getByText('Bob', { exact: true }).click();
  await expect(messages(page).getByText('報價單放這裡（假資料），你看一下。')).toBeVisible();
}

test('私訊：自己的訊息可以編輯、刪除（要確認）；對方的不行；附檔可以送出和下載', async ({ page }) => {
  await openBobDm(page);
  const expired = messages(page).locator('li.message', { hasText: '去年的合約（假資料）。' });
  await expect(expired.getByRole('note')).toHaveText('附檔已過保存期限');
  await expect(expired.getByRole('link')).toHaveCount(0);
  await expired.screenshot({ path: test.info().outputPath('s6p-09c-files-expired.png') });
  await expect(page.locator('.content .agent-avatar')).toHaveCount(0);
  const fromBob = messages(page).locator('li.message', { hasText: '報價單放這裡' });
  // Bob's message: a download link for his file, no edit or delete.
  await expect(fromBob.getByRole('link', { name: '📎 報價單-範例.txt' })).toHaveAttribute('download', '報價單-範例.txt');
  await expect(fromBob.getByRole('button', { name: '編輯' })).toHaveCount(0);
  await expect(fromBob.getByRole('button', { name: '刪除' })).toHaveCount(0);

  // Edit my own message: 「已編輯」.
  const mine = messages(page).locator('li.message', { hasText: '收到，我下午回你。' });
  await mine.getByRole('button', { name: '編輯' }).click();
  await expect(page.getByRole('form', { name: '編輯訊息' })).toContainText('已經發出的通知和 Agent 回答不會跟著改。');
  await page.getByRole('form', { name: '編輯訊息' }).getByRole('textbox', { name: '訊息內容' }).fill('收到，我三點回你。');
  await page.getByRole('button', { name: '儲存' }).click();
  const edited = messages(page).locator('li.message', { hasText: '收到，我三點回你。' });
  await expect(edited.getByText('已編輯')).toBeVisible();

  // Send a message with a file; it shows with its size and downloads under its name.
  await page.getByLabel('附加檔案').setInputFiles(fixture('筆記.txt'));
  await expect(page.getByRole('list', { name: '要送出的附檔' })).toContainText('筆記.txt');
  await page.getByRole('textbox', { name: '訊息' }).fill('附上筆記');
  await page.getByRole('button', { name: '送出' }).click();
  const withFile = messages(page).locator('li.message', { hasText: '附上筆記' });
  await expect(withFile.getByRole('link', { name: '📎 筆記.txt' })).toBeVisible();
  await expect(page.getByRole('list', { name: '要送出的附檔' })).toHaveCount(0);

  // A refused type is listed with the reason and is not sent.
  await page.getByLabel('附加檔案').setInputFiles(fixture('x.svg'));
  await expect(page.getByRole('list', { name: '要送出的附檔' })).toContainText('只能附文字、Markdown、PDF 或圖片。');
  await page.getByRole('button', { name: '移除 x.svg' }).click();

  // Delete asks first; cancel keeps it, confirm leaves 「已刪除」 without the text or the file.
  await withFile.getByRole('button', { name: '刪除' }).click();
  const confirm = page.getByRole('alertdialog', { name: '刪除訊息' });
  await expect(confirm).toContainText('對方看不到內容，附檔會一起刪除');
  await expect(confirm).toContainText('已經發出的通知和 Agent 回答不會跟著改。');
  await expect(confirm).toContainText('對方可能已經看過');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(withFile.getByRole('link', { name: '📎 筆記.txt' })).toBeVisible();
  await withFile.getByRole('button', { name: '刪除' }).click();
  await page.getByRole('alertdialog', { name: '刪除訊息' }).getByRole('button', { name: '刪除' }).click();
  await expect(messages(page).getByText('已刪除', { exact: true })).toBeVisible();
  await expect(messages(page).getByText('附上筆記')).toHaveCount(0);
  await expect(messages(page).getByRole('link', { name: '📎 筆記.txt' })).toHaveCount(0);

  // A message may be files only.
  await page.getByLabel('附加檔案').setInputFiles(fixture('筆記.txt'));
  await expect(page.getByRole('list', { name: '要送出的附檔' })).toContainText('27 B');
  await page.getByRole('button', { name: '送出' }).click();
  await expect(messages(page).getByRole('link', { name: '📎 筆記.txt' })).toBeVisible();
});

test('a long paste between people is listed as a file; put back into the box it goes out as text, without a file', async ({ page }) => {
  await openBobDm(page);
  const box = page.getByRole('textbox', { name: '訊息' });
  const files = page.getByRole('list', { name: '要送出的附檔' });
  const long = '這是假資料。'.repeat(700);
  await box.click();
  await box.evaluate((element, given) => {
    const data = new DataTransfer();
    data.setData('text/plain', given);
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, long);
  await expect(files).toContainText('貼上的文字.txt');
  await expect(files).not.toContainText('上傳中');
  await expect(box).toHaveText('');
  const putBack = files.getByRole('button', { name: '變回文字：貼上的文字.txt' });
  const remove = files.getByRole('button', { name: '移除 貼上的文字.txt' });
  const note = page.getByRole('status').filter({ hasText: '貼上的長文變成附檔了。' });
  await picture(page, 'long-paste-people-wide', [putBack, remove, note]);
  await page.setViewportSize({ width: 390, height: 844 });
  await picture(page, 'long-paste-people-narrow', [putBack, remove, note]);
  await putBack.click();
  await expect(files).toHaveCount(0);
  await expect(box).toHaveText(long);
  await page.getByRole('button', { name: '送出' }).click();
  const sent = messages(page).locator('li.message', { hasText: long });
  await expect(sent).toBeVisible();
  await expect(sent.getByRole('link', { name: '貼上的文字' })).toHaveCount(0);
});

test('同意卡開著時編輯、刪除私訊：卡上馬上換成新內容，刪除的原文不留在畫面上', async ({ page }) => {
  await openBobDm(page);
  const card = page.getByRole('article', { name: '同意卡：整理報價單（假資料）' });
  const gone = '有訊息在申請後被編輯或刪除。按「同意」不會複製，這筆申請會作廢，對方要重新選取。';
  await expect(card).toContainText('收到，我下午回你。');
  await expect(card).not.toContainText(gone);

  await messages(page).locator('li.message', { hasText: '收到，我下午回你。' }).getByRole('button', { name: '編輯' }).click();
  await page.getByRole('form', { name: '編輯訊息' }).getByRole('textbox', { name: '訊息內容' }).fill('收到，我三點回你。');
  await page.getByRole('button', { name: '儲存' }).click();
  await expect(card).toContainText('收到，我三點回你。');
  await expect(page.getByText('收到，我下午回你。')).toHaveCount(0);

  await messages(page).locator('li.message', { hasText: '收到，我三點回你。' }).getByRole('button', { name: '刪除' }).click();
  await page.getByRole('alertdialog', { name: '刪除訊息' }).getByRole('button', { name: '刪除' }).click();
  await expect(card).toContainText('這則訊息已被刪除');
  await expect(card).toContainText(gone);
  await expect(page.getByText('收到，我三點回你。')).toHaveCount(0);
  await expect(card).toContainText('報價單放這裡（假資料），你看一下。');
  await page.screenshot({ path: test.info().outputPath('s5k-01e-deleted.png') });
});

test('in a direct message the box does what its hint says: @ lists the members, Enter sends', async ({ page }) => {
  await openBobDm(page);
  const box = page.getByRole('textbox', { name: '訊息', exact: true });
  await expect(box.locator('p')).toHaveAttribute('data-placeholder', '按 Enter 送出，打 @ 提及成員');
  const members = page.getByRole('listbox', { name: '提及成員' });
  await box.pressSequentially('@');
  await expect(members.getByRole('option', { name: /Bob/ })).toBeVisible();
  await box.press('Backspace');
  await expect(members).toHaveCount(0);
  await box.pressSequentially('用 Enter 送的');
  await box.press('Enter');
  await expect(messages(page).locator('li.message', { hasText: '用 Enter 送的' })).toBeVisible();
  await expect(box).toHaveText('');
});
