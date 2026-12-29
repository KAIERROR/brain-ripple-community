import { meView } from '@brain-ripple/contracts/auth';
import { expect, test } from '@playwright/test';

import { category, moreList, sidebar, signInHere } from './nav.ts';

// Made up. The second half has no place to break a line, and is wider than the column at every width below.
const longName = '名稱很長的測試公司（假資料）' + 'FakeCompany'.repeat(8);

test('a long company name stays inside the column above 訊息 and above 更多: wide, smallest window and phone', async ({ page }) => {
  // The name is answered here, so the company keeps its own for the other tests.
  await page.route(url => url.pathname === '/api/me', async route => {
    const response = await route.fetch();
    // Not an identity, for example a 503 while permissions are still syncing: the page gets it as it is.
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    await route.fulfill({ response, json: { ...meView.parse(await response.json()), tenant_name: longName } });
  });
  await page.goto('/?as=alice');
  await signInHere(page);
  const name = sidebar(page).locator('.org');
  const inside = async (place: string) => {
    await expect(name).toHaveText(longName, { timeout: 15_000 });
    // The text itself, not its box: the box keeps the column's width when the text runs out of it.
    const past = await name.evaluate(node => {
      const text = document.createRange();
      text.selectNodeContents(node);
      return text.getBoundingClientRect().right - node.getBoundingClientRect().right;
    });
    expect(past, 'the name runs out of the column: ' + place).toBeLessThanOrEqual(0);
    await expect(name).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath('company-name-' + place + '.png') });
  };
  for (const [width, viewport] of [
    ['wide', { width: 1440, height: 900 }], ['smallest-window', { width: 1000, height: 700 }], ['phone', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(viewport);
    await category(page, '訊息');
    await expect(sidebar(page).getByRole('searchbox', { name: '搜尋訊息' })).toBeInViewport({ ratio: 1 });
    await inside(width + '-chat');
    await category(page, '更多');
    await expect(moreList(page)).toBeVisible();
    await inside(width + '-more');
  }
  await page.unrouteAll({ behavior: 'wait' });
});
