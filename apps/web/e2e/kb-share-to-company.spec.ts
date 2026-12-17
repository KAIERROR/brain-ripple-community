import { expect, test } from '@playwright/test';
import type { Locator, Page, Route, TestInfo } from '@playwright/test';
import { kbApiPaths, kbDocDetail, kbShareConflict, kbShareSpaceList, kbShareToCompanyResult } from '@brain-ripple/contracts/kb';

const docId = 'kbd_s5b201d_note';
const copyId = 'kbd_s5b201d_copy';
const publicSpace = 'ksp_' + 'a'.repeat(24);
const innerSpace = 'ksp_' + 'b'.repeat(24);
const detail = (copies: { doc_id: string; space_id: string; space: string; outdated: boolean }[] | undefined) =>
  kbDocDetail.parse({
    id: docId, source_id: 'kbs_s5b201d', space: '個人-alice', path: '個人-alice/週報.md', title: '假資料週報',
    data_level: 'internal', archived: false, commit: 'c'.repeat(40), updated_at: '2026-12-11T01:00:00.000Z',
    body: '假資料：本週進度。', headings: [], links: [], backlinks: [],
    web_url: 'https://github.com/belltech/kb-fake/blob/main/x.md', obsidian_url: 'obsidian://open?vault=kb-fake&file=x',
    ...(copies && { company_copies: copies }),
  });

async function signIn(page: Page) {
  await page.goto('/?as=alice');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
}

/** The states in the middle of a test, for a review; CI keeps the files in test-results/. */
const shot = (page: Page, testInfo: TestInfo, name: string) =>
  page.screenshot({ path: testInfo.outputPath(name + '.png'), fullPage: true, animations: 'disabled' });

/** How many lines the text of an element takes: a squeezed title or button breaks after every character. */
const lines = (target: Locator) => target.evaluate(element => {
  const text = document.createRange();
  text.selectNodeContents(element);
  return new Set([...text.getClientRects()].map(box => Math.round(box.top))).size;
});

/** Checks the title and takes a picture at the desktop width, then the same at a phone's width. */
async function atBothWidths(page: Page, testInfo: TestInfo, name: string) {
  const title = page.getByRole('heading', { level: 1, name: '假資料週報' });
  const desktop = page.viewportSize() ?? { width: 1280, height: 720 };
  await expect.poll(() => lines(title), 'the title stays on one line').toBe(1);
  await shot(page, testInfo, name);
  // Taller than a phone, so the bar at the bottom does not cover the middle of a full-page picture.
  await page.setViewportSize({ width: 390, height: 1300 });
  await expect.poll(() => lines(title), 'the title stays on one line on a phone').toBe(1);
  await shot(page, testInfo, name + '-phone');
  await page.setViewportSize(desktop);
}

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

test('share a personal document: choose a space, see the default level, confirm; an old copy shows the reminder',
  async ({ page }, testInfo) => {
    const shares: unknown[] = [];
    let copies = [{ doc_id: copyId, space_id: publicSpace, space: '公開', outdated: true }];
    await page.route('**' + kbApiPaths.doc(docId), route => json(route, detail(copies)));
    await page.route('**' + kbApiPaths.shareSpaces(docId), route => json(route, kbShareSpaceList.parse({ items: [
      { space_id: publicSpace, space: '公開', kind: 'tenant', levels: ['public', 'internal', 'confidential', 'secret'] },
      { space_id: innerSpace, space: '內部', kind: 'tenant', levels: ['internal', 'confidential'] },
    ] })));
    await page.route('**' + kbApiPaths.shareSuggestLevel(docId),
      route => json(route, { level: 'public', by: 'default', reason: 'no_ai' }));
    await page.route('**' + kbApiPaths.shareToCompany(docId), route => {
      shares.push(route.request().postDataJSON());
      copies = [...copies, { doc_id: 'kbd_s5b201d_copy2', space_id: innerSpace, space: '內部', outdated: false }];
      return json(route, kbShareToCompanyResult.parse({ copy_id: 'kbd_s5b201d_copy2', rev: 1, created: true,
        changed: true, space_id: innerSpace, data_level: 'confidential' }), 201);
    });
    await signIn(page);
    await page.goto('/#/kb-doc/' + docId);
    await expect(page.getByRole('heading', { name: '假資料週報' })).toBeVisible();
    const copiesBox = page.getByRole('region', { name: '公司那份' });
    await expect(copiesBox.getByRole('note')).toContainText('公司那份是舊的，要更新嗎？');
    const open = page.getByRole('button', { name: '分享到公司' });
    expect(await lines(open), 'the button stays on one line').toBe(1);
    await atBothWidths(page, testInfo, 'outdated-copy');

    await open.click();
    const form = page.getByRole('region', { name: '分享到公司' });
    await expect(form.getByText('已有一份（是舊的，這次會更新它）')).toBeVisible();
    await expect(form.getByRole('button', { name: '確認分享' })).toBeDisabled();
    await form.getByRole('radio', { name: /內部/ }).check();
    // The suggestion is a default (no AI) and below this space's floor: it starts at 內部 and says why.
    await expect(form.getByRole('note')).toHaveText('預設值：公開（還沒接上你的 AI，這不是 AI 的判斷）');
    await expect(form.getByText('這個空間最低是「內部」，所以從這裡開始。')).toBeVisible();
    const level = form.getByRole('combobox', { name: '副本的等級' });
    await expect(level).toHaveValue('internal');
    await expect(level.locator('option')).toHaveText(['內部', '機密']);
    await level.selectOption('confidential');
    expect(shares, 'nothing is sent before the person confirms').toEqual([]);
    await atBothWidths(page, testInfo, 'share-form');
    await form.getByRole('button', { name: '確認分享' }).click();

    await expect(page.getByRole('status').filter({ hasText: '已分享到「內部」' })).toContainText('等級：機密');
    expect(shares).toEqual([{ space_id: innerSpace, data_level: 'confidential' }]);
    await expect(copiesBox.getByRole('link', { name: '內部' })).toBeVisible();
    await expect(form).toHaveCount(0);
    await atBothWidths(page, testInfo, 'shared');
  });

