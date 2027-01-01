import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { kbApiPaths, kbImportPreview, kbSpaceList } from '@brain-ripple/contracts/kb';
import { memberApiPaths, memberTierList } from '@brain-ripple/contracts/members';
import { orgUnitDetail, orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import { fromMore, sidebar, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';
import { seed } from './kb-folder-seed.ts';
import { saveFolder } from './kb-folder-preview.ts';
import { closeContexts } from './close-contexts.ts';
import { picture } from './picture.ts';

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

/** The card that shows the folder's preview. */
const cardOf = (folders: Locator, folder: string) => folders.getByRole('group', { name: '看過再套用：' + folder });

/** Clicks until the preview is on screen: one is refused while a permission change is still on its way, and the page says
 *  so and keeps the button. */
async function preview(folders: Locator, folder: string, button: Locator) {
  const card = cardOf(folders, folder);
  await expect(async () => {
    if (await card.count() === 0) await button.click({ timeout: 2_000 });
    await expect(card).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 20_000 });
  return card;
}

/** Nothing is ticked for the admin, and applying waits until every item the server listed is; then it is applied. */
async function confirmAll(card: Locator) {
  const apply = card.getByRole('button', { name: '套用設定' });
  const boxes = card.getByRole('checkbox');
  // The seeded documents come with no list from the source, so there is always something to confirm.
  await expect(boxes).not.toHaveCount(0);
  const listed = await boxes.all();
  expect(listed.length, 'the card is still on screen').toBeGreaterThan(0);
  for (const box of listed) {
    await expect(box).not.toBeChecked();
    await expect(apply).toBeDisabled();
    await box.check();
  }
  await expect(card.getByRole('checkbox', { checked: true })).toHaveCount(listed.length);
  await expect(apply).toBeEnabled();
  await apply.click();
}

/** The element and its buttons fit the window, nothing cut off or wider than the screen. */
const fits = (element: Locator) => element.evaluate(node => [node, ...node.querySelectorAll('button')]
  .every(item => item.scrollWidth <= item.clientWidth && item.getBoundingClientRect().right <= window.innerWidth));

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
    const save = form.getByRole('button', { name: '下一步' });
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
    const card = await preview(folders, '營運', save);
    await expect(card).toContainText('設好後全公司的人就讀得到');
    await expect(card).not.toContainText('薪資明細');
    // Nothing is set before the card is confirmed.
    expect((await spaces()).find(space => space.folder === '營運')?.awaiting_setup).toBe(true);
    await confirmAll(card);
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
    await confirmAll(await preview(folders, '營運', form.getByRole('button', { name: '下一步' })));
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
    await confirmAll(await preview(folders, 'Alice的筆記', again.getByRole('button', { name: '確定不是個人的，照這樣設' })));
    await expect(folders.getByRole('status')).toHaveText('已設定「Alice的筆記」。');

    // Someone else sets 合約 while the form is open: their setting stays.
    await folders.getByRole('button', { name: '設定資料夾「合約」' }).click();
    const contract = folders.getByRole('form', { name: '設定資料夾：合約' });
    await contract.getByRole('radio', { name: '全公司' }).check();
    await contract.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    expect(await saveFolder(alice, sourceId, { folder: '合約', kind: 'personal', owner_id: me, classification: null })).toBe(200);
    await contract.getByRole('button', { name: '下一步' }).click();
    await expect(contract.getByRole('alert')).toContainText('剛剛有人改過這個資料夾');
    await expect(cardOf(folders, '合約')).toHaveCount(0);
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
    await alice.route('**' + kbApiPaths.importPreviews(sourceId),
      route => route.request().method() === 'POST' ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.fallback());
    await form.getByRole('button', { name: '下一步' }).click();
    await expect(form.getByRole('alert')).toContainText('設定沒有存：你不能這樣改這個資料夾');
    await expect(cardOf(folders, '合約')).toHaveCount(0);
    await expect(form.getByRole('radio', { name: '個人空間' })).toBeChecked();
  } finally {
    await cleanup();
  }
});

