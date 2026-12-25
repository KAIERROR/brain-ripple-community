import { expect, test } from '@playwright/test';
import type { Locator, Page, Route, TestInfo } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import {
  kbApiPaths, kbDocDetail, kbDocSaved, kbLimitMessages, kbRevision, kbRevisionList, kbShareLevelSuggestion, kbShareSpaceList,
  kbShareToCompanyResult, kbSourceList, kbSyncRun, kbTree,
} from '@brain-ripple/contracts/kb';
import type { KbSource } from '@brain-ripple/contracts/kb';
import { fromMore, sidebar, signInHere } from './nav.ts';

const docId = 'kbd_e2e_limits';
const sourceId = 'kbs_e2e_limits';
const publicSpace = 'ksp_' + 'a'.repeat(24);
const innerSpace = 'ksp_' + 'b'.repeat(24);
const at = '2026-12-11T01:00:00.000Z';
const summary = {
  id: docId, source_id: sourceId, space: '個人-alice', path: '個人-alice/週報.md', title: '假資料週報',
  data_level: 'internal', archived: false, commit: 'c'.repeat(40), updated_at: at,
} as const;
const detail = kbDocDetail.parse({
  ...summary, body: '假資料：目前的進度。', headings: [], links: [], backlinks: [],
  web_url: 'https://github.com/belltech/kb-fake/blob/main/x.md', obsidian_url: 'obsidian://open?vault=kb-fake&file=x',
});

/** Every way the server refuses to store one more version, and what the person reads. */
const refusals = [
  { name: 'member-limit', status: 422, code: 'UPLOAD_LIMIT_MEMBER', message: kbLimitMessages.UPLOAD_LIMIT_MEMBER,
    shown: kbLimitMessages.UPLOAD_LIMIT_MEMBER },
  { name: 'workspace-full', status: 422, code: 'UPLOAD_LIMIT_WORKSPACE', message: kbLimitMessages.UPLOAD_LIMIT_WORKSPACE,
    shown: kbLimitMessages.UPLOAD_LIMIT_WORKSPACE },
  // The page has its own words for too many requests, the same everywhere.
  { name: 'too-often', status: 429, code: 'RATE_LIMITED', message: '文件改得太頻繁，這次沒有存，請稍後再試。',
    shown: '操作太頻繁，2 秒後可以再送。' },
];

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const refuse = (route: Route, { status, code, message }: typeof refusals[number]) =>
  json(route, { error: { code, message, retryable: status === 429 } }, status);

const desktop = { width: 1280, height: 1000 };
// Taller than a phone, so the bar at the bottom does not cover the middle of the picture.
const phone = { width: 390, height: 1300 };

/** Checks and takes a picture at the desktop width, then the same at a phone's width. CI keeps the files in test-results/. */
async function atBothWidths(page: Page, testInfo: TestInfo, name: string, reason: Locator, check: () => Promise<void>) {
  for (const [size, suffix] of [[desktop, ''], [phone, '-phone']] as const) {
    await page.setViewportSize(size);
    await reason.scrollIntoViewIfNeeded();
    await expect(reason).toBeInViewport();
    await expect.poll(() => reason.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= window.innerWidth && element.scrollWidth <= element.clientWidth;
    }), 'the whole reason fits the width of the page').toBe(true);
    await check();
    await page.screenshot({ path: testInfo.outputPath(name + suffix + '.png'), fullPage: true, animations: 'disabled' });
  }
  await page.setViewportSize(desktop);
}

async function open(page: Page) {
  await page.setViewportSize(desktop);
  await page.goto('/?as=alice');
  await signInHere(page);
}

