import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelList, channelRecord } from '@brain-ripple/contracts/chat';
import { kbApiPaths } from '@brain-ripple/contracts/kb';
import { fromMore, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';
import { seed } from './kb-folder-seed.ts';
import { saveFolder } from './kb-folder-preview.ts';
import { closeContexts } from './close-contexts.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

async function signIn(browser: Browser, who: 'alice' | 'bob') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

/** FAKE data only. Alice (core tier) sets the three folders first: 營運 to everyone, 合約 as Bob's personal space,
 *  Alice的筆記 as her own. */
async function setUp(browser: Browser) {
  const bob = await signIn(browser, 'bob'); // so that Bob is a member
  await expect(sidebar(bob)).toBeVisible();
  const bobId = meView.parse(await readSynced(bob, '/api/me')).user_id;
  const alice = await signIn(browser, 'alice');
  const seeded = await seed(alice);
  const put = async (folder: string, data: object) => {
    expect(await saveFolder(alice, seeded.sourceId, { ...data, folder })).toBe(200);
  };
  await put('營運', { kind: 'tenant', classification: 'internal', expect_awaiting: true });
  await put('合約', { kind: 'personal', owner_id: bobId, classification: null, expect_awaiting: true });
  await put('Alice的筆記', { kind: 'personal', owner_id: seeded.me, classification: null, expect_awaiting: true });
  const folder = async (name: string) => (await seeded.spaces()).find(space => space.folder === name);
  return { alice, bob, ...seeded, put, folder };
}

async function openSetFolders(page: Page, tag: string) {
  await fromMore(page, '知識庫');
  await sidebar(page).locator('.sidebar-nav').getByRole('button', { name: '知識庫', exact: true }).click();
  const source = page.getByRole('region', { name: '來源' }).locator('li').filter({ hasText: 'belltech/e2e-setup-' + tag });
  await source.getByText('已設定的資料夾', { exact: true }).click();
  return source.getByRole('region', { name: '已設定的資料夾' });
}

test('核心圈修改已設好的資料夾：收緊直接存，放寬要再確認一次；別人的個人空間不能改', async ({ browser }) => {
  const { alice, bob, tag, folder, cleanup } = await setUp(browser);
  try {
    const folders = await openSetFolders(alice, tag);
    await expect(folders.locator('.kb-setup-row')).toHaveCount(3);
    const row = (name: string) => folders.locator('.kb-setup-row').filter({ has: alice.getByText(name, { exact: true }) });
    await expect(row('營運')).toContainText('全公司的人・至少「內部」');
    await expect(row('Alice的筆記')).toContainText('你的個人空間');
    await expect(row('合約')).toContainText('Bob的個人空間');
    await expect(row('合約')).toContainText('只有本人能改');
    await expect(row('合約').getByRole('button')).toHaveCount(0);
    // Folder names and settings only, never what is inside.
    await expect(folders).not.toContainText('薪資明細');
    await folders.screenshot({ path: test.info().outputPath('folder-edit-list.png') });

    // Narrower: saved at once, and the list says what changed.
    await folders.getByRole('button', { name: '修改資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '修改資料夾：營運' });
    await expect(form.getByRole('radio', { name: '全公司' })).toBeChecked();
    await expect(form).toContainText('和現在的設定一樣，沒有要存的改動。');
    await expect(form.getByRole('button', { name: '儲存修改' })).toBeDisabled();
    await form.getByLabel('資料等級').selectOption({ label: '一律「極機密」' });
    await expect(form.getByRole('list', { name: '這次的改動' })).toHaveText('收緊：資料等級：從「至少「內部」」改成「一律「極機密」」');
    await folders.screenshot({ path: test.info().outputPath('folder-edit-narrower.png') });
    const desktop = alice.viewportSize();
    await alice.setViewportSize({ width: 390, height: 844 });
    await form.getByRole('button', { name: '儲存修改' }).scrollIntoViewIfNeeded();
    expect(await folders.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await form.evaluate(element => [...element.querySelectorAll('button, select')]
      .every(item => item.getBoundingClientRect().right <= window.innerWidth))).toBe(true);
    await alice.screenshot({ path: test.info().outputPath('folder-edit-narrower-phone.png') });
    if (desktop) await alice.setViewportSize(desktop);
    await form.getByRole('button', { name: '儲存修改' }).click();
    await expect(folders.getByRole('status')).toHaveText('已修改「營運」。');
    expect(await folder('營運')).toMatchObject({ kind: 'tenant', classification: 'secret' });
    await expect(row('營運')).toContainText('全公司的人・一律「極機密」');

    // Wider: nothing is sent until the second confirmation.
    await folders.getByRole('button', { name: '修改資料夾「營運」' }).click();
    const again = folders.getByRole('form', { name: '修改資料夾：營運' });
    await again.getByLabel('資料等級').selectOption({ label: '照每份文件自己標的（沒標的當機密）' });
    await expect(again.getByRole('list', { name: '這次的改動' })).toHaveText('放寬：資料等級：從「一律「極機密」」改成「照每份文件自己標的」');
    await again.getByRole('button', { name: '下一步' }).click();
    const confirm = folders.getByRole('group', { name: '確定放寬：營運' });
    await expect(confirm).toContainText('這樣改，會有人讀到「營運」裡原本讀不到的文件。');
    await confirm.screenshot({ path: test.info().outputPath('folder-edit-wider-confirm.png') });
    expect((await folder('營運'))?.classification).toBe('secret');
    await confirm.getByRole('button', { name: '回去改' }).click();
    await again.getByRole('button', { name: '下一步' }).click();
    await confirm.getByRole('button', { name: '確定放寬' }).click();
    await expect(folders.getByRole('status')).toHaveText('已修改「營運」。');
    expect(await folder('營運')).toMatchObject({ kind: 'tenant', classification: null });

    // A member who is not core tier has no sources, so nothing to change.
    await fromMore(bob, '知識庫');
    await sidebar(bob).getByRole('button', { name: '知識庫', exact: true }).click();
    await expect(bob.getByRole('region', { name: '來源' })).toHaveCount(0);
    await expect(bob.getByText('已設定的資料夾', { exact: true })).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test('修改時剛被別人改過就不蓋掉；後端拒絕時說明原因，設定不變', async ({ browser }) => {
  const { alice, tag, sourceId, me, put, folder, endSync, cleanup } = await setUp(browser);
  try {
    const folders = await openSetFolders(alice, tag);
    await folders.getByRole('button', { name: '修改資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '修改資料夾：營運' });
    await form.getByLabel('資料等級').selectOption({ label: '至少「機密」' });
    await put('營運', { kind: 'personal', owner_id: me, classification: null });
    await form.getByRole('button', { name: '儲存修改' }).click();
    await expect(form.getByRole('alert')).toContainText('剛剛有人改過這個資料夾');
    expect(await folder('營運')).toMatchObject({ kind: 'personal', owner_id: me });
    // The list is read again while the form stays open (「立即同步」 reloads it): the form still holds what it showed,
    // so the other person's change is not saved over.
    const row = folders.locator('.kb-setup-row').filter({ has: alice.getByText('營運', { exact: true }) });
    const asked = alice.waitForResponse(response => new URL(response.url()).pathname === kbApiPaths.sourceSync(sourceId));
    await alice.getByRole('region', { name: '來源' }).locator('li').filter({ hasText: 'belltech/e2e-setup-' + tag })
      .getByRole('button', { name: '立即同步' }).click();
    expect((await asked).status()).toBe(202);
    await endSync();
    await expect(row).toContainText('你的個人空間');
    await expect(form.getByRole('radio', { name: '全公司' })).toBeChecked();
    await expect(form.getByRole('alert')).toContainText('剛剛有人改過這個資料夾');
    await expect(form.locator('button[type="submit"]')).toBeDisabled();
    expect(await folder('營運')).toMatchObject({ kind: 'personal', owner_id: me });
    await form.getByRole('button', { name: '取消' }).click();

    // My own personal space, opened to everyone: wider, so it asks again; the server says no.
    await folders.getByRole('button', { name: '修改資料夾「Alice的筆記」' }).click();
    const mine = folders.getByRole('form', { name: '修改資料夾：Alice的筆記' });
    await mine.getByRole('radio', { name: '全公司' }).check();
    await mine.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    await expect(mine.getByRole('list', { name: '這次的改動' })).toContainText('放寬：讀得到的人：從「只有你」改成「全公司的人」');
    await mine.getByRole('button', { name: '下一步' }).click();
    await alice.route('**' + kbApiPaths.sourceSpaces(sourceId),
      route => route.request().method() === 'PUT' ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.fallback());
    const confirm = folders.getByRole('group', { name: '確定放寬：Alice的筆記' });
    await confirm.getByRole('button', { name: '確定放寬' }).click();
    await expect(confirm.getByRole('alert')).toContainText('設定沒有存：你不能這樣改這個資料夾');
    expect(await folder('Alice的筆記')).toMatchObject({ kind: 'personal', owner_id: me });
  } finally {
    await cleanup();
  }
});

test('the channel menus of a waiting folder and of one that is set list what can be picked now', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, sourceId, cleanup } = await seed(alice);
  try {
    const create = async (name: string) => {
      const made = await alice.request.post('/api/channels', { data: channelCreate.parse({ name, visibility: 'private', member_ids: [] }) });
      expect(made.status()).toBe(201);
      return channelRecord.parse(await made.json());
    };
    const mine = await create('可選的頻道 ' + tag);
    const other = await create('另一個頻道 ' + tag);
    expect(await saveFolder(alice, sourceId, { folder: '合約', kind: 'channel', channel_id: other.id, classification: 'internal', expect_awaiting: true })).toBe(200);
    // FAKE: the list gives no role in the second one from here on. The rest comes from the server.
    let told = 0;
    await alice.route('**/api/channels', async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const { items } = channelList.parse(await response.json());
      if (items.some(channel => channel.id === other.id)) told += 1;
      return route.fulfill({ response, json: { items: items.map(channel => channel.id === other.id ? { ...channel, my_role: null } : channel) } });
    });
    await alice.reload();
    const set = await openSetFolders(alice, tag);
    const pictures = async (element: Locator, name: string) => {
      for (const [size, width, height] of [['wide', 1280, 800], ['narrow', 390, 844]] as const) {
        await alice.setViewportSize({ width, height });
        await element.scrollIntoViewIfNeeded();
        expect(await element.evaluate(node => [node, ...node.querySelectorAll('button, select')]
          .every(item => item.getBoundingClientRect().right <= window.innerWidth)), size).toBe(true);
        await element.screenshot({ path: test.info().outputPath(`${name}-${size}.png`) });
      }
    };

    // The form of the folder that is set to it starts from it.
    await expect(set.locator('.kb-setup-row')).toContainText(`頻道「${other.name}」的成員・至少「內部」`);
    expect(told, 'the page has the changed list').toBeGreaterThan(0);
    await set.getByRole('button', { name: '修改資料夾「合約」' }).click();
    const change = set.getByRole('form', { name: '修改資料夾：合約' });
    await expect(change.getByLabel('哪個頻道')).toHaveValue(other.id);
    await expect(change).toContainText('和現在的設定一樣，沒有要存的改動。');
    await pictures(change, 'folder-edit-channel');

    // A folder that waits lists only what can be picked.
    const waiting = alice.getByRole('region', { name: '來源' }).locator('li').filter({ hasText: 'belltech/e2e-setup-' + tag })
      .getByRole('region', { name: '等設定的資料夾' });
    await waiting.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = waiting.getByRole('form', { name: '設定資料夾：營運' });
    await form.getByRole('radio', { name: '頻道' }).check();
    const menu = form.getByLabel('哪個頻道');
    await expect(menu.locator('option').filter({ hasText: mine.name })).toHaveCount(1);
    await expect(menu.locator('option').filter({ hasText: other.name })).toHaveCount(0);
    await menu.selectOption({ label: mine.name });
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    await expect(form.getByRole('note')).toContainText(`頻道「${mine.name}」的成員`);
    await pictures(form, 'folder-setup-channel');
    await alice.unrouteAll({ behavior: 'wait' });
  } finally {
    await cleanup();
  }
});
