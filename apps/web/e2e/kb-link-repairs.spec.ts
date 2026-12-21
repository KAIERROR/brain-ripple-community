import { expect, test } from '@playwright/test';
import type { Page, Route, TestInfo } from '@playwright/test';
import { kbApiPaths, kbLinkRepairList } from '@brain-ripple/contracts/kb';
import { rail } from './nav.ts';

// Every name here is FAKE. The server's answers are made here; what it tells whom is tested in the API.
const weekly = 'kbd_repairs_weekly';
const old = 'kbd_repairs_old';
const target = { id: 'kbd_repairs_target', path: '公告/假資料新名.md', title: '假資料新名' };
const row = { id: weekly, path: '業務/假資料週報.md', title: '假資料週報', archived: false, can_retry: true, rev: 4,
  seen_at: '2026-12-22T01:00:00.000Z', link_failed: true, index_failed: true,
  repairs: [{ status: 'retryable', target }, { status: 'manual', target: null }] };
const archived = { ...row, id: old, path: '業務/假資料舊檔.md', title: '假資料舊檔', archived: true, can_retry: false, index_failed: false };
const list = (docs: object[]) => kbLinkRepairList.parse({ items: [{ source_id: 'kbs_repairs', outdated: true,
  counts: { link: { documents: docs.length + 2, elsewhere: 2 } }, docs }] });

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
/** The states in the middle of a test, for a review, at the desktop width and at a phone's; nothing may stick out there. */
async function atBothWidths(page: Page, testInfo: TestInfo, name: string) {
  const desktop = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.screenshot({ path: testInfo.outputPath(name + '.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 1500 });
  const part = page.getByRole('region', { name: '連結與 AI 引用的整理狀態' });
  await expect.poll(() => part.evaluate(element => [...element.querySelectorAll('*')]
    .every(one => one.getBoundingClientRect().right <= window.innerWidth + 0.5)), 'nothing sticks out on a phone').toBe(true);
  await page.screenshot({ path: testInfo.outputPath(name + '-phone.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize(desktop);
}

test('documents a rename passed over: what is wrong, try again, and the list is what the server says afterwards',
  async ({ page }, testInfo) => {
    const sent: [string, unknown][] = [];
    let docs: object[] = [row, archived];
    await page.route('**' + kbApiPaths.linkRepairs, route => json(route, list(docs)));
    await page.route('**' + kbApiPaths.docLinksConfirm(weekly), route => {
      sent.push(['confirm', route.request().postDataJSON()]);
      return json(route, { error: { code: 'CONFLICT', message: '內容已變更，請重新看過再確認。', retryable: false } }, 409);
    });
    await page.route('**' + kbApiPaths.docLinksRetry(weekly), route => {
      sent.push(['retry', route.request().postDataJSON()]);
      docs = [archived];
      return json(route, { status: 'done', rev: 5, changed: true });
    });
    await page.goto('/?as=alice');
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    await expect(rail(page)).toBeVisible();
    await page.goto('/#/kb');
    const part = page.getByRole('region', { name: '連結與 AI 引用的整理狀態' });
    await expect(part).toContainText('連結要處理的文件：2 份，另有 2 份在你沒加入的頻道或專案');
    await expect(part.locator('.kb-doc-row')).toHaveCount(2);
    await expect(part.locator(`[data-doc="${old}"]`).getByRole('button')).toHaveCount(0);
    await atBothWidths(page, testInfo, 'repairs');

    await part.getByRole('button', { name: '內容沒錯，不用改：假資料週報' }).click();
    await expect(part.getByRole('alert')).toHaveText('「假資料週報」：內容已變更，請重新看過再確認。');
    await atBothWidths(page, testInfo, 'repairs-refused');

    await part.getByRole('button', { name: '重試連結：假資料週報' }).click();
    await expect(part.getByRole('status')).toHaveText('「假資料週報」：連結都更新好了。');
    await expect(part.getByRole('alert')).toHaveCount(0);
    await expect(part.locator('.kb-doc-row')).toHaveCount(1);
    expect(sent).toEqual([['confirm', { rev: 4, seen_at: '2026-12-22T01:00:00.000Z' }], ['retry', {}]]);
    await atBothWidths(page, testInfo, 'repairs-done');
  });

test('with nothing to put right the knowledge base has no such part', async ({ page }) => {
  await page.route('**' + kbApiPaths.linkRepairs, route => json(route, { items: [] }));
  await page.goto('/?as=alice');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  const answered = page.waitForResponse('**' + kbApiPaths.linkRepairs);
  await page.goto('/#/kb');
  await answered;
  await expect(page.getByRole('heading', { level: 1, name: '知識庫' })).toBeVisible();
  await expect(page.getByRole('region', { name: '連結與 AI 引用的整理狀態' })).toHaveCount(0);
});
