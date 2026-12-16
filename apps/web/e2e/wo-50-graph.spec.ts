import { expect, test } from '@playwright/test';

test('工作圖檢視：型別、篩選、分頁、計數與抽屜（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '工作圖的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']) + '#/graph');
  await expect(page.getByRole('heading', { name: '工作圖檢視' })).toBeVisible();
  const table = page.getByRole('table', { name: '工作圖物件' });
  const count = page.getByRole('status').filter({ hasText: '共 ' });

  await expect(count).toContainText('你無權查看的物件不會列出，也不算進筆數');
  await page.getByRole('checkbox', { name: '只看我負責的' }).uncheck();
  await page.getByLabel('狀態').selectOption('all');
  await expect(count).toContainText('共 36 筆');
  await expect(table.getByRole('row')).toHaveCount(21);
  await page.getByRole('button', { name: '載入更多' }).click();
  await expect(table.getByRole('row')).toHaveCount(37);
  await expect(page.getByRole('button', { name: '載入更多' })).toHaveCount(0);
  await expect(table).not.toContainText('人事調整草案');
  await expect(table).toContainText('外部法務');
  await expect(page.getByRole('region', { name: '你看不到的項目' })).toContainText('不算進筆數');

  await page.getByRole('group', { name: '型別' }).getByRole('button', { name: '執行紀錄' }).click();
  await page.getByLabel('狀態').selectOption('failed');
  await expect(count).toContainText('共 1 筆');
  await table.getByRole('button', { name: '週報助理寄送週報草稿' }).click();
  const drawer = page.getByRole('complementary', { name: '週報助理寄送週報草稿' });
  await expect(drawer).toContainText('收件人清單讀不到');
  await expect(drawer).toContainText('這裡只能看');
  await page.screenshot({ path: test.info().outputPath('wo-50.png'), fullPage: true });
  // A run record has no page of its own; a decision opens its page in 決策紀錄.
  await expect(drawer.getByRole('button', { name: '打開原物件' })).toHaveCount(0);
  await drawer.getByRole('button', { name: '關閉' }).click();
  await page.getByRole('group', { name: '型別' }).getByRole('button', { name: '決定' }).click();
  await page.getByLabel('狀態').selectOption('all');
  await table.getByRole('button', { name: '個人 AI 帳號到機密為止' }).click();
  await page.getByRole('complementary', { name: '個人 AI 帳號到機密為止' }).getByRole('button', { name: '打開原物件' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '個人 AI 帳號到機密為止' })).toBeVisible();
  await expect(page.getByRole('button', { name: '回決策紀錄' })).toBeVisible();
});
