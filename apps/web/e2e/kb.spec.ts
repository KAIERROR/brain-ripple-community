import { expect, test } from '@playwright/test';
import { fromMore, rail } from './nav.ts';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import {
  aiExcludeApiPath, aiExcludeSettings, kbApiPaths, kbBridgePaths, kbClaimResponse, kbDocDetail, kbSearchResult, kbSourceRecord,
} from '@brain-ripple/contracts/kb';
import { readSynced } from './synced-read.ts';
import { saveFolder } from './kb-folder-preview.ts';

type Who = 'alice' | 'bob' | 'carol' | 'dave';
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: Who) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}

const vaultFor = (tag: string, word: string) => [
  { path: '公開/公告.md', content: `---\nclassification: 公開\n---\n\n# 公司公告 ${tag}\n\n${word} 歡迎。安裝見 [[內部/手冊#安裝]]，計畫見 [[專案/路線圖]]。\n` },
  { path: '內部/手冊.md', content: `---\nclassification: 內部\n---\n\n# 操作手冊 ${tag}\n\n## 安裝\n\n${word} 安裝同步程式。\n` },
  { path: '專案/路線圖.md', content: `---\nclassification: 機密\n---\n\n# 路線圖 ${tag}\n\n${word} 第二季計畫，依 [[內部/手冊#安裝]]。\n` },
];

async function openFolders(alice: Page, sourceId: string) {
  for (const folder of ['公開', '內部', '專案']) {
    expect(await saveFolder(alice, sourceId, { folder, kind: 'tenant', classification: null })).toBe(200);
  }
}

/** Alice (core) adds a source and syncs a fresh vault as her own Bridge would, then opens its folders (unless told not to). */
async function seed(alice: Page, open = true, extra: { path: string; content: string }[] = []) {
  const tag = crypto.randomUUID().slice(0, 6);
  const word = '知識' + tag;
  const vault = [...vaultFor(tag, word), ...extra];
  const paired = bridgePairResult.parse(await (await alice.request.post(bridgePaths.pair, { data: { device_name: 'e2e 知識同步 ' + tag } })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  expect((await alice.request.post(bridgePaths.heartbeat, { headers: bearer, data: { accounts: [], running_task_ids: [] } })).status()).toBe(200);
  const me = meView.parse(await readSynced(alice, '/api/me'));
  const created = await alice.request.post(kbApiPaths.sources, { data: {
    name: '公司知識庫 ' + tag, repo: 'belltech/e2e-vault-' + tag, sync_user_id: me.user_id,
  } });
  expect(created.status()).toBe(201);
  const source = kbSourceRecord.parse(await created.json());
  // 409: the background sweep already queued the first scheduled run for the new source; claim that one.
  expect([202, 409]).toContain((await alice.request.post(kbApiPaths.sourceSync(source.id))).status());
  const { job } = kbClaimResponse.parse(await (await alice.request.post(kbBridgePaths.claim, { headers: bearer, data: {} })).json());
  if (job?.source_id !== source.id) throw new Error('the sync run was not handed to Alice\'s Bridge');
  const head = 'a'.repeat(40);
  const changes = await alice.request.post(kbBridgePaths.changes(job.run_id), { headers: bearer, data: {
    head_commit: head, changes: vault.map(file => ({ op: 'upsert', ...file })),
  } });
  expect(changes.status()).toBe(200);
  expect((await alice.request.post(kbBridgePaths.complete(job.run_id), { headers: bearer, data: { status: 'succeeded', head_commit: head } })).status()).toBe(204);
  if (open) await openFolders(alice, source.id);
  return { bridgeId: paired.bridge.id, sourceId: source.id, tag, word };
}

async function search(page: Page, word: string, expected: number) {
  await fromMore(page, '知識庫');
  await page.getByRole('navigation', { name: '工作區' }).locator('.sidebar-nav').getByRole('button', { name: '知識庫', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜尋文字' }).fill(word);
  await page.getByRole('button', { name: '搜尋', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '「' + word + '」共' })).toHaveText(`「${word}」共 ${String(expected)} 筆`);
  const results = page.getByRole('region', { name: '搜尋結果' });
  await expect(results.locator('.kb-doc-row')).toHaveCount(expected);
  const api = kbSearchResult.parse(await (await page.request.get(kbApiPaths.search + '?q=' + encodeURIComponent(word))).json());
  expect(api.total).toBe(expected);
  return results;
}

test('資料夾設定前核心圈和內圈都搜到 0 筆，設定後兩人都搜得到機密文件，核心圈看得到來源', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { bridgeId, sourceId, tag, word } = await seed(alice, false);
  try {
    const bob = await signIn(browser, 'bob');
    // Until the folders are set up nobody finds a document, not even the core tier.
    await search(bob, word, 0);
    await search(alice, word, 0);
    await openFolders(alice, sourceId);
    // The same two pages: search() waits for the line to go from 0 to 3, so it never reads the results of the search before.
    for (const page of [alice, bob]) {
      const results = await search(page, word, 3);
      await expect(results.getByRole('link', { name: '路線圖 ' + tag, exact: true })).toHaveCount(1);
    }
    await alice.getByRole('searchbox', { name: '搜尋文字' }).fill('');
    await expect(alice.getByRole('region', { name: '來源' })).toContainText('belltech/e2e-vault-' + tag);
  } finally {
    await alice.request.delete(bridgePaths.pair + '/' + bridgeId);
  }
});

test('搜尋筆數只算讀得到的：外圈和更外圈搜不到機密文件，外圈的清單也沒有機密文件，也看不到來源', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { bridgeId, tag, word } = await seed(alice);
  try {
    // All three documents are there to be found.
    let results = await search(alice, word, 3);
    await expect(results.getByRole('link', { name: '路線圖 ' + tag, exact: true })).toHaveCount(1);

    const carol = await signIn(browser, 'carol');
    // The list comes before the search: the page has no results yet whose links could be taken for the list's.
    await fromMore(carol, '知識庫');
    await carol.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '知識庫', exact: true }).click();
    await expect(carol.getByRole('link', { name: '公司公告 ' + tag, exact: true })).toBeVisible();
    await expect(carol.getByRole('link', { name: '操作手冊 ' + tag, exact: true })).toBeVisible();
    await expect(carol.getByRole('link', { name: '路線圖 ' + tag, exact: true })).toHaveCount(0);
    await expect(carol.getByRole('region', { name: '來源' })).toHaveCount(0);
    results = await search(carol, word, 2);
    await expect(results.getByRole('link', { name: '路線圖 ' + tag, exact: true })).toHaveCount(0);

    results = await search(await signIn(browser, 'dave'), word, 1);
    for (const title of ['路線圖 ', '操作手冊 ']) {
      await expect(results.getByRole('link', { name: title + tag, exact: true })).toHaveCount(0);
    }
  } finally {
    await alice.request.delete(bridgePaths.pair + '/' + bridgeId);
  }
});