test('超過對方上限的資料夾：管理員先看到警告、按了確認才送；核心圈只看到不能交', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, sourceId, spaces, cleanup } = await seed(alice);
  try {
    const bob = await signIn(browser, 'bob'); // so that Bob is a member
    await expect(sidebar(bob)).toBeVisible();
    const bobId = meView.parse(await readSynced(bob, '/api/me')).user_id;
    await withFacts(alice, sourceId, { 合約: bobId });
    // The previews the page asks for, made by the real server; one refused while permissions sync is asked again.
    const sent: unknown[] = [];
    const confirmedPreviews = new Set<string>();
    await alice.route('**' + kbApiPaths.importPreviews(sourceId), async route => {
      const response = await route.fetch();
      if (response.status() !== 503) {
        const body = route.request().postDataJSON() as { folders: { setting: { confirm_above_owner?: boolean } }[] };
        sent.push(body);
        if (response.status() === 201 && body.folders[0]?.setting.confirm_above_owner === true) {
          confirmedPreviews.add(kbImportPreview.parse(await response.json()).preview_id);
        }
      }
      await route.fulfill({ response });
    });
    // FAKE: the server's answer for a folder above Bob's limit when its preview is applied; a confirmed one goes to the
    // real server. The refusal takes half a second, so the refused card is always still on screen after the click.
    await alice.route('**' + kbApiPaths.importPreviews(sourceId) + '/*/apply', async route => {
      if ([...confirmedPreviews].some(id => route.request().url().includes(`/${id}/apply`))) { await route.continue(); return; }
      await new Promise(resolve => setTimeout(resolve, 500));
      await route.fulfill({ status: 409,
        json: { error: { code: 'ABOVE_OWNER_LEVEL', message: '裡面有超過對方上限的內容。', retryable: false } } });
    });
    // FAKE: first the list names Bob as the admin, so Alice is a core member who is not.
    let admin = 'Bob';
    await alice.route('**' + memberApiPaths.members, async route => {
      const response = await route.fetch();
      const { items } = memberTierList.parse(await response.json());
      await route.fulfill({ response, json: { items: items.map(member => ({ ...member, is_admin: member.name === admin })) } });
    });
    const toBobSetting = { kind: 'personal', owner_id: bobId, classification: null };
    const toBob = { folders: [{ folder: '合約', setting: toBobSetting }] };
    const folders = await openFolders(alice, tag);
    const open = folders.getByRole('button', { name: '設定資料夾「合約」' });
    const form = folders.getByRole('form', { name: '設定資料夾：合約' });
    const warning = folders.getByRole('group', { name: '確定交給對方：合約' });
    await open.click();
    await expect(form).toContainText('只有主要管理員可以（目前是Bob）');
    await confirmAll(await preview(folders, '合約', form.getByRole('button', { name: '下一步' })));
    await expect(form.getByRole('alert')).toHaveText('設定沒有存：這個資料夾不能由你交給這位成員，請主要管理員處理。');
    await expect(warning).toHaveCount(0);
    await folders.screenshot({ path: test.info().outputPath('folder-above-owner-core.png') });
    expect(sent).toEqual([toBob]);

    admin = 'Alice';
    await alice.reload();
    await openFolders(alice, tag);
    await open.click();
    await expect(form.getByRole('radio', { name: '全公司' })).toBeEnabled();
    await confirmAll(await preview(folders, '合約', form.getByRole('button', { name: '下一步' })));
    for (const [size, width, height] of [['wide', 1280, 800], ['narrow', 390, 844]] as const) {
      await alice.setViewportSize({ width, height });
      await expect(warning).toContainText('「合約」裡面有超過Bob上限的內容。');
      await expect(warning).toContainText('這次確認會留下紀錄。');
      // Which level, which file and how many are not on screen.
      await expect(warning).not.toContainText(/薪資明細|機密|\d/);
      await warning.scrollIntoViewIfNeeded();
      expect(await warning.evaluate(element => [element, ...element.querySelectorAll('button')]
        .every(item => item.scrollWidth <= item.clientWidth && item.getBoundingClientRect().right <= window.innerWidth)), size).toBe(true);
      await warning.screenshot({ path: test.info().outputPath(`folder-above-owner-${size}.png`) });
    }
    // Nothing is sent by the warning itself, nor by going back.
    expect(sent).toEqual([toBob, toBob]);
    await warning.getByRole('button', { name: '回去改' }).click();
    await expect(form.getByLabel('哪一位')).toHaveValue(bobId);
    expect((await spaces()).find(space => space.folder === '合約')?.awaiting_setup).toBe(true);
    await confirmAll(await preview(folders, '合約', form.getByRole('button', { name: '下一步' })));
    // The refused card stays on screen until the warning replaces it; looked for sooner, it would pass for the next one.
    await expect(warning).toBeVisible();
    await expect(cardOf(folders, '合約')).toHaveCount(0);
    // Said yes: the confirmed setting is previewed and confirmed again before it is applied.
    await confirmAll(await preview(folders, '合約', warning.getByRole('button', { name: '確定交給Bob' })));
    await expect(folders.getByRole('status')).toHaveText('已設定「合約」。');
    expect(sent).toEqual([toBob, toBob, toBob, { folders: [{ folder: '合約', setting: { ...toBobSetting, confirm_above_owner: true } }] }]);
    expect((await spaces()).find(space => space.folder === '合約')).toMatchObject({ kind: 'personal', owner_id: bobId, awaiting_setup: false });
  } finally {
    await cleanup();
  }
});

