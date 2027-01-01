import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { kbApiPaths, kbBridgePaths, kbClaimResponse, kbDocDetail, kbSourceRecord, kbTree } from '@brain-ripple/contracts/kb';
import { readSynced } from './synced-read.ts';
import { saveFolder } from './kb-folder-preview.ts';
import { rail } from './nav.ts';

type Who = 'alice' | 'bob' | 'dave';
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

const files = (tag: string, step: string) => [
  { path: '公開/公告.md', content: `---\nclassification: 公開\n---\n\n# 公告 ${tag}\n\n假資料：公告${step}。\n` },
  { path: '內部/手冊.md', content: `---\nclassification: 內部\n---\n\n# 手冊 ${tag}\n\n假資料：手冊${step}。\n` },
];

/** One Bridge run: claim → changes → complete. */
async function runOnce(alice: Page, bearer: Record<string, string>, sourceId: string, step: string, tag: string, head: string) {
  const { job } = kbClaimResponse.parse(await (await alice.request.post(kbBridgePaths.claim, { headers: bearer, data: {} })).json());
  if (job?.source_id !== sourceId) throw new Error('the run was not handed to Alice\'s Bridge');
  const changes = await alice.request.post(kbBridgePaths.changes(job.run_id), { headers: bearer, data: {
    head_commit: head,
    changes: files(tag, step).map(file => ({ op: 'upsert', ...file, author: '王小明', authored_at: '2026-11-02T09:30:00+08:00' })),
  } });
  expect(changes.status()).toBe(200);
  expect((await alice.request.post(kbBridgePaths.complete(job.run_id), { headers: bearer,
    data: { status: 'succeeded', head_commit: head } })).status()).toBe(204);
  return job;
}

test('版本紀錄：匯入後可對照舊版並還原成新的一版，訪客只能看', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const tag = crypto.randomUUID().slice(0, 6);
  const paired = bridgePairResult.parse(await (await alice.request.post(bridgePaths.pair, { data: { device_name: 'e2e 版本 ' + tag } })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  try {
    expect((await alice.request.post(bridgePaths.heartbeat, { headers: bearer, data: { accounts: [], running_task_ids: [] } })).status()).toBe(200);
    const me = meView.parse(await readSynced(alice, '/api/me'));
    const created = await alice.request.post(kbApiPaths.sources, { data: {
      name: '版本測試 ' + tag, repo: 'belltech/e2e-versions-' + tag, sync_user_id: me.user_id,
    } });
    expect(created.status()).toBe(201);
    const source = kbSourceRecord.parse(await created.json());
    expect([202, 409]).toContain((await alice.request.post(kbApiPaths.sourceSync(source.id))).status());
    await runOnce(alice, bearer, source.id, '第一版', tag, 'a'.repeat(40));
    for (const [folder, classification] of [['公開', 'public'], ['內部', 'internal']] as const) {
      expect(await saveFolder(alice, source.id, { folder, kind: 'tenant', classification })).toBe(200);
    }
    expect((await alice.request.post(kbApiPaths.sourceImport(source.id))).status()).toBe(202);
    const job = await runOnce(alice, bearer, source.id, '第二版', tag, 'b'.repeat(40));
    expect(job.import).toBe(true);

    // Bob (inner) saves a third text through the API (the editor comes next), then restores version 1 on the page.
    const bob = await signIn(browser, 'bob');
    const tree = kbTree.parse(await (await bob.request.get(kbApiPaths.tree + '?source_id=' + source.id)).json());
    const handbook = tree.items.flatMap(item => item.docs).find(doc => doc.path === '內部/手冊.md');
    if (!handbook) throw new Error('Bob cannot see the handbook');
    const before = kbDocDetail.parse(await (await bob.request.get(kbApiPaths.doc(handbook.id))).json());
    expect(before.rev).toBe(2);
    expect(before.editable).toBe(true);
    expect((await bob.request.put(kbApiPaths.docBody(handbook.id), { data: { body: `# 手冊 ${tag}\n\n假資料：手冊第三版。\n`,
      base_rev: 2 } })).status()).toBe(200);
    await bob.goto('/#/kb-doc/' + encodeURIComponent(handbook.id));
    const versions = bob.getByRole('region', { name: '版本紀錄' });
    await expect(versions.getByRole('listitem')).toHaveCount(3);
    await expect(versions.getByRole('listitem').first()).toContainText('第 3 版（目前） · 編輯');
    await expect(versions.getByRole('listitem').nth(1)).toContainText('匯入 · 王小明');
    await expect(versions.getByRole('listitem').nth(2)).toContainText('GitHub 同步 · 王小明');
    await versions.getByRole('button', { name: '第 1 版' }).click();
    const compare = versions.getByLabel('第 1 版和目前版本對照');
    await expect(compare).toContainText('假資料：手冊第一版。');
    await expect(compare).toContainText('假資料：手冊第三版。');
    // One press: the line beside it says that nothing is lost.
    await expect(compare).toContainText('還原會新增一版，舊版本都會保留。');
    await compare.getByRole('button', { name: '還原成第 1 版' }).click();
    await expect(bob.getByRole('article')).toContainText('假資料：手冊第一版。');
    await expect(versions.getByRole('listitem')).toHaveCount(4);
    await expect(versions.getByRole('listitem').first()).toContainText('第 4 版（目前） · 還原');

    // Dave (guest) reads 公開 and its versions, but has no restore and sees 唯讀.
    const dave = await signIn(browser, 'dave');
    const daveTree = kbTree.parse(await (await dave.request.get(kbApiPaths.tree + '?source_id=' + source.id)).json());
    const notice = daveTree.items.flatMap(item => item.docs).find(doc => doc.path === '公開/公告.md');
    if (!notice) throw new Error('Dave cannot see the notice');
    await dave.goto('/#/kb-doc/' + encodeURIComponent(notice.id));
    await expect(dave.getByText('唯讀')).toBeVisible();
    const daveVersions = dave.getByRole('region', { name: '版本紀錄' });
    await daveVersions.getByRole('button', { name: '第 1 版' }).click();
    await expect(daveVersions.getByLabel('第 1 版和目前版本對照')).toContainText('假資料：公告第一版。');
    await expect(daveVersions.getByRole('button', { name: /還原成/ })).toHaveCount(0);
    expect((await dave.request.post(kbApiPaths.docRestore(notice.id), { data: { rev: 1, base_rev: 2 } })).status()).toBe(403);
  } finally {
    await alice.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  }
});