test('來源的常駐清單：等核心圈設定的資料夾、分享名稱對不到的文件、最近一次同步發現的新資料夾', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  // FAKE: a share name that matches nobody in the workspace.
  const stray = { path: '內部/分享.md', content: "---\nclassification: 內部\nshare:\n  - 'user:nobody@example.invalid'\n---\n\n# 分享測試\n" };
  const { bridgeId, sourceId, tag } = await seed(alice, false, [stray]);
  const openKnowledge = async () => {
    await fromMore(alice, '知識庫');
    await alice.getByRole('navigation', { name: '工作區' }).locator('.sidebar-nav').getByRole('button', { name: '知識庫', exact: true }).click();
  };
  try {
    await openKnowledge();
    const item = alice.getByRole('region', { name: '來源' }).locator('li').filter({ hasText: 'belltech/e2e-vault-' + tag });
    const findings = item.locator('.kb-sync-findings');
    await expect(findings).toContainText('最近一次同步：發現 3 個新資料夾');
    await expect(findings.getByRole('note')).toContainText(`3 個資料夾等${defaultTierLabels.core}設定：`);
    const shares = findings.locator('details');
    // The list of shares names documents: it leaves out those of a folder that waits.
    await expect(shares).toHaveCount(0);
    await openFolders(alice, sourceId);
    await alice.reload();
    await openKnowledge();
    await expect(shares.locator('summary')).toHaveText('1 份文件有分享名稱對不到（沒有分享給這些名稱）');
    await expect(findings.getByRole('note')).toHaveCount(0);
    await shares.locator('summary').click();
    await expect(shares.getByRole('listitem')).toContainText(['內部/分享.md：']);
    await expect(shares.getByRole('listitem')).toContainText(['nobody@example.invalid']);
    await expect(findings).not.toContainText('只列前');
    await item.screenshot({ path: test.info().outputPath('s6p-151-standing-lists.png') });
  } finally {
    await alice.request.delete(bridgePaths.pair + '/' + bridgeId);
  }
});

