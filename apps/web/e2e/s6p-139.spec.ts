import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, fromMore, sidebar, signInHere } from './nav.ts';

test('工作：第二欄五頁，第一次打開我負責的工作項；可領取只列待接的', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  await fromMore(page, '工作');
  await expect(page).toHaveURL(/#\/work-items$/);
  await expect(page.getByRole('heading', { name: '我負責的工作項', level: 1 })).toBeVisible();
  await expect(sidebar(page).locator('section[data-section="work"] button'))
    .toHaveText(['我負責的工作項', '可領取的工作項', '我在等的', '決策紀錄', '工作圖檢視']);

  const title = '工作入口-' + crypto.randomUUID().slice(0, 8);
  await page.getByRole('button', { name: '新增工作項' }).click();
  await page.getByRole('form', { name: '新增工作項' }).getByLabel('標題').fill(title);
  await page.getByRole('button', { name: '建立工作項' }).click();
  const row = page.getByRole('row').filter({ hasText: title });
  await expect(row.getByText('待接', { exact: true })).toBeVisible();
  // The home page's tabs and the decision tab are not part of this list.
  await expect(page.getByRole('button', { name: '決策', exact: true })).toHaveCount(0);

  await sidebar(page).getByRole('button', { name: '可領取的工作項' }).click();
  await expect(page.getByRole('heading', { name: '可領取的工作項', level: 1 })).toBeVisible();
  await expect(row).toBeVisible();
  await expect(page.getByRole('button', { name: '新增工作項' })).toHaveCount(0);
  await expect(page.getByLabel('狀態篩選')).toHaveCount(0);
  // No longer 待接, so no longer claimable; still mine.
  await row.getByRole('combobox').selectOption('in_progress');
  await expect(row).toHaveCount(0);
  await sidebar(page).getByRole('button', { name: '我負責的工作項' }).click();
  await expect(row.getByText('進行中', { exact: true })).toBeVisible();

  await sidebar(page).getByRole('button', { name: '我在等的' }).click();
  await expect(page).toHaveURL(/#\/work-items\/waiting$/);
  await expect(page.getByRole('heading', { name: '我在等', level: 2 })).toBeVisible();
  // The category reopens on the page last seen in it, also after a reload of that address.
  await category(page, '首頁');
  await fromMore(page, '工作');
  await expect(page).toHaveURL(/#\/work-items\/waiting$/);
  await page.reload();
  await expect(page.getByRole('heading', { name: '我在等', level: 2 })).toBeVisible();
});

test('工作：別人負責的待接項目不在「我負責的」，在「可領取」', async ({ browser, page }) => {
  const tag = crypto.randomUUID().slice(0, 8);
  const create = async (on: Page, title: string) => {
    await fromMore(on, '工作');
    await on.getByRole('button', { name: '新增工作項' }).click();
    await on.getByRole('form', { name: '新增工作項' }).getByLabel('標題').fill(title);
    await on.getByRole('button', { name: '建立工作項' }).click();
    await expect(on.getByRole('row').filter({ hasText: title })).toBeVisible();
  };
  const context = await browser.newContext();
  try {
    const bob = await context.newPage();
    await bob.goto('/?as=bob');
    await signInHere(bob);
    await create(bob, '別人的工作-' + tag);
  } finally { await context.close(); }

  await page.goto('/?as=alice');
  await signInHere(page);
  // Her own item shows that the list has been read before the other one is looked for.
  await create(page, '自己的工作-' + tag);
  const row = (title: string) => page.getByRole('row').filter({ hasText: title + '-' + tag });
  await expect(row('別人的工作')).toHaveCount(0);

  await sidebar(page).getByRole('button', { name: '可領取的工作項' }).click();
  await expect(row('別人的工作')).toBeVisible();
});