async function expireNextApply(page: Page, sourceId: string) {
  await page.route('**' + kbApiPaths.importPreviews(sourceId) + '/*/apply', route =>
    route.fulfill({ status: 409, json: { error: { code: 'PREVIEW_EXPIRED', message: '這份預覽已經過期。', retryable: false } } }),
  { times: 1 });
}

async function refreshPreview(card: Locator) {
  const again = card.getByRole('button', { name: '重新預覽' });
  await expect(async () => {
    if (await again.isVisible()) await again.click({ timeout: 2_000 });
    await expect(card.getByRole('checkbox').first()).toBeEnabled({ timeout: 5_000 });
  }).toPass({ timeout: 20_000 });
}

async function refreshPictures(page: Page, status: Locator, name: string) {
  for (const [size, width, height] of [['wide', 1280, 800], ['narrow', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await status.scrollIntoViewIfNeeded();
    await picture(page, `folder-preview-${name}-${size}`, [status]);
  }
}

test('a renewed preview keeps confirmations when the result is unchanged', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, sourceId, spaces, cleanup } = await seed(alice);
  try {
    const folders = await openFolders(alice, tag);
    await folders.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：營運' });
    await form.getByRole('radio', { name: '全公司' }).check();
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    const next = form.getByRole('button', { name: '下一步' });
    const card = await preview(folders, '營運', next);
    // Going back keeps what was chosen.
    await card.getByRole('button', { name: '回去改' }).click();
    await expect(form.getByRole('radio', { name: '全公司' })).toBeChecked();
    await expect(form.getByLabel('資料等級')).toHaveValue('internal');
    await preview(folders, '營運', next);
    const boxes = card.getByRole('checkbox');
    const apply = card.getByRole('button', { name: '套用設定' });
    const again = card.getByRole('button', { name: '重新預覽' });
    await expect(boxes).not.toHaveCount(0);
    const count = await boxes.count();
    await expect(again).toHaveCount(0);
    await expect(card).not.toContainText('不列出名字');
    await expect(card).not.toContainText('薪資明細');
    const pictures = async (name: string) => {
      for (const [size, width, height] of [['wide', 1280, 800], ['narrow', 390, 844]] as const) {
        await alice.setViewportSize({ width, height });
        await card.scrollIntoViewIfNeeded();
        expect(await fits(card), `${name} ${size}`).toBe(true);
        await card.screenshot({ path: test.info().outputPath(`folder-preview-${name}-${size}.png`) });
      }
      await alice.setViewportSize({ width: 1280, height: 800 });
    };
    await pictures('card');
    for (const box of await boxes.all()) await box.check();

    await expireNextApply(alice, sourceId);
    await apply.click();
    await expect(card.getByRole('alert')).toHaveText('設定沒有套用：這份預覽已經超過 24 小時。請重新預覽，看過再確認。');
    await expect(apply).toBeDisabled();
    await expect(again).toBeEnabled();
    // Nothing chosen is cleared, and nothing was set.
    await expect(card).toContainText('設好後全公司的人就讀得到');
    for (const box of await boxes.all()) await expect(box).toBeChecked();
    expect((await spaces()).find(space => space.folder === '營運')?.awaiting_setup).toBe(true);
    await pictures('error');

    // Asked again while permissions still sync: the page says so and keeps the button.
    await refreshPreview(card);
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(again).toHaveCount(0);
    await expect(boxes).toHaveCount(count);
    for (const box of await boxes.all()) await expect(box).toBeChecked();
    await expect(apply).toBeEnabled();
    const status = card.getByRole('status');
    await expect(status).toHaveText('重新算過了，結果和剛才一樣。');
    await refreshPictures(alice, status, 'unchanged');

    await expireNextApply(alice, sourceId);
    await apply.click();
    const refusal = card.getByRole('alert');
    await expect(refusal).toHaveText('設定沒有套用：這份預覽已經超過 24 小時。請重新預覽，看過再確認。');
    await expect(status).toHaveCount(0);
    await expect(boxes).toHaveCount(count);
    for (const box of await boxes.all()) await expect(box).toBeChecked();
    await expect(apply).toBeDisabled();
    await expect(again).toBeEnabled();
    await expect(card).not.toContainText('薪資明細');
    await refreshPictures(alice, refusal, 'refused-after-renewal');

    await refreshPreview(card);
    await expect(status).toHaveText('重新算過了，結果和剛才一樣。');
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(folders.getByRole('status')).toHaveText('已設定「營運」。');
    expect((await spaces()).find(space => space.folder === '營運')).toMatchObject({ kind: 'tenant', classification: 'internal', awaiting_setup: false });
  } finally {
    await cleanup();
  }
});

