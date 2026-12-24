import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, sidebar, signInHere } from './nav.ts';

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const column = (page: Page, label: string) => page.getByRole('region', { name: new RegExp('^' + label) });

test('home has no second column, other pages still have one: the board starts beside the rail, and 搜尋訊息 is under 訊息', async ({ page }) => {
  // 「停止 Agent 工作」 shows only to the core tier, so sign in as someone in it.
  await page.goto('/?as=alice');
  await signInHere(page);
  const box = async (selector: string) => {
    const found = await page.locator(selector).first().boundingBox();
    if (!found) throw new Error(selector + ' is not on the page');
    return found;
  };
  for (const [width, viewport] of [
    ['wide', { width: 1440, height: 900 }], ['smallest-window', { width: 1000, height: 700 }], ['phone', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(viewport);
    await category(page, '首頁');
    await expect(column(page, '要你處理')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('跟我的幕僚說要做什麼…', { exact: true })).toBeVisible();
    await expect(page.locator('.second-column')).toHaveCount(0);
    await expect(sidebar(page).getByRole('searchbox', { name: '搜尋訊息' })).toHaveCount(0);
    await expect(sidebar(page).getByText('Bell Tech', { exact: true })).toHaveCount(0);
    await expect(sidebar(page).getByRole('button', { name: '總覽', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '停止 Agent 工作' })).toBeVisible();
    if (width !== 'phone') {
      const railBox = await box('.rail');
      expect(Math.abs((await box('.main')).x - (railBox.x + railBox.width))).toBeLessThan(1);
    }
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath('home-no-column-' + width + '.png'), fullPage: true });
    await category(page, '訊息');
    await expect(sidebar(page).getByRole('searchbox', { name: '搜尋訊息' })).toBeVisible();
  }
});

test('a link followed from the home board opens its page, not a column over it', async ({ page }) => {
  await page.goto('/');
  await signInHere(page);
  // Below 1100 px the column of the other pages lies over the page and opens only when asked for.
  for (const viewport of [{ width: 1000, height: 700 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await category(page, '首頁');
    await expect(column(page, '要你處理')).toBeVisible({ timeout: 15_000 });
    // A phone shows one column of the board at a time; the link is at the end of 等待中.
    const waiting = page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^等待中/ });
    if (await waiting.isVisible()) await waiting.click();
    await page.getByRole('link', { name: '全部工作項和決策' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '工作項', exact: true })).toBeVisible();
    await expect(page.locator('.second-column')).toHaveCount(1);
    await expect(page.locator('.second-column')).toBeHidden();
  }
});