test('文件頁：讀不到的連結看起來跟不存在一樣，反向連結不洩漏，直接開網址顯示找不到', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { bridgeId, tag, word } = await seed(alice);
  try {
    const roadmap = kbSearchResult.parse(await (await alice.request.get(kbApiPaths.search + '?q=' + encodeURIComponent(word))).json())
      .items.find(hit => hit.doc.title === '路線圖 ' + tag);
    if (!roadmap) throw new Error('roadmap not indexed');
    const manual = kbSearchResult.parse(await (await alice.request.get(kbApiPaths.search + '?q=' + encodeURIComponent(word))).json())
      .items.find(hit => hit.doc.title === '操作手冊 ' + tag);
    if (!manual) throw new Error('manual not indexed');
    // The server works the links out a few seconds after the sync, and the page asks for them only once.
    await expect.poll(async () => kbDocDetail.parse(await (await alice.request.get(kbApiPaths.doc(manual.doc.id))).json()).backlinks.length,
      { timeout: 20_000 }).toBe(2);
    // Alice: the manual lists both documents that link to it.
    let results = await search(alice, word, 3);
    await results.getByRole('link', { name: '操作手冊 ' + tag }).click();
    const backlinks = alice.getByRole('region', { name: '反向連結' });
    await expect(backlinks.locator('.kb-doc-row')).toHaveCount(2);

    const carol = await signIn(browser, 'carol');
    results = await search(carol, word, 2);
    await results.getByRole('link', { name: '公司公告 ' + tag }).click();
    const doc = carol.getByRole('article', { name: '文件：公司公告 ' + tag });
    await expect(doc.getByRole('link', { name: '內部/手冊#安裝' })).toBeVisible();
    await expect(doc.locator('.kb-link.broken')).toHaveText('專案/路線圖');
    await expect(doc.locator('a[href*="' + roadmap.doc.id + '"]')).toHaveCount(0);
    await doc.getByRole('link', { name: '內部/手冊#安裝' }).click();
    await expect(carol.getByRole('heading', { name: '安裝', exact: true })).toBeInViewport();
    await expect(carol.getByRole('region', { name: '反向連結' }).locator('.kb-doc-row')).toHaveCount(1);
    await expect(carol.getByRole('region', { name: '反向連結' })).not.toContainText('路線圖');
    await carol.goto('/#/kb-doc/' + roadmap.doc.id);
    await expect(carol.getByRole('alert')).toHaveText('找不到這份文件，或你沒有權限閱讀。');
    await carol.goto('/#/kb-doc/kbd_never_existed');
    await expect(carol.getByRole('alert')).toHaveText('找不到這份文件，或你沒有權限閱讀。');
  } finally {
    await alice.request.delete(bridgePaths.pair + '/' + bridgeId);
  }
});

test('「AI 不讀」的文件：人照樣找得到、打得開，清單和文件頁都有標示，別的文件沒有', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const id = crypto.randomUUID().slice(0, 6);
  const quote = { path: `內部/報價-${id}.md`, content: `---\nclassification: 內部\n---\n\n# 報價 ${id}\n\n報價${id} 假資料。\n` };
  const { bridgeId, tag } = await seed(alice, true, [quote]);
  // The list belongs to the whole workspace: add this run's file only, and put back what was there.
  const before = aiExcludeSettings.parse(await (await alice.request.get(aiExcludeApiPath)).json()).patterns;
  const set = async (patterns: string[]) => {
    expect((await alice.request.put(aiExcludeApiPath, { data: { patterns } })).status()).toBe(200);
  };
  await set([...before, `*報價-${id}*`]);
  try {
    const results = await search(alice, '報價' + id, 1);
    await expect(results.getByText('AI 不讀', { exact: true })).toBeVisible();
    await alice.screenshot({ path: test.info().outputPath('ai-excluded-search.png') });
    await results.getByRole('link', { name: '報價 ' + id }).click();
    const doc = alice.getByRole('article', { name: '文件：報價 ' + id });
    await expect(doc.getByText(`報價${id} 假資料。`)).toBeVisible();
    await expect(doc.getByText('AI 不讀', { exact: true })).toBeVisible();
    await expect(doc.getByRole('note')).toHaveText('這份文件符合「AI 永遠不讀的檔案」規則，Agent 讀不到；你的權限不變。');
    await alice.screenshot({ path: test.info().outputPath('ai-excluded-doc.png') });
    await alice.setViewportSize({ width: 390, height: 844 });
    await expect(doc.getByRole('note')).toBeVisible();
    await alice.screenshot({ path: test.info().outputPath('ai-excluded-doc-phone.png') });
    await alice.setViewportSize({ width: 1280, height: 720 });
    await doc.getByRole('link', { name: '← 知識庫' }).click();
    const row = (name: string) => alice.locator('.kb-doc-row').filter({ has: alice.getByRole('link', { name, exact: true }) });
    await expect(row('報價 ' + id).getByText('AI 不讀', { exact: true })).toBeVisible();
    await expect(row('操作手冊 ' + tag)).toBeVisible();
    await expect(row('操作手冊 ' + tag).getByText('AI 不讀', { exact: true })).toHaveCount(0);
    await alice.getByRole('button', { name: '設定', exact: true }).click();
    const rules = alice.getByRole('region', { name: 'AI 永遠不讀的檔案' });
    await expect(rules).toContainText('這份清單只管 AI');
    await rules.screenshot({ path: test.info().outputPath('ai-excluded-settings.png') });
  } finally {
    await set(before);
    await alice.request.delete(bridgePaths.pair + '/' + bridgeId);
  }
});
