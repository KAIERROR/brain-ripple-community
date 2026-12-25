import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

import { answered, openWork, sidebar, signInHere } from './nav.ts';

// 可領取的工作項 follows the server's answer (GET /api/me → permissions.claim_work). Bob is inner and claims work;
// Carol is outer and does not: no entry in the column, and the page itself lists nothing. FAKE: the fixture's people only.

const contexts: Awaited<ReturnType<Browser['newContext']>>[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

async function signIn(browser: Browser, who: 'bob' | 'carol') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  const me = answered(page, '/api/me');
  await signInHere(page);
  expect((await me).status()).toBe(200);
  return page;
}

const workPages = (page: Page) => sidebar(page).locator('section[data-section="work"] button');
const heading = (page: Page) => page.getByRole('heading', { name: '可領取的工作項', level: 1 });
const picture = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png') });

test('可領取的工作項：內圈看得到；外圈的側欄沒有這一頁，直接打開也不列工作', async ({ browser }) => {
  const [bob, carol] = await Promise.all([signIn(browser, 'bob'), signIn(browser, 'carol')]);
  await openWork(bob);
  await expect(workPages(bob)).toHaveText(['我負責的工作項', '可領取的工作項', '我在等的', '決策紀錄', '工作圖檢視']);
  await sidebar(bob).getByRole('button', { name: '可領取的工作項' }).click();
  await expect(heading(bob)).toBeVisible();

  await openWork(carol);
  await expect(workPages(carol)).toHaveText(['我負責的工作項', '我在等的', '決策紀錄', '工作圖檢視']);
  await picture(carol, 'claim-list-outer-column-wide');

  for (const width of [1280, 390]) {
    await carol.setViewportSize({ width, height: 844 });
    await carol.goto('/#/work-items/claimable');
    await carol.reload();
    await expect(heading(carol)).toBeVisible();
    await expect(carol.getByText('你目前的職位不能領取工作，這裡不列出可領取的工作項。')).toBeVisible();
    await expect(carol.getByRole('table')).toHaveCount(0);
    // Not the list page, empty or not.
    await expect(carol.getByText('目前沒有待領取的工作。')).toHaveCount(0);
    expect(await carol.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'wider than the window').toBeLessThanOrEqual(0);
    await picture(carol, width > 500 ? 'claim-list-outer-page-wide' : 'claim-list-outer-page-narrow');
  }
});

test('可領取的工作項：讀不到權限時，這一頁說明讀不到，不列工作', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=bob');
  await signInHere(page);
  await page.route('**/api/me', route => route.request().method() === 'GET'
    ? route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: '假的錯誤', retryable: true } } }) : route.fallback());
  // A read sent before the route above may still answer 200, so wait for the failed one.
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/me' && response.status() === 500);
  await page.goto('/#/work-items/claimable');
  await page.reload();
  await failed;
  await expect(heading(page)).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: '讀不到你的權限' })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
});
