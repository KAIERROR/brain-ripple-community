import { expect, test, type Page } from '@playwright/test';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };
const needsMe = (page: Page) => page.getByRole('region', { name: /^要你處理/ });
const name = '對外寄出郵件（假資料）';

test('核准卡編輯內文：固定欄位不能改、看差異、加連結被擋、送出編輯後版本只執行一次', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '核准卡編輯目前只在本機預覽的假資料提供。');
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  const card = needsMe(page).getByRole('article', { name: '核准卡：' + name });
  await expect(card).toBeVisible(slow);

  await card.getByRole('button', { name: '編輯', exact: true }).click();
  const editor = card.getByRole('region', { name: '編輯內文' });
  await expect(editor.getByRole('textbox', { name: '主旨' })).toBeFocused();
  await expect(editor).toContainText('example@example.test');
  await expect(editor).toContainText('這些不能在卡上改');
  await expect(editor.getByRole('textbox')).toHaveCount(2);
  await expect(card.getByRole('button', { name: '核准', exact: true })).toHaveCount(0);
  const send = editor.getByRole('button', { name: '送出編輯後版本' });
  await expect(send).toBeDisabled();

  const body = editor.getByRole('textbox', { name: '內文' });
  const start = await body.inputValue();
  await body.fill(start + '\n' + '長字串'.repeat(4) + 'x'.repeat(400));
  for (const box of [card, editor, editor.getByRole('region', { name: '和原稿的差異' })]) {
    expect(await box.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  }
  await body.fill(start);
  await body.fill((await body.inputValue()).replace('下週進行驗收', '下週三下午驗收') + '\nhttps://other.example.test/x');
  await expect(editor).toContainText('不能加入新的連結');
  await expect(send).toBeDisabled();
  await body.fill((await body.inputValue()).replace('\nhttps://other.example.test/x', ''));
  const diff = editor.getByRole('region', { name: '和原稿的差異' });
  await expect(diff.locator('del')).toContainText('下週進行驗收');
  await expect(diff.locator('ins')).toContainText('下週三下午驗收');
  await expect(send).toBeEnabled();
  await card.screenshot({ path: test.info().outputPath('wo-48-editing.png') });

  // 取消編輯 brings the usual buttons back; editing again starts from the original.
  await editor.getByRole('button', { name: '取消編輯' }).click();
  await expect(card.getByRole('button', { name: '核准', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '編輯', exact: true }).click();
  await expect(card.getByRole('textbox', { name: '內文' })).toHaveValue(/下週進行驗收/);
  await body.fill((await body.inputValue()).replace('https://example.test/report', 'https://example.test/report。'));
  await expect(send).toBeEnabled();
  await card.getByRole('textbox', { name: '主旨' }).fill('本週進度摘要（修訂）');
  await card.getByRole('button', { name: '送出編輯後版本' }).click();

  await expect(card).toHaveCount(0);
  const note = needsMe(page).getByRole('article', { name: '已編輯後送出：' + name });
  await expect(note).toBeVisible();
  await note.getByText('看原稿和送出版本的差異').click();
  const sentDiff = note.getByRole('region', { name: '原稿和送出版本的差異' });
  await expect(sentDiff.locator('del')).toContainText(['主旨：本週進度摘要', 'https://example.test/report']);
  await expect(sentDiff.locator('ins')).toContainText(['主旨：本週進度摘要（修訂）', 'https://example.test/report。']);
  await note.screenshot({ path: test.info().outputPath('wo-48-sent.png') });
  await note.getByRole('button', { name: '知道了' }).click();
  await expect(note).toHaveCount(0);
});
