import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, sidebar, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);

/** The page with every shared part and made-up words; what the page's policy refuses is kept in `refused`. */
async function openParts(page: Page) {
  await page.addInitScript(() => {
    const kept: string[] = [];
    (window as { refused?: string[] }).refused = kept;
    document.addEventListener('securitypolicyviolation', event => { kept.push(event.effectiveDirective); });
  });
  await page.goto(configUrl('mockUrl') + 'parts/');
  await expect(page.getByRole('heading', { level: 1, name: '畫面元件（假資料）', exact: true })).toBeVisible();
}
const refused = (page: Page) => page.evaluate(() => (window as { refused?: string[] }).refused);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}-${size}.png`), animations: 'disabled' });

  test.describe(() => {
    test.use({ viewport });

    test(`the page of parts is readable and nothing is wider than the window (${size})`, async ({ page }) => {
      await openParts(page);
      await expect(page.getByRole('alert').filter({ hasText: '沒有存成功' })).toContainText('你寫的內容還在這一頁。');
      await expect(page.getByRole('progressbar', { name: '整理進度' })).toHaveAttribute('aria-valuenow', '40');
      await expect(page.getByRole('row')).toHaveText(['名稱負責人', '月報陳小華', '週報王小明']);
      await expect(page.getByText('還沒有東西', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast', 'nested-interactive']).analyze();
      expect(violations.flatMap(({ nodes }) => nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`))).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`1-all-${size}.png`), fullPage: true });
      expect(await refused(page)).toEqual([]);
    });

    test(`fields: search, choose and slide with the keyboard (${size})`, async ({ page }) => {
      await openParts(page);
      const find = page.getByRole('searchbox', { name: '找人', exact: true });
      const found = page.getByRole('list', { name: '找到的人' }).getByRole('listitem');
      await find.fill('王');
      await expect(found).toHaveText(['王小明']);
      await button(page, '清除搜尋').click();
      await expect(find).toHaveValue('');
      await expect(find).toBeFocused();
      await expect(found).toHaveCount(3);
      await expect(button(page, '清除搜尋')).toHaveCount(0);

      const daily = page.getByRole('switch', { name: '每天提醒' });
      await expect(daily).not.toBeChecked();
      await daily.focus();
      await page.keyboard.press('Space');
      await expect(daily).toBeChecked();
      await page.getByRole('radio', { name: '每天', exact: true }).focus();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('radio', { name: '每週', exact: true })).toBeChecked();

      const owner = page.getByRole('combobox', { name: '負責人' });
      await expect(owner).toHaveText('王小明');
      await owner.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('option')).toHaveText(['王小明', '陳小華', '林小美']);
      await shot(page, '2-select');
      await page.getByRole('option', { name: '林小美' }).click();
      await expect(owner).toHaveText('林小美');
      await expect(page.getByRole('option')).toHaveCount(0);

      const add = page.getByRole('combobox', { name: '加入的人' });
      await add.fill('陳');
      await expect(page.getByRole('option')).toHaveText(['陳小華']);
      await add.fill('沒有這個人');
      await expect(page.getByText('找不到這個人。')).toBeVisible();
      // While the list is open, a screen reader is told of nothing else on the page.
      await page.keyboard.press('Escape');
      await expect(page.getByText('找不到這個人。')).toBeHidden();

      const amount = page.getByRole('slider', { name: '大小' });
      await expect(amount).toHaveAttribute('aria-valuetext', '中');
      await amount.focus();
      await page.keyboard.press('ArrowRight');
      await expect(amount).toHaveAttribute('aria-valuetext', '大');
      await expect(page.getByRole('status').filter({ hasText: '已存的大小' })).toHaveText('已存的大小：大');
      expect(await refused(page)).toEqual([]);
    });

    test(`what opens, closes with Escape and gives the focus back (${size})`, async ({ page }) => {
      await openParts(page);
      await button(page, '開對話框').click();
      const dialog = page.getByRole('dialog', { name: '改名稱' });
      await expect(dialog).toContainText('改完大家都會看到新名稱。');
      const inside = dialog.getByRole('searchbox', { name: '在對話框裡找' });
      await inside.fill('週報');
      await shot(page, '3-dialog');
      // The first Escape empties the search, the second closes the dialog.
      await inside.press('Escape');
      await expect(inside).toHaveValue('');
      await expect(dialog).toBeVisible();
      await inside.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(button(page, '開對話框')).toBeFocused();

      await button(page, '開側邊').click();
      const side = page.getByRole('dialog', { name: '詳細資料' });
      await expect(side).toContainText('這裡放一件事的細節。');
      await page.keyboard.press('Escape');
      await expect(side).toHaveCount(0);

      await button(page, '開選單').click();
      await expect(page.getByRole('menuitem')).toHaveText(['複製', '移除']);
      await shot(page, '4-menu');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menuitem')).toHaveCount(0);
      await expect(button(page, '開選單')).toBeFocused();

      await button(page, '開小視窗').click();
      const small = page.getByRole('dialog', { name: '誰看得到' });
      await expect(small).toContainText('只有你。');
      await page.keyboard.press('Escape');
      await expect(small).toHaveCount(0);

      await page.getByText('在這裡按右鍵', { exact: true }).click({ button: 'right' });
      await expect(page.getByRole('menuitem')).toHaveText(['改名']);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menuitem')).toHaveCount(0);

      await button(page, '更多說明').click();
      await expect(page.getByText('收起來的說明。')).toBeVisible();
      await page.getByRole('tab', { name: '已完成' }).click();
      await expect(page.getByRole('tabpanel')).toHaveText(['做完 5 件。']);

      await button(page, '跳通知').click();
      const said = page.getByRole('dialog', { name: '已儲存' });
      await expect(said).toContainText('名稱改好了。');
      await shot(page, '5-toast');
      expect(await refused(page)).toEqual([]);
    });
  });
}