test('a renewed preview lists the added reader and asks for confirmation again', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, sourceId, spaces, cleanup } = await seed(alice);
  try {
    const folders = await openFolders(alice, tag);
    await folders.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：營運' });
    await form.getByRole('radio', { name: '全公司' }).check();
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    const card = await preview(folders, '營運', form.getByRole('button', { name: '下一步' }));
    await expect(card).not.toContainText('不列出名字');
    await expireNextApply(alice, sourceId);
    await confirmAll(card);
    await expect(card.getByRole('alert')).toBeVisible();

    await alice.route('**' + kbApiPaths.importPreviews(sourceId), async route => {
      const response = await route.fetch();
      if (!response.ok()) {
        await route.fulfill({ response });
        return;
      }
      const renewed = kbImportPreview.parse(await response.json());
      await route.fulfill({ response, json: { ...renewed, folders: renewed.folders.map(folder => ({
        ...folder,
        readers_after: [...folder.readers_after, { user_id: 'usr_preview_reader', name: '小玲', tier: 'inner',
          doc_count: 1, highest_level: 'internal', is_you: false, seen_in_source: false }],
      })) } });
    });
    await refreshPreview(card);
    await expect(card.getByRole('checkbox', { checked: false })).not.toHaveCount(0);
    await expect(card.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: '套用設定' })).toBeDisabled();
    await expect(card).not.toContainText('薪資明細');
    const status = card.getByRole('status');
    await expect(status).toContainText('有變動，請重新確認：多了 小玲');
    await refreshPictures(alice, status, 'changed');
    expect((await spaces()).find(space => space.folder === '營運')?.awaiting_setup).toBe(true);
  } finally {
    await cleanup();
  }
});