test('a refused share says so without naming the rule; the update button opens the form on that space', async ({ page }) => {
  await page.route('**' + kbApiPaths.doc(docId), route =>
    json(route, detail([{ doc_id: copyId, space_id: publicSpace, space: '公開', outdated: true }])));
  await page.route('**' + kbApiPaths.shareSpaces(docId), route => json(route, { items: [
    { space_id: publicSpace, space: '公開', kind: 'tenant', levels: ['public', 'internal'] },
  ] }));
  await page.route('**' + kbApiPaths.shareSuggestLevel(docId),
    route => json(route, { level: 'internal', by: 'ai' }));
  await page.route('**' + kbApiPaths.shareToCompany(docId),
    route => json(route, { error: { code: 'FORBIDDEN' } }, 403));
  await signIn(page);
  await page.goto('/#/kb-doc/' + docId);
  await page.getByRole('region', { name: '公司那份' }).getByRole('button', { name: '更新' }).click();
  const form = page.getByRole('region', { name: '分享到公司' });
  await expect(form.getByRole('radio', { name: /公開/ })).toBeChecked();
  await expect(form.getByRole('note')).toHaveText('AI 建議：內部（只看了標題和前 2,000 字，請自己確認）');
  await form.getByRole('button', { name: '確認分享' }).click();
  await expect(form.getByRole('alert')).toHaveText('不能分享到這個空間或這個等級。請換一個空間或等級。');
});

test('a copy somebody edited: the question first; 「取消」 sends nothing more, 「仍要分享」 replaces only that version',
  async ({ page }, testInfo) => {
    const shares: unknown[] = [];
    await page.route('**' + kbApiPaths.doc(docId), route =>
      json(route, detail([{ doc_id: copyId, space_id: publicSpace, space: '公開', outdated: true }])));
    await page.route('**' + kbApiPaths.shareSpaces(docId), route => json(route, { items: [
      { space_id: publicSpace, space: '公開', kind: 'tenant', levels: ['public', 'internal'] },
    ] }));
    await page.route('**' + kbApiPaths.shareSuggestLevel(docId),
      route => json(route, { level: 'internal', by: 'default', reason: 'no_ai' }));
    await page.route('**' + kbApiPaths.shareToCompany(docId), route => {
      const sent = route.request().postDataJSON() as { force?: boolean };
      shares.push(sent);
      return sent.force
        ? json(route, kbShareToCompanyResult.parse({ copy_id: copyId, rev: 7, created: false, changed: true,
          space_id: publicSpace, data_level: 'internal' }))
        : json(route, kbShareConflict.parse({ error: { code: 'CONFLICT', message: '公司那份在你上次分享後有人改過。',
          retryable: false }, copy: { revision: 6, modified_at: '2026-12-13T02:05:00.000Z' } }), 409);
    });
    await signIn(page);
    await page.goto('/#/kb-doc/' + docId);
    const update = page.getByRole('region', { name: '公司那份' }).getByRole('button', { name: '更新' });
    const form = page.getByRole('region', { name: '分享到公司' });
    const question = form.getByRole('alert');
    const plain = { space_id: publicSpace, data_level: 'internal' };

    await update.click();
    await form.getByRole('button', { name: '確認分享' }).click();
    await expect(question).toContainText('公司那份在你上次分享後有人改過（最後修改：');
    await expect(question).toContainText('目前這版會留在版本紀錄，可以還原。');
    await atBothWidths(page, testInfo, 'edited-copy-question');
    await expect(form.getByRole('button', { name: '確認分享' })).toHaveCount(0);
    await question.getByRole('button', { name: '取消' }).click();
    await expect(form).toHaveCount(0);
    expect(shares).toEqual([plain]);

    // Opened again: an ordinary form, and the question comes back from the server.
    await update.click();
    await expect(question).toHaveCount(0);
    await form.getByRole('button', { name: '確認分享' }).click();
    await question.getByRole('button', { name: '仍要分享' }).click();
    await expect(page.getByRole('status').filter({ hasText: '已分享到「公開」' })).toContainText('等級：內部');
    expect(shares).toEqual([plain, plain, { ...plain, expected_revision: 6, force: true }]);
  });

test('a document one may not share has no share button (no company_copies in the detail)', async ({ page }, testInfo) => {
  await page.route('**' + kbApiPaths.doc(docId), route => json(route, detail(undefined)));
  await signIn(page);
  await page.goto('/#/kb-doc/' + docId);
  await expect(page.getByRole('heading', { name: '假資料週報' })).toBeVisible();
  await expect(page.getByRole('button', { name: '分享到公司' })).toHaveCount(0);
  await atBothWidths(page, testInfo, 'no-share');
});
