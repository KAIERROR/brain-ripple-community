import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { rail, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(name + '.png'), fullPage: true }); };
const slow = { timeout: 15_000 };
const columns = ['要你處理', '進行中', '等待中'] as const;
const column = (page: Page, label: typeof columns[number]) => page.getByRole('region', { name: new RegExp('^' + label) });
const tabs = (page: Page) => page.getByRole('navigation', { name: '首頁的三欄' });

/** The page with made-up data. Signing in happens on the main page. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(rail(page)).toBeVisible();
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const { name, width, side } of [
  { name: 'desktop', width: 1440, side: 3 },
  { name: 'laptop', width: 1100, side: 2 },
] as const) {
  test.describe(name, () => {
    test.use({ viewport: { width, height: 900 } });

    test(`${name}: the three columns are all in sight, ${String(side)} next to each other`, async ({ page }) => {
      await openMock(page);
      await expect(column(page, '進行中').getByRole('article').first()).toBeVisible(slow);
      for (const label of columns) await expect(column(page, label)).toBeVisible();
      await expect(tabs(page)).toBeHidden();
      const lefts = await page.locator('.board-column').evaluateAll(all => all.map(item => Math.round(item.getBoundingClientRect().left)));
      expect(new Set(lefts).size).toBe(side);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, name + '-home-board');
    });
  });
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('phone: one column at a time, picked with the three buttons; nothing is wider than the screen', async ({ page }) => {
    await openMock(page);
    await expect(column(page, '要你處理')).toBeVisible(slow);
    for (const label of columns) {
      await tabs(page).getByRole('button', { name: new RegExp('^' + label) }).click();
      await expect(column(page, label)).toBeVisible();
      for (const other of columns.filter(item => item !== label)) await expect(column(page, other)).toHaveCount(0);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, 'phone-home-board-' + String(columns.indexOf(label) + 1));
    }
  });
});

test('an approval says which work it belongs to, and that work is not listed a second time', async ({ page }) => {
  await openMock(page);
  const card = column(page, '要你處理').getByRole('article', { name: /^核准卡：/ }).first();
  await expect(card).toBeVisible(slow);
  const work = await card.locator('dl > div').filter({ has: page.getByText('工作', { exact: true }) }).locator('dd').innerText();
  expect(work.trim()).not.toBe('');
  for (const label of ['進行中', '等待中'] as const) {
    await expect(column(page, label).getByRole('article', { name: '工作：' + work.trim(), exact: true })).toHaveCount(0);
  }
  await expect(card.getByRole('button', { name: '核准', exact: true })).not.toBeFocused();
});

test('the board has names, list structure and enough contrast', async ({ page }) => {
  await openMock(page);
  await expect(column(page, '進行中').getByRole('article').first()).toBeVisible(slow);
  const { violations } = await new AxeBuilder({ page }).include('.home-board')
    .withRules(['color-contrast', 'button-name', 'link-name', 'select-name', 'list', 'listitem', 'nested-interactive']).analyze();
  expect(violations.map(violation => violation.id + ': ' + violation.nodes.map(node => node.target.join(' ')).join(', '))).toEqual([]);
});

test('my own work item moves between the columns as its state changes', async ({ page }) => {
  const title = '看板驗證 ' + crypto.randomUUID().slice(0, 8);
  await page.goto('/');
  await signInHere(page);
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await page.getByRole('button', { name: '新增工作項' }).click();
  const form = page.getByRole('form', { name: '新增工作項' });
  await form.getByLabel('標題').fill(title);
  await form.getByLabel('說明').fill('先整理，再請人看。');
  await form.getByRole('button', { name: '建立工作項' }).click();
  await expect(page.getByRole('row').filter({ hasText: title })).toBeVisible();

  await rail(page).getByRole('button', { name: /^首頁/ }).click();
  const card = (label: typeof columns[number]) => column(page, label).getByRole('article', { name: '工作項：' + title });
  await expect(card('進行中')).toBeVisible(slow);
  await card('進行中').locator('.work-row > summary').click();
  await expect(card('進行中')).toContainText('先整理，再請人看。');
  await card('進行中').getByRole('combobox').selectOption('in_progress');
  await expect(card('進行中').locator('.state')).toHaveText('進行中');
  await card('進行中').getByRole('combobox').selectOption('waiting');
  await expect(card('等待中')).toBeVisible();
  await expect(card('進行中')).toHaveCount(0);
});
