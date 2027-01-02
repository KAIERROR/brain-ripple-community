import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { auditRecordApiPaths } from '@brain-ripple/contracts/audit-records';

import { signInHere } from './nav.ts';
import { picture } from './picture.ts';

const mockUrl = () => String((test.info().config.metadata as Record<string, unknown>)['mockUrl']);

/**
 * Opens an address of the preview with fake data; what the page's policy refuses is kept in `refused`. Signing in happens
 * on the main page.
 */
async function openMock(page: Page, address: string) {
  await page.addInitScript(() => {
    const kept: string[] = [];
    (window as { refused?: string[] }).refused = kept;
    document.addEventListener('securitypolicyviolation', event => { kept.push(event.effectiveDirective); });
  });
  await page.goto('/');
  await signInHere(page);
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
      await button(page, '打開稽核紀錄').scrollIntoViewIfNeeded();
      await shot(page, '0-card');
      await button(page, '打開稽核紀錄').click();
      await expect(page).toHaveURL(/#\/audit$/);
      await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');
      await expect(table(page).getByRole('columnheader')).toHaveText(size === 'desktop' ? ['時間', '誰', '做了什麼', 'Agent', '結果'] : ['時間', '做了什麼']);

      const denied = record(page, 3);
      for (const words of ['沒有權限，被擋下', '頻道檔案：att_mock_7']) {
        await expect(denied.getByText(words, { exact: true }).filter({ visible: true })).toHaveCount(1);
      }
      await expect(denied.getByText(size === 'desktop' ? 'Bob' : '誰：Bob', { exact: true }).filter({ visible: true })).toHaveCount(1);
      await expect(record(page, 7).getByText('一次工具呼叫作廢，沒有執行', { exact: true }).filter({ visible: true })).toHaveCount(1);
      // The admin need not be in a channel to read that somebody was added to it.
      for (const words of ['頻道：查不到名稱的頻道', '相關的人：Carol']) await expect(record(page, 8).getByText(words, { exact: true })).toBeVisible();
      const ofAgent = record(page, 13);
      for (const words of ['Agent 想備更改成員的卡，沒有備成', size === 'desktop' ? '我的幕僚' : 'Agent：我的幕僚', '原因：這次工作已經準備過一張']) {
        await expect(ofAgent.getByText(words, { exact: true }).filter({ visible: true })).toHaveCount(1);
      }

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
      await expect(found(page)).toHaveText('20 筆');
      await expect(button(page, '電腦操作')).toHaveAttribute('aria-pressed', 'true');
      await expect(button(page, '事件：電腦操作')).toBeVisible();
      await button(page, '被擋下').click();
      await expect(found(page)).toHaveText('50 筆');
      await expect(button(page, '事件：不限')).toBeVisible();
      await expect(table(page).getByText('其他', { exact: true })).toHaveCount(0);

      await button(page, '誰：不限').click();
      await expect(page.getByRole('menuitemradio', { name: '不限', exact: true })).toBeChecked();
      await shot(page, '2-person');
      await page.getByRole('menuitemradio', { name: 'Bob', exact: true }).click();
      await expect(found(page)).toHaveText('10 筆');
      await expect(page.getByRole('menuitemradio')).toHaveCount(0);

      await button(page, '清除篩選').click();
      await expect(found(page)).toHaveText('目前列出 50 筆，可能還有更早的');
      await expect(button(page, '清除篩選')).toHaveCount(0);
      // Someone who left is not among the members, but is on the list.
      await button(page, '誰：不限').click();
      await page.getByRole('menuitemradio', { name: 'Dana（已離開）', exact: true }).click();
      await expect(found(page)).toHaveText('10 筆');
      // The person stays named when nothing is found.
      await button(page, '被擋下').click();
      await expect(found(page)).toHaveText('沒有符合條件的紀錄。');
      await expect(button(page, '誰：Dana（已離開）')).toBeVisible();
      await expect(table(page)).toHaveCount(0);
      expect(await fits(page)).toBe(true);
      await shot(page, '4-empty');
      expect(await refused(page)).toEqual([]);
    });

    test(`a time is asked for in a small window, which says what is wrong with it (${size})`, async ({ page }) => {
      await openAudit(page);
      await button(page, '時間：不限').click();
      const time = page.getByRole('dialog', { name: '時間', exact: true });
      await time.getByLabel('從', { exact: true }).fill('2026-12-21T10:00');
      await time.getByLabel('早於', { exact: true }).fill('2026-12-20T10:00');
      // Pressed where it stands, without scrolling the page: the picture has to show the whole window.
      await time.getByRole('button', { name: '套用', exact: true }).click({ scroll: 'none' });
      await expect(time.getByRole('alert')).toHaveText('「從」要早於「早於」的時間。');
      await picture(page, `3-time-${size}`, [time]);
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

    test(`the primary admin reads why a web search was stopped (${size})`, async ({ page }) => {
      await page.goto('/?as=alice');
      await signInHere(page);
      await page.route(url => url.pathname === auditRecordApiPaths.list, route => route.fulfill({ json: {
        items: [{
          id: 'aud_fake_search', recorded_at: '2026-12-24T00:07:31.000Z', action: 'task.external_service_refused',
          actor_id: null, object: { kind: 'task', id: 'tsk_fake_search' }, agent_id: null, conversation_id: null,
          result: 'blocked', reason: 'secret', details: { service: 'web_search' },
        }],
        people: [], agents: [], next_cursor: null, scan_stopped: false,
      } }));
      await page.goto('/#/audit');
      const search = record(page, 1);
      await expect(search.getByText('Agent 的網頁搜尋被擋下', { exact: true })).toBeVisible();
      await expect(search.getByText('原因：搜尋字含有像密碼或金鑰的內容', { exact: true }).filter({ visible: true })).toHaveCount(1);
      await expect(search.getByText('secret', { exact: true })).toHaveCount(0);
      await search.scrollIntoViewIfNeeded();
      expect(await fits(page)).toBe(true);
      await picture(page, `web-search-refusal-${size}`, [search]);
    });

    test(`the page says that it is reading, and then that the records cannot be read (${size})`, async ({ page }) => {
      await page.goto('/?as=alice');
      await signInHere(page);
      let answer = () => { /* set below */ };
      const held = new Promise<void>(resolve => { answer = resolve; });
      await page.route(url => url.pathname === auditRecordApiPaths.list, async route => {
        await held;
        await route.fulfill({ status: 500, json: {} });
      });
      await page.goto('/#/audit');
      await expect(found(page)).toHaveText('正在讀稽核紀錄…');
      expect(await fits(page)).toBe(true);
      await shot(page, '5-reading');

      answer();
      const problem = page.locator('section.content').getByRole('alert');
      await expect(problem).toContainText('讀不到稽核紀錄，請再試一次。');
      await expect(problem.getByRole('button', { name: '再試一次', exact: true })).toBeVisible();
      await expect(found(page)).toHaveText('');
      await expect(table(page)).toHaveCount(0);
      expect(await fits(page)).toBe(true);
      await shot(page, '6-error');
    });
  });
}
