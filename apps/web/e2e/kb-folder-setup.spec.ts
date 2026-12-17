import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { kbApiPaths, kbBridgePaths, kbClaimResponse, kbSourceRecord, kbSpaceList } from '@brain-ripple/contracts/kb';
import { memberApiPaths, memberTierList } from '@brain-ripple/contracts/members';
import { orgUnitDetail, orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import { fromMore, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

async function signIn(browser: Browser, who: 'alice' | 'bob') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

/** Alice adds a source and her own Bridge syncs three folders into it; none is set yet. */
async function seed(alice: Page) {
  const tag = crypto.randomUUID().slice(0, 6);
  const paired = bridgePairResult.parse(await (await alice.request.post(bridgePaths.pair, { data: { device_name: 'e2e 資料夾設定 ' + tag } })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  expect((await alice.request.post(bridgePaths.heartbeat, { headers: bearer, data: { accounts: [], running_task_ids: [] } })).status()).toBe(200);
  const me = meView.parse(await readSynced(alice, '/api/me'));
  const created = await alice.request.post(kbApiPaths.sources, { data: {
    name: '資料夾設定 ' + tag, repo: 'belltech/e2e-setup-' + tag, sync_user_id: me.user_id,
  } });
  expect(created.status()).toBe(201);
  const source = kbSourceRecord.parse(await created.json());
  // 409: the background sweep already queued the first scheduled run for the new source; claim that one.
  expect([202, 409]).toContain((await alice.request.post(kbApiPaths.sourceSync(source.id))).status());
  const { job } = kbClaimResponse.parse(await (await alice.request.post(kbBridgePaths.claim, { headers: bearer, data: {} })).json());
  if (job?.source_id !== source.id) throw new Error('the sync run was not handed to Alice\'s Bridge');
  const head = 'b'.repeat(40);
  const changes = ['營運', 'Alice的筆記', '合約'].map(folder => ({
    op: 'upsert', path: `${folder}/薪資明細${tag}.md`, content: `# 薪資明細 ${tag}\n\n假資料。\n`,
  }));
  expect((await alice.request.post(kbBridgePaths.changes(job.run_id), { headers: bearer, data: { head_commit: head, changes } })).status()).toBe(200);
  expect((await alice.request.post(kbBridgePaths.complete(job.run_id), { headers: bearer, data: { status: 'succeeded', head_commit: head } })).status()).toBe(204);
  const spaces = async () => kbSpaceList.parse(await (await alice.request.get(kbApiPaths.sourceSpaces(source.id))).json()).items;
  return { tag, me: me.user_id, sourceId: source.id, spaces,
    cleanup: () => alice.request.delete(bridgePaths.pair + '/' + paired.bridge.id) };
}

/** FAKE: which folders look personal, and whose name each one points at. Everything else comes from the server. */
async function withFacts(page: Page, sourceId: string, personal: Record<string, string | null>) {
  await page.route('**' + kbApiPaths.sourceSpaces(sourceId), async route => {
    const response = await route.fetch();
    const { items } = kbSpaceList.parse(await response.json());
    await route.fulfill({ response, json: { items: items.map(space => ({ ...space,
      looks_personal: space.folder in personal, suggested_owner_id: personal[space.folder] ?? null })) } });
  });
}

async function openFolders(page: Page, tag: string) {
  await fromMore(page, '知識庫');
  await sidebar(page).getByRole('button', { name: '知識庫', exact: true }).click();
  return page.getByRole('region', { name: '來源' }).locator('li').filter({ hasText: 'belltech/e2e-setup-' + tag })
    .getByRole('region', { name: '等設定的資料夾' });
}

test('核心圈在來源設定新資料夾：看不到檔名，設好就解鎖；一般成員沒有這一區', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, spaces, cleanup } = await seed(alice);
  try {
    const folders = await openFolders(alice, tag);
    await expect(folders.locator('.kb-setup-row')).toHaveCount(3);
    await expect(folders.locator('.kb-setup-row', { hasText: '1 份文件' })).toHaveCount(3);
    // Only the folder named after a member looks personal.
    await expect(folders.locator('.kb-setup-row', { hasText: '疑似個人' })).toHaveText([/^Alice的筆記/]);
    await expect(folders).not.toContainText('薪資明細');
    await folders.screenshot({ path: test.info().outputPath('folder-setup-waiting.png') });

    await folders.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：營運' });
    const save = form.getByRole('button', { name: '儲存設定' });
    for (const kind of ['個人空間', '頻道', '專案', '全公司']) await expect(form.getByRole('radio', { name: kind })).not.toBeChecked();
    await expect(save).toBeDisabled();
    await form.getByRole('radio', { name: '全公司' }).check();
    await expect(save).toBeDisabled();
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    await expect(form.getByRole('note')).toContainText('設好後全公司的人就讀得到');
    await folders.screenshot({ path: test.info().outputPath('folder-setup-form.png') });
    const desktop = alice.viewportSize();
    await alice.setViewportSize({ width: 390, height: 844 });
    await save.scrollIntoViewIfNeeded();
    expect(await folders.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    // The whole row fits, 「立即同步」 beside the folders included.
    const row = folders.locator('xpath=ancestor::li');
    expect(await row.evaluate(element => [element, ...element.querySelectorAll('button')]
      .every(item => item.getBoundingClientRect().right <= window.innerWidth))).toBe(true);
    await alice.screenshot({ path: test.info().outputPath('folder-setup-form-phone.png') });
    if (desktop) await alice.setViewportSize(desktop);
    await save.click();
    await expect(folders.getByRole('status')).toHaveText('已設定「營運」。');
    await expect(folders.locator('.kb-setup-row')).toHaveCount(2);
    expect((await spaces()).find(space => space.folder === '營運')).toMatchObject({ kind: 'tenant', classification: 'internal', awaiting_setup: false });

    const bob = await signIn(browser, 'bob');
    await fromMore(bob, '知識庫');
    await sidebar(bob).getByRole('button', { name: '知識庫', exact: true }).click();
    await expect(bob.getByRole('link', { name: '薪資明細 ' + tag, exact: true })).toHaveCount(1);
    await expect(bob.getByRole('region', { name: '來源' })).toHaveCount(0);
    await expect(bob.getByRole('region', { name: '等設定的資料夾' })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('設給專案：等級不能高過專案；專案有了知識資料夾，下一個資料夾就選不到它', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, spaces, cleanup } = await seed(alice);
  const project = '資料夾專案 ' + tag;
  try {
    const created = await alice.request.post(orgUnitRoutes.list, {
      headers: { origin: new URL(alice.url()).origin }, data: { kind: 'project', name: project, data_level: 'internal' },
    });
    expect(created.status()).toBe(201);
    const { id } = orgUnitDetail.parse(await created.json());
    const folders = await openFolders(alice, tag);
    await folders.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：營運' });
    await form.getByRole('radio', { name: '專案' }).check();
    await form.getByLabel('哪個專案').selectOption({ label: project });
    await expect(form).toContainText(`專案「${project}」的等級是「內部」，資料夾不能設得比它高。`);
    await expect(form.getByLabel('資料等級').locator('option')).toHaveText(['請選擇', '照每份文件自己標的（沒標的當機密）', '至少「內部」']);
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    await expect(form.getByRole('note')).toContainText(`專案「${project}」的成員就讀得到`);
    await folders.screenshot({ path: test.info().outputPath('folder-setup-project.png') });
    await form.getByRole('button', { name: '儲存設定' }).click();
    await expect(folders.getByRole('status')).toHaveText('已設定「營運」。');
    expect((await spaces()).find(space => space.folder === '營運')).toMatchObject({ kind: 'unit', unit_id: id, classification: 'internal', awaiting_setup: false });

    // Without reloading the page: the project is used up.
    await folders.getByRole('button', { name: '設定資料夾「合約」' }).click();
    const next = folders.getByRole('form', { name: '設定資料夾：合約' });
    await next.getByRole('radio', { name: '專案' }).check();
    await expect(next.getByLabel('哪個專案').locator(`option[value="${id}"]`)).toHaveText(project + '（已經有知識資料夾）');
    await expect(next.getByLabel('哪個專案').locator(`option[value="${id}"]`)).toHaveAttribute('disabled', '');
    // An open list cannot be photographed, so the picture shows its options laid out.
    await next.getByLabel('哪個專案').evaluate(element => { (element as HTMLSelectElement).size = 6; });
    await folders.screenshot({ path: test.info().outputPath('folder-setup-project-taken.png') });
  } finally {
    await cleanup();
  }
});

test('疑似個人的資料夾：先選好個人空間，管理員改成別的要再確認一次；剛被別人設好的不會蓋掉', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, me, sourceId, spaces, cleanup } = await seed(alice);
  try {
    const folders = await openFolders(alice, tag);
    await folders.getByRole('button', { name: '設定資料夾「Alice的筆記」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：Alice的筆記' });
    await expect(form.getByRole('radio', { name: '個人空間' })).toBeChecked();
    await expect(form.getByLabel('哪一位')).toHaveValue(me);
    await form.getByRole('radio', { name: '全公司' }).check();
    await form.getByLabel('資料等級').selectOption({ label: '至少「機密」' });
    await form.getByRole('button', { name: '下一步' }).click();
    const again = folders.getByRole('group', { name: '再確認一次：Alice的筆記' });
    await expect(again).toContainText('看起來像個人的資料夾');
    await again.screenshot({ path: test.info().outputPath('folder-setup-second-look.png') });
    // Nothing is sent before the second confirmation.
    expect((await spaces()).find(space => space.folder === 'Alice的筆記')?.awaiting_setup).toBe(true);
    await again.getByRole('button', { name: '確定不是個人的，照這樣設' }).click();
    await expect(folders.getByRole('status')).toHaveText('已設定「Alice的筆記」。');

    // Someone else sets 合約 while the form is open: their setting stays.
    await folders.getByRole('button', { name: '設定資料夾「合約」' }).click();
    const contract = folders.getByRole('form', { name: '設定資料夾：合約' });
    await contract.getByRole('radio', { name: '全公司' }).check();
    await contract.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    expect((await alice.request.put(kbApiPaths.sourceSpaces(sourceId), { data: { folder: '合約', kind: 'personal', owner_id: me, classification: null } })).status()).toBe(200);
    await contract.getByRole('button', { name: '儲存設定' }).click();
    await expect(contract.getByRole('alert')).toContainText('剛剛有人改過這個資料夾');
    expect((await spaces()).find(space => space.folder === '合約')?.kind).toBe('personal');
  } finally {
    await cleanup();
  }
});

test('不是管理員的核心圈：疑似個人的只能設給建議的那位，沒有或是自己就請管理員設定；後端拒絕時說明原因', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, me, sourceId, cleanup } = await seed(alice);
  try {
    const bob = await signIn(browser, 'bob'); // so that Bob is a member
    await expect(sidebar(bob)).toBeVisible();
    const bobId = meView.parse(await readSynced(bob, '/api/me')).user_id;
    await withFacts(alice, sourceId, { 'Alice的筆記': me, 合約: bobId, 營運: null });
    // FAKE: the fixture has one core member, the admin; here the list names somebody else as the admin.
    await alice.route('**' + memberApiPaths.members, async route => {
      const response = await route.fetch();
      const { items } = memberTierList.parse(await response.json());
      await route.fulfill({ response, json: { items: items.map(member => ({ ...member, is_admin: member.name === 'Bob' })) } });
    });
    const folders = await openFolders(alice, tag);
    // Nobody, or the reader themselves, to give it to: there is nothing to save.
    for (const [folder, why] of [['營運', '看不出是哪一位成員的'], ['Alice的筆記', '名稱像是你自己的資料夾']] as const) {
      await folders.getByRole('button', { name: `設定資料夾「${folder}」` }).click();
      const closed = folders.getByRole('group', { name: '設定資料夾：' + folder });
      await expect(closed).toContainText('請主要管理員設定（目前是Bob）');
      await expect(closed).toContainText(why);
      await expect(closed.getByRole('radio')).toHaveCount(0);
      await expect(closed.getByRole('button')).toHaveText(['關閉']);
      if (folder === '營運') await folders.screenshot({ path: test.info().outputPath('folder-setup-ask-admin.png') });
      await closed.getByRole('button', { name: '關閉' }).click();
    }
    await folders.getByRole('button', { name: '設定資料夾「合約」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：合約' });
    await expect(form).toContainText('只能設成Bob的個人空間');
    await expect(form).toContainText('只有主要管理員可以（目前是Bob）');
    for (const kind of ['頻道', '專案', '全公司']) await expect(form.getByRole('radio', { name: kind })).toBeDisabled();
    await expect(form.getByLabel('哪一位')).toHaveValue(bobId);
    await expect(form.getByLabel('哪一位').locator('option')).toHaveText(['請選擇', 'Bob']);
    await folders.screenshot({ path: test.info().outputPath('folder-setup-not-admin.png') });
    await alice.route('**' + kbApiPaths.sourceSpaces(sourceId),
      route => route.request().method() === 'PUT' ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.fallback());
    await form.getByRole('button', { name: '儲存設定' }).click();
    await expect(form.getByRole('alert')).toContainText('設定沒有存：你不能這樣改這個資料夾');
    await expect(form.getByRole('radio', { name: '個人空間' })).toBeChecked();
  } finally {
    await cleanup();
  }
});
