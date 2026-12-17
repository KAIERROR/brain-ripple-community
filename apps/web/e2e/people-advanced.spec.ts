import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import { memberApiPaths } from '@brain-ripple/contracts/members';

import { category, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}

async function picture(page: Page, testInfo: TestInfo, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the window')
    .toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath(name + '.png'), fullPage: true });
}

/** Phone width, with the second column closed: it lies over the page there. */
async function phone(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

const tabs = (page: Page) => page.getByRole('navigation', { name: '人員與權限的分頁' });
const cards = ['每種身分能做什麼', '身分名稱與隱藏', '部門與專案', '交接主要管理員'];

test('進階：身分權限表、身分名稱、部門與專案、交接主要管理員依序都在；窄畫面先選身分再看那一欄；寬窄都看得完整', async ({ browser }, testInfo) => {
  const alice = await signIn(browser, 'alice');
  // Alice is the only core member here (answered by route): the handover card says how to make another one.
  await alice.route('**' + memberApiPaths.members, async route => {
    const response = await route.fetch();
    const body = await response.json() as { items: { id: string; tier?: string; is_admin?: boolean }[] };
    await route.fulfill({ response, json: { ...body,
      items: body.items.map(member => member.tier === 'core' && member.is_admin !== true ? { ...member, tier: 'inner' } : member) } });
  });
  await alice.setViewportSize({ width: 1440, height: 900 });
  await alice.reload();
  await category(alice, '設定');
  await sidebar(alice).getByRole('button', { name: '人員與權限', exact: true }).click();
  await tabs(alice).getByRole('button', { name: /^進階/ }).click();
  await expect(alice).toHaveURL(/#\/people\/advanced$/);
  await expect(tabs(alice).getByRole('button', { name: /^進階/ })).toHaveAttribute('aria-current', 'page');
  await expect(alice.getByRole('button', { name: '＋ 邀請同事' })).toHaveCount(0);

  const headings = alice.locator('.people-card h2');
  await expect(headings.filter({ hasText: /^(每種身分能做什麼|身分名稱與隱藏|部門與專案|交接主要管理員)$/ })).toHaveText(cards);
  const table = alice.getByRole('table', { name: '每種身分能做什麼' });
  await expect(alice.getByText('只能看，不能在這裡改')).toBeVisible();
  // Wide: every tier's column, no picker.
  await expect(alice.getByRole('combobox', { name: '看哪種身分' })).toBeHidden();
  for (const tier of ['核心圈', '內圈', '外圈']) await expect(table.getByRole('columnheader', { name: tier, exact: true })).toBeVisible();
  await expect(alice.getByRole('form', { name: '身分名稱與隱藏' })).toBeVisible();
  const handover = alice.getByRole('region', { name: '交接主要管理員' });
  await expect(handover).toContainText('目前沒有其他核心圈可以接手。先到「人員」把要接手的人改成核心圈。');
  await picture(alice, testInfo, 'people-advanced');

  // Narrow: pick a tier, then only its column; 外圈 first.
  await phone(alice);
  const pick = alice.getByRole('combobox', { name: '看哪種身分' });
  await expect(pick).toBeVisible();
  await expect(pick).toHaveValue('outer');
  await expect(table.getByRole('columnheader', { name: '外圈', exact: true })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: '內圈', exact: true })).toBeHidden();
  await expect(table.getByRole('columnheader', { name: '核心圈', exact: true })).toBeHidden();
  await pick.selectOption({ label: '核心圈' });
  await expect(table.getByRole('columnheader', { name: '核心圈', exact: true })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: '外圈', exact: true })).toBeHidden();
  await expect(table.getByRole('row', { name: /^調整別人的職等/ }).locator('td:visible')).toHaveText(['✓']);
  await picture(alice, testInfo, 'people-advanced-phone');

  // The way to departments and projects, and from the handover card to 人員.
  await alice.getByRole('button', { name: '打開部門與專案' }).click();
  await expect(alice).toHaveURL(/#\/org-units$/);
  await expect(alice.getByRole('heading', { name: '部門與專案', level: 1 })).toBeVisible();
  await alice.goBack();
  await expect(alice).toHaveURL(/#\/people\/advanced$/);
  await handover.getByRole('button', { name: '「人員」' }).click();
  await expect(alice).toHaveURL(/#\/people$/);
  await expect(tabs(alice).getByRole('button', { name: '人員', exact: true })).toHaveAttribute('aria-current', 'page');
});