test('returning to the form starts over with all confirmations cleared', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, sourceId, cleanup } = await seed(alice);
  try {
    const folders = await openFolders(alice, tag);
    await folders.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：營運' });
    await form.getByRole('radio', { name: '全公司' }).check();
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    const next = form.getByRole('button', { name: '下一步' });
    const card = await preview(folders, '營運', next);
    await expireNextApply(alice, sourceId);
    await confirmAll(card);
    await expect(card.getByRole('alert')).toBeVisible();
    await card.getByRole('button', { name: '回去改' }).click();
    await preview(folders, '營運', next);
    await expect(card.getByRole('checkbox', { checked: false })).not.toHaveCount(0);
    await expect(card.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await expect(card.getByRole('status')).toHaveCount(0);
    await expect(card.getByRole('button', { name: '套用設定' })).toBeDisabled();
  } finally {
    await cleanup();
  }
});

test('套用時電腦操作還在用這台電腦：卡片留著、勾好的不變，等一下再按一次就套用', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const { tag, sourceId, spaces, cleanup } = await seed(alice);
  try {
    const folders = await openFolders(alice, tag);
    await folders.getByRole('button', { name: '設定資料夾「營運」' }).click();
    const form = folders.getByRole('form', { name: '設定資料夾：營運' });
    await form.getByRole('radio', { name: '全公司' }).check();
    await form.getByLabel('資料等級').selectOption({ label: '至少「內部」' });
    const card = await preview(folders, '營運', form.getByRole('button', { name: '下一步' }));

    // FAKE: once, the server asks to wait; the next apply goes to the real server.
    let waited = false;
    await alice.route('**' + kbApiPaths.importPreviews(sourceId) + '/*/apply', route => {
      if (waited) return route.fallback();
      waited = true;
      return route.fulfill({ status: 400, json: { error: { code: 'BAD_REQUEST', message: computerUseRunningText, retryable: false } } });
    });
    await confirmAll(card);
    await expect(card.getByRole('alert')).toHaveText(computerUseRunningText);
    const apply = card.getByRole('button', { name: '套用設定' });
    await expect(apply).toBeEnabled();
    await expect(card.getByRole('checkbox', { checked: false })).toHaveCount(0);
    await expect(card.getByRole('button', { name: '重新預覽' })).toHaveCount(0);
    expect((await spaces()).find(space => space.folder === '營運')?.awaiting_setup).toBe(true);
    await expect(card).not.toContainText('薪資明細');
    for (const [size, width, height] of [['narrow', 390, 844], ['wide', 1280, 800]] as const) {
      await alice.setViewportSize({ width, height });
      await card.scrollIntoViewIfNeeded();
      expect(await fits(card), size).toBe(true);
      await card.screenshot({ path: test.info().outputPath('folder-preview-waits-' + size + '.png') });
    }
    // The card is taller than a phone's screen: one more picture, of the phone's whole screen with the message in the middle.
    await alice.setViewportSize({ width: 390, height: 844 });
    await card.getByRole('alert').evaluate(shown => { shown.scrollIntoView({ block: 'center' }); });
    await alice.screenshot({ path: test.info().outputPath('folder-preview-waits-phone.png') });
    await alice.setViewportSize({ width: 1280, height: 800 });

    await apply.click();
    await expect(folders.getByRole('status')).toHaveText('已設定「營運」。');
    expect((await spaces()).find(space => space.folder === '營運')).toMatchObject({ kind: 'tenant', classification: 'internal', awaiting_setup: false });
  } finally {
    await cleanup();
  }
});