test('a refused restore says why, and the version to restore stays on the screen until it goes through', async ({ page }, testInfo) => {
  const versions = [
    { rev: 2, origin: 'edit', title: summary.title, author_id: 'usr_e2e_fake', author_name: null, authored_at: at, commit: null },
    { rev: 1, origin: 'import', title: summary.title, author_id: null, author_name: '王小明', authored_at: at, commit: 'a'.repeat(40) },
  ];
  const asked: unknown[] = [];
  let answer: typeof refusals[number] | undefined;
  await page.route('**' + kbApiPaths.doc(docId), route => json(route, { ...detail, rev: 2, editable: true }));
  await page.route('**' + kbApiPaths.docRevisions(docId), route => json(route, kbRevisionList.parse({ items: versions })));
  await page.route('**' + kbApiPaths.docRevision(docId, 1), route =>
    json(route, kbRevision.parse({ ...versions[1], path: summary.path, body: '假資料：要救回來的舊內容。' })));
  await page.route('**' + kbApiPaths.docRestore(docId), route => {
    asked.push(route.request().postDataJSON());
    return answer ? refuse(route, answer) : json(route, kbDocSaved.parse({ rev: 3, changed: true }));
  });
  await open(page);
  await page.goto('/#/kb-doc/' + docId);
  const panel = page.getByRole('region', { name: '版本紀錄' });
  await panel.getByRole('button', { name: '第 1 版' }).click();
  const compare = panel.getByLabel('第 1 版和目前版本對照');
  await compare.getByRole('button', { name: '還原成第 1 版' }).click();
  const confirm = compare.getByRole('button', { name: '確定還原' });
  for (const refusal of refusals) {
    answer = refusal;
    await confirm.click();
    const reason = panel.getByRole('alert');
    await expect(reason).toHaveText(refusal.shown);
    await atBothWidths(page, testInfo, 'restore-' + refusal.name, reason, async () => {
      await expect(compare.locator('pre')).toHaveText(['假資料：要救回來的舊內容。', '假資料：目前的進度。']);
      await expect(confirm).toBeEnabled();
      await expect(panel.getByRole('listitem')).toHaveCount(2);
    });
  }
  // With room again, the same button finishes it: nothing had to be opened or chosen a second time.
  answer = undefined;
  await confirm.click();
  await expect(compare).toHaveCount(0);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(asked).toEqual([...refusals, 'the last one'].map(() => ({ rev: 1, base_rev: 2 })));
});

test('a refused share says why, and the chosen space and level stay until it goes through', async ({ page }, testInfo) => {
  const asked: unknown[] = [];
  let answer: typeof refusals[number] | undefined;
  await page.route('**' + kbApiPaths.doc(docId), route => json(route, { ...detail, company_copies: [] }));
  await page.route('**' + kbApiPaths.shareSpaces(docId), route => json(route, kbShareSpaceList.parse({ items: [
    { space_id: publicSpace, space: '公開', kind: 'tenant', levels: ['public', 'internal'] },
    { space_id: innerSpace, space: '內部', kind: 'tenant', levels: ['internal', 'confidential'] },
  ] })));
  await page.route('**' + kbApiPaths.shareSuggestLevel(docId), route =>
    json(route, kbShareLevelSuggestion.parse({ level: 'internal', by: 'default', reason: 'no_ai' })));
  await page.route('**' + kbApiPaths.shareToCompany(docId), route => {
    asked.push(route.request().postDataJSON());
    return answer ? refuse(route, answer) : json(route, kbShareToCompanyResult.parse({ copy_id: 'kbd_e2e_limits_copy', rev: 1,
      created: true, changed: true, space_id: innerSpace, data_level: 'confidential' }), 201);
  });
  await open(page);
  await page.goto('/#/kb-doc/' + docId);
  await page.getByRole('button', { name: '分享到公司' }).click();
  const form = page.getByRole('region', { name: '分享到公司' });
  // Neither is what the form starts with, so a form that started over would show.
  await form.getByRole('radio', { name: /內部/ }).check();
  await form.getByRole('combobox', { name: '副本的等級' }).selectOption('confidential');
  const confirm = form.getByRole('button', { name: '確認分享' });
  for (const refusal of refusals) {
    answer = refusal;
    await confirm.click();
    const reason = form.getByRole('alert');
    await expect(reason).toHaveText(refusal.shown);
    await atBothWidths(page, testInfo, 'share-' + refusal.name, reason, async () => {
      await expect(form.getByRole('radio', { name: /內部/ })).toBeChecked();
      await expect(form.getByRole('combobox', { name: '副本的等級' })).toHaveValue('confidential');
      await expect(confirm).toBeEnabled();
      await expect(page.getByRole('article')).toContainText('假資料：目前的進度。');
    });
  }
  answer = undefined;
  await confirm.click();
  await expect(page.getByRole('status').filter({ hasText: '已分享到「內部」' })).toContainText('等級：機密');
  expect(asked).toEqual([...refusals, 'the last one'].map(() => ({ space_id: innerSpace, data_level: 'confidential' })));
});

