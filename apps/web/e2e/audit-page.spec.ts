import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const mockUrl = () => String((test.info().config.metadata as Record<string, unknown>)['mockUrl']);

/** Opens an address of the preview with fake data; what the page's policy refuses is kept in `refused`. */
async function openMock(page: Page, address: string) {
  await page.addInitScript(() => {
    const kept: string[] = [];
    (window as { refused?: string[] }).refused = kept;
    document.addEventListener('securitypolicyviolation', event => { kept.push(event.effectiveDirective); });
  });
  await page.goto(mockUrl() + address);
}
async function openAudit(page: Page) {
  await openMock(page, '#/audit');
  await expect(page.getByRole('heading', { level: 1, name: '稽核紀錄', exact: true })).toBeVisible();
  await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');
}
const refused = (page: Page) => page.evaluate(() => (window as { refused?: string[] }).refused);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
/** The line that says how many records are listed. */
const found = (page: Page) => page.locator('section.content').getByRole('status');
const table = (page: Page) => page.getByRole('table', { name: '稽核紀錄' });
/** The record at this place in the list, the newest one being 1. */
const record = (page: Page, place: number) => table(page).getByRole('row').nth(place);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}-${size}.png`), animations: 'disabled' });

  test.describe(() => {
    test.use({ viewport });

    test(`the primary admin opens the records from 進階 and reads who did what, and what was blocked (${size})`, async ({ page }) => {
      await openMock(page, '#/people/advanced');
      await button(page, '打開稽核紀錄').click();
      await expect(page).toHaveURL(/#\/audit$/);
      await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');
      await expect(table(page).getByRole('columnheader')).toHaveText(size === 'desktop' ? ['時間', '誰', '做了什麼', 'Agent 與工具', '結果'] : ['時間', '做了什麼']);

      const denied = record(page, 3);
      for (const words of ['沒有權限，被擋下', '工作項目：wi_mock_7', '原因：沒有權限']) {
        await expect(denied.getByText(words, { exact: true }).filter({ visible: true })).toHaveCount(1);
      }
      await expect(denied.getByText(size === 'desktop' ? 'Bob' : '誰：Bob', { exact: true }).filter({ visible: true })).toHaveCount(1);
      await expect(record(page, 7).getByText('工具：files.delete', { exact: true }).filter({ visible: true })).toHaveCount(1);
      // An event this screen does not know is listed too.
      for (const words of ['其他事件', '其他：rob_mock_1', '頻道：你沒加入的頻道']) await expect(record(page, 13).getByText(words, { exact: true })).toBeVisible();

      expect(await fits(page)).toBe(true);
      const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast', 'nested-interactive', 'button-name', 'label']).analyze();
      expect(violations.flatMap(({ nodes }) => nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`))).toEqual([]);
      await shot(page, '1-list');
      expect(await refused(page)).toEqual([]);
    });

    test(`older records are added until there are none left (${size})`, async ({ page }) => {
      await openAudit(page);
      await button(page, '載入更早的紀錄').click();
      await expect(found(page)).toHaveText('目前列出 100 筆，可能還有更早的');
      await button(page, '載入更早的紀錄').click();
      await expect(found(page)).toHaveText('130 筆');
      await expect(table(page).getByRole('row')).toHaveCount(131);
      await expect(button(page, '載入更早的紀錄')).toHaveCount(0);
      await button(page, '重新整理').click();
      await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');
    });

    test(`the views and the conditions narrow the list, and it can be cleared (${size})`, async ({ page }) => {
      await openAudit(page);
      await button(page, '電腦操作').click();
      await expect(found(page)).toHaveText('23 筆');
      await expect(button(page, '電腦操作')).toHaveAttribute('aria-pressed', 'true');
      await expect(button(page, '事件：電腦操作')).toBeVisible();
      await button(page, '被擋下').click();
      await expect(found(page)).toHaveText('35 筆');
      await expect(button(page, '事件：不限')).toBeVisible();
      await expect(table(page).getByText('其他', { exact: true })).toHaveCount(0);

      await button(page, '誰：不限').click();
      await expect(page.getByRole('menuitemradio', { name: '不限', exact: true })).toBeChecked();
      await shot(page, '2-person');
      await page.getByRole('menuitemradio', { name: 'Bob', exact: true }).click();
      await expect(found(page)).toHaveText('12 筆');
      await expect(page.getByRole('menuitemradio')).toHaveCount(0);

      await button(page, '清除篩選').click();
      await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');
      await expect(button(page, '清除篩選')).toHaveCount(0);
      // Someone who left is not among the members, but is on the list.
      await button(page, '誰：不限').click();
      await page.getByRole('menuitemradio', { name: 'Dana（已離開）', exact: true }).click();
      await expect(found(page)).toHaveText('11 筆');
      // The person stays named when nothing is found.
      await button(page, '被擋下').click();
      await expect(found(page)).toHaveText('沒有符合條件的紀錄。');
      await expect(button(page, '誰：Dana（已離開）')).toBeVisible();
      await expect(table(page)).toHaveCount(0);
      expect(await fits(page)).toBe(true);
      expect(await refused(page)).toEqual([]);
    });

    test(`a tool and a time are asked for in a small window, which says what is wrong with them (${size})`, async ({ page }) => {
      await openAudit(page);
      await button(page, '工具：不限').click();
      const tool = page.getByRole('dialog', { name: '工具', exact: true });
      const name = tool.getByRole('textbox', { name: '完整的工具名稱' });
      await name.fill('刪除 檔案');
      await name.press('Enter');
      await expect(tool.getByRole('alert')).toHaveText('工具的名稱只有英文、數字、點、底線和減號，最多 128 個字。');
      await shot(page, '3-tool');
      await name.fill('files.delete');
      await name.press('Enter');
      await expect(tool).toHaveCount(0);
      await expect(found(page)).toHaveText('12 筆');
      await expect(button(page, '工具：files.delete')).toBeFocused();
      await button(page, '清除篩選').click();

      await button(page, '時間：不限').click();
      const time = page.getByRole('dialog', { name: '時間', exact: true });
      await time.getByLabel('從', { exact: true }).fill('2026-12-21T10:00');
      await time.getByLabel('早於', { exact: true }).fill('2026-12-20T10:00');
      await time.getByRole('button', { name: '套用', exact: true }).click();
      await expect(time.getByRole('alert')).toHaveText('「從」要早於「早於」的時間。');
      await shot(page, '4-time');
      expect(await fits(page)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(time).toHaveCount(0);
      await expect(button(page, '時間：不限')).toBeFocused();
      await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');

      await button(page, '時間：不限').click();
      await time.getByRole('button', { name: '最近 24 小時', exact: true }).click();
      await expect(found(page)).toHaveText('31 筆');
      await expect(time).toHaveCount(0);
      expect(await refused(page)).toEqual([]);
    });
  });
}
