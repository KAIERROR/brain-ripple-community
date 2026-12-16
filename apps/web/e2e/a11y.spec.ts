import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import { answered, category, fromMore, rail, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}

async function contrast(page: Page) {
  const result = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  return result.violations.flatMap(violation => violation.nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`));
}

test('深色介面的文字對比達 WCAG AA：登入', async ({ page }) => {
  const session = answered(page, '/api/auth/get-session');
  await page.goto('/');
  await session;
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  expect(await contrast(page)).toEqual([]);
});

// One scan per test: signing in and every scan in one test did not fit its 30 s on a loaded runner.
for (const label of ['首頁', '對話', 'Agent', '工作', '排程', '檔案', '資料表', '設定', '更多']) {
  test(`深色介面的文字對比達 WCAG AA：${label}`, async ({ browser }) => {
    const page = await signIn(browser, 'alice');
    if (label === '更多') {
      await rail(page).getByRole('button', { name: /^更多/ }).click();
      await expect(page.getByRole('list', { name: '全部大類' })).toBeVisible();
    } else if (label !== '首頁') {
      await (['排程', '檔案', '資料表'].includes(label) ? fromMore : category)(page, label);
      await expect(sidebar(page).getByRole('heading', { name: label, exact: true })).toBeVisible();
    }
    expect(await contrast(page)).toEqual([]);
  });
}

test('兩排側欄：預設順序、更多裡釘選與排序、點擊次數只存在本機且可以清除', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  const pinned = rail(page).locator('.rail-pins > button .rail-label');
  await expect(pinned).toHaveText(['首頁', 'Agent', '對話', '工作', '更多']);

  // 「更多」 lists every category; unpin 工作, pin it again, pin 排程 (to the end), move it up.
  await rail(page).getByRole('button', { name: /^更多/ }).click();
  const more = page.getByRole('list', { name: '全部大類' });
  const saved = async (name: string) => {
    const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/api/me/sidebar'));
    await more.getByRole('button', { name }).click();
    expect((await response).ok()).toBe(true);
  };
  await saved('取消釘選：工作');
  await expect(pinned).toHaveText(['首頁', 'Agent', '對話', '更多']);
  await saved('釘選到左側：工作');
  await saved('釘選到左側：排程');
  await expect(pinned).toHaveText(['首頁', 'Agent', '對話', '工作', '排程', '更多']);
  await saved('上移：排程');
  await expect(pinned).toHaveText(['首頁', 'Agent', '對話', '排程', '工作', '更多']);
  await page.reload();
  await expect(pinned).toHaveText(['首頁', 'Agent', '對話', '排程', '工作', '更多']);
  // Back to the four: this person's list is on the server and the other tests here use it.
  await rail(page).getByRole('button', { name: /^更多/ }).click();
  await saved('取消釘選：排程');
  await expect(pinned).toHaveText(['首頁', 'Agent', '對話', '工作', '更多']);

  // Each rail click counts once, locally; a category reopens on the page last seen in it.
  await category(page, '工作');
  await category(page, '工作');
  await category(page, '對話');
  await sidebar(page).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await category(page, '首頁');
  await category(page, '對話');
  await expect(page).toHaveURL(/#\/browse$/);
  const stored = await page.evaluate(() => localStorage.getItem('br-nav-clicks'));
  expect(JSON.parse(stored ?? '{}')).toEqual({ work: 2, chat: 2, home: 1 });

  await category(page, '設定');
  await sidebar(page).getByRole('button', { name: '側欄點擊次數' }).click();
  const table = page.getByRole('region', { name: '側欄點擊次數' }).getByRole('table');
  await expect(table.getByRole('row', { name: '工作 2' })).toBeVisible();
  await page.getByRole('button', { name: '清除點擊次數' }).click();
  await page.getByRole('alertdialog', { name: '確認清除點擊次數' }).getByRole('button', { name: '清除' }).click();
  await expect(table.getByRole('row', { name: '工作 0' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('br-nav-clicks'))).toBeNull();
});

test('窄螢幕：底部列只放前四個釘選和「更多」，緊急停止常駐在頁首', async ({ browser }) => {
  const page = await signIn(browser, 'alice', { width: 390, height: 844 });
  const visible = rail(page).locator('.rail-pins > button:visible .rail-label');
  await expect(visible).toHaveText(['首頁', 'Agent', '對話', '工作', '更多']);
  await expect(page.getByRole('button', { name: '緊急停止' })).toBeVisible();
  await category(page, '對話');
  await expect(sidebar(page).getByRole('button', { name: '＋新私訊' })).toBeVisible();
  await sidebar(page).getByRole('button', { name: '＋新私訊' }).click();
  // Picking a page closes the column.
  await expect(sidebar(page).getByRole('button', { name: '＋新私訊' })).toBeHidden();
});

test('窄螢幕：緊急停止的確認框不被蓋住，取消和確定停止都按得到', async ({ browser }) => {
  for (const width of [740, 390, 320]) {
    const page = await signIn(browser, 'alice', { width, height: 800 });
    await page.getByRole('button', { name: '緊急停止' }).click();
    const confirm = page.getByRole('alertdialog', { name: '確認緊急停止' });
    await expect(confirm).toContainText('確定停止你所有執行中的 Agent 工作？');
    // A plain click, so Playwright fails if anything covers the button.
    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(confirm).toHaveCount(0);
    await page.getByRole('button', { name: '緊急停止' }).click();
    await confirm.getByRole('button', { name: '確定停止' }).click();
    await expect(page.getByRole('status').filter({ hasText: /已停止 \d+ 個工作/ })).toBeVisible();
    await page.context().close();
  }
});