test('a sync or an import without room says so on 「來源」, and the documents already there stay', async ({ page }, testInfo) => {
  const full = '工作區的空間已滿，這次的內容都沒有存進來。請先刪除不需要的附檔，或聯絡管理員，再同步一次';
  await open(page);
  const me = meView.parse(await (await page.request.get('/api/me')).json());
  const source = (id: string, name: string, more: Partial<KbSource>) => ({
    id, name, repo: 'belltech/e2e-fake-vault', branch: 'main', sync_user_id: me.user_id, interval_minutes: 60, status: 'idle',
    head_commit: 'a'.repeat(40), last_synced_at: at, last_error: null, web_url: 'https://github.com/belltech/e2e-fake-vault',
    created_at: at, canonical: 'github', imported_at: null, imported_commit: null, import_error: null, ...more,
  });
  const imported = sourceId + '_import';
  let synced = false;
  await page.route(url => url.pathname === kbApiPaths.sources, route => json(route, kbSourceList.parse({ items: [
    source(sourceId, '範例筆記', synced ? { status: 'failed', last_error: 'workspace_full' } : {}),
    // A later sync went through; the import is still to be done.
    source(imported, '範例筆記（匯入沒有完成）', { import_error: 'workspace_full' }),
  ] })));
  await page.route(url => url.pathname === kbApiPaths.tree, route => json(route, kbTree.parse({ items: [
    { source_id: sourceId, space: summary.space, docs: [summary] },
  ] })));
  for (const id of [sourceId, imported]) {
    await page.route('**' + kbApiPaths.sourceRuns(id), route => json(route, { items: [] }));
  }
  await page.route('**' + kbApiPaths.sourceSync(sourceId), route => {
    synced = true;
    return json(route, kbSyncRun.parse({ id: 'kbr_e2e_limits', source_id: sourceId, trigger: 'manual', status: 'queued',
      base_commit: null, head_commit: null, upserted: 0, deleted: 0, renamed: 0, error_kind: null, created_at: at,
      finished_at: null }), 202);
  });
  await fromMore(page, '知識庫');
  await sidebar(page).locator('.sidebar-nav').getByRole('button', { name: '知識庫', exact: true }).click();
  const row = page.locator(`[data-source="${sourceId}"]`);
  const again = row.getByRole('button', { name: '立即同步' });
  await expect(row).toContainText('已同步');
  await again.click();
  const reason = row.getByText('同步失敗（' + full + '）');
  await expect(reason).toBeVisible();
  const importReason = page.locator(`[data-source="${imported}"] [data-import-error]`);
  await expect(importReason).toHaveText('上次匯入沒有完成：' + full);
  await atBothWidths(page, testInfo, 'sync-workspace-full', reason, async () => {
    await expect(importReason).toBeVisible();
    await expect(page.getByRole('region', { name: '空間：' + summary.space })).toContainText(summary.title);
    await expect(again).toBeEnabled();
  });
});