/**
 * How many elements look different once the shared parts' rules are gone from the page, read in one go so that nothing
 * else changes in between. The built sheet has those rules side by side: from the first to the last that names them.
 * Variables draw nothing by themselves, so they are left out; what they change shows in the other properties.
 */
const changedWithoutParts = (page: Page) => page.evaluate(() => {
  const still = new CSSStyleSheet();
  still.replaceSync('*, ::before, ::after { transition: none !important; animation: none !important; }');
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
  const look = () => [...document.querySelectorAll('*')].flatMap(element => [null, '::before', '::after'].map(part => {
    const style = getComputedStyle(element, part);
    if (part && style.getPropertyValue('content') === 'none') return '';
    return [...style].filter(name => !name.startsWith('--')).map(name => name + ':' + style.getPropertyValue(name)).join(';');
  }));
  const before = look();
  let removed = 0;
  for (const sheet of document.styleSheets) {
    const ours = [...sheet.cssRules].map((rule, at) => (/\.ui-scope|@property --tw-/.test(rule.cssText) ? at : -1)).filter(at => at >= 0);
    const [first, last] = [ours[0], ours.at(-1)];
    if (first === undefined || last === undefined) continue;
    for (let at = last; at >= first; at -= 1) {
      sheet.deleteRule(at);
      removed += 1;
    }
  }
  const after = look();
  return { removed, looked: before.length, changed: before.filter((one, at) => one !== after[at]).length };
});

test('the home page and a conversation look the same with and without the rules of the shared parts', async ({ page }) => {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await category(page, '首頁');
  await expect(page.getByRole('region', { name: /^要你處理/ })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('6-home.png') });
  const home = await changedWithoutParts(page);
  expect(home.removed).toBeGreaterThan(300);
  expect(home.looked).toBeGreaterThan(200);
  expect(home.changed).toBe(0);

  await page.goto(configUrl('mockUrl'));
  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('7-conversation.png') });
  const conversation = await changedWithoutParts(page);
  expect(conversation.removed).toBeGreaterThan(300);
  expect(conversation.looked).toBeGreaterThan(200);
  expect(conversation.changed).toBe(0);

  // The same reading does see the rules where the parts are used.
  await openParts(page);
  expect((await changedWithoutParts(page)).changed).toBeGreaterThan(50);
});
