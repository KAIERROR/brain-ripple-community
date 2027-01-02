// Shared tables. The fake-data preview (VITE_CHAT_MOCK=1) covers pins and every kind of edit; the rest runs on the real
// API with several people. Fixture: Alice is core, Dave a guest, everyone else here inner.
import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { memberApiPaths, tierSettings } from '@brain-ripple/contracts/members';
import { tableApiPaths, tableCreate, tableDetail, tableRowList, tableRowsPage } from '@brain-ripple/contracts/tables';
import type { tableScope } from '@brain-ripple/contracts/tables';
import type { Browser, BrowserContext, Locator, Page, TestInfo } from '@playwright/test';
import type { z } from 'zod';
import { category, fromMore, moreList, named, rail, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const desktop = { width: 1280, height: 800 };
const phone = { width: 390, height: 844 };
const unique = (name: string) => `${name} ${crypto.randomUUID().slice(0, 8)}`;
const cell = (page: Page, row: number, column: string) => page.getByRole('button', { name: `編輯第 ${String(row)} 列${column}`, exact: true });
const unsaved = (page: Page) => page.getByRole('region', { name: '還沒存到的修改' });
const question = (page: Page) => page.getByRole('alertdialog', { name: '確認離開資料表' });
const readOnlyNote = '你只能看，不能改。';

async function signedIn(browser: Browser, who: string, viewport = desktop) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

/** One picture at a desktop width and one at a phone's width, each only after `text` is readable on the screen in `shown`. */
async function pictures(page: Page, info: TestInfo, name: string, shown: Locator, text: string | RegExp) {
  const before = page.viewportSize();
  for (const [width, viewport] of [['wide', desktop], ['narrow', phone]] as const) {
    await page.setViewportSize(viewport);
    if (viewport === phone) {
      // The column that 「更多」 opened lies over the page at this width.
      const close = page.locator('.column-close');
      if (await close.isVisible()) await close.click();
      await expect(page.locator('.second-column')).toBeHidden();
    }
    await expect(shown).toHaveText(text);
    await shown.scrollIntoViewIfNeeded();
    await expect(shown).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`tables-${name}-${width}.png`) });
  }
  if (before) await page.setViewportSize(before);
}

async function openTable(page: Page, name: string) {
  await page.evaluate(() => { location.hash = '#/tables'; });
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

/** A table of the page's person with one text column, 客戶, and one row in it. */
async function seed(page: Page, name: string, place: { scope: z.infer<typeof tableScope>; channel_id?: string }) {
  const input = tableCreate.parse({ name, data_level: 'internal', columns: [{ name: '客戶', kind: 'text', position: 0 }], ...place });
  const created = await page.request.post(tableApiPaths.tables, { data: input });
  expect(created.status(), await created.text()).toBe(201);
  const table = tableDetail.parse(await created.json());
  const column = table.columns[0]?.id ?? '';
  const added = await page.request.post(tableApiPaths.rows(table.id), { data: { rows: [{ [column]: '範例客戶' }] } });
  expect(added.status(), await added.text()).toBe(201);
  const [row] = tableRowList.parse(await added.json()).items;
  if (!row) throw new Error('The new row is missing');
  return { id: table.id, column, row };
}

/** Where the tables of a new private channel go: `owner` makes the channel, `member` is in it. */
async function channelOf(owner: Page, member: Page) {
  const { user_id } = meView.parse(await (await member.request.get('/api/me')).json());
  const made = await owner.request.post('/api/channels', {
    data: channelCreate.parse({ name: unique('表格'), visibility: 'private', data_level: 'internal', member_ids: [user_id] }),
  });
  expect(made.status(), await made.text()).toBe(201);
  return { scope: 'channel' as const, channel_id: channelRecord.parse(await made.json()).id };
}

/** The value the server keeps, not what the page shows. */
async function stored(page: Page, { id, column }: { id: string; column: string }) {
  const answer = await page.request.post(tableApiPaths.query(id), { data: {} });
  return tableRowsPage.parse(await answer.json()).items[0]?.cells[column];
}

async function addColumn(page: Page, name: string, kind?: string) {
  await page.getByRole('button', { name: '新增欄位' }).click();
  await page.getByLabel('欄位名稱').fill(name);
  if (kind) await page.getByLabel('型別').selectOption({ label: kind });
  await page.getByRole('button', { name: '儲存欄位' }).click();
  await expect(page.getByRole('button', { name: `${name}的欄位設定` })).toBeVisible();
}

test('preview: pin the category, edit a cell, filter, sort, add and remove columns and rows', async ({ page }, info) => {
  test.setTimeout(60_000);
  const metadata = info.config.metadata as Record<string, unknown>;
  await page.goto(String(metadata['webUrl']));
  await signInHere(page);
  await page.goto(String(metadata['mockUrl']));
  await expect(sidebar(page)).toBeVisible();
  await category(page, '更多');
  const onRail = rail(page).getByRole('button', { name: named('資料表') });
  await moreList(page).getByRole('button', { name: '釘選到左側：資料表' }).click();
  await expect(onRail).toBeVisible();
  await moreList(page).getByRole('button', { name: '已釘選：資料表，再按一次拿掉' }).click();
  await expect(onRail).toHaveCount(0);
  await fromMore(page, '資料表');
  await expect(page.getByRole('heading', { level: 1, name: '資料表', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /我的待辦/ })).toBeVisible();
  await pictures(page, info, 'list', page.getByRole('button', { name: /我的待辦/ }), /我的待辦/);

  await page.getByRole('button', { name: /我的待辦/ }).click();
  const table = page.getByRole('table', { name: '我的待辦' });
  await cell(page, 1, '項目').click();
  await table.getByRole('textbox', { name: '項目' }).fill('更新交接紀錄');
  await table.getByRole('textbox', { name: '項目' }).press('Enter');
  await expect(cell(page, 1, '項目')).toHaveText('更新交接紀錄');
  await page.getByLabel('依欄位篩選').selectOption({ label: '項目' });
  await page.getByLabel('內容', { exact: true }).fill('更新');
  await page.getByRole('button', { name: '加入篩選' }).click();
  await expect(table.getByRole('row')).toHaveCount(2);
  await page.getByRole('button', { name: '移除篩選：項目 包含 更新' }).click();
  await expect(table.getByRole('row')).toHaveCount(3);
  await table.getByRole('button', { name: '截止日', exact: true }).click();
  await expect(table.getByRole('columnheader', { name: /^截止日/ })).toHaveAttribute('aria-sort', 'ascending');
  await expect(cell(page, 1, '項目')).toHaveText('更新交接紀錄');
  await table.getByRole('button', { name: /^截止日 ↑/ }).click();
  await expect(cell(page, 1, '項目')).toHaveText('核對範例資料');
  await pictures(page, info, 'grid', cell(page, 1, '項目'), '核對範例資料');

  await addColumn(page, '備註');
  await table.getByRole('button', { name: '備註的欄位設定' }).click();
  await page.getByRole('button', { name: '刪除欄位', exact: true }).click();
  // A press in the first half second of the question does not count.
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: '確定刪除欄位與內容，不能復原' }).click();
  await expect(table.getByRole('columnheader', { name: /^備註/ })).toHaveCount(0);
  await page.getByRole('button', { name: /新增一列/ }).click();
  await expect(page.getByRole('button', { name: '儲存這一列' })).toBeDisabled();
  await page.getByRole('form', { name: '新增一列' }).getByLabel('項目').fill('新的一列');
  await page.getByRole('button', { name: '儲存這一列' }).click();
  await expect(table.getByRole('row')).toHaveCount(4);
});

test('a company table: its creator fills and archives it, an inner member and a guest only read it', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const name = unique('報價進度');
  const judy = await signedIn(browser, 'judy');
  await fromMore(judy, '資料表');
  await judy.getByRole('button', { name: '新增資料表' }).click();
  await judy.getByLabel('名稱').fill(name);
  await judy.getByLabel('放置位置').selectOption('tenant');
  await judy.getByLabel('資料等級').selectOption('public');
  await judy.getByRole('button', { name: '建立資料表' }).click();
  await expect(judy.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(judy.getByText(readOnlyNote)).toHaveCount(0);
  await addColumn(judy, '客戶');
  await addColumn(judy, '金額', '數字');
  await judy.getByRole('button', { name: /新增一列/ }).click();
  const form = judy.getByRole('form', { name: '新增一列' });
  await form.getByLabel('客戶').fill('範例客戶');
  await form.getByLabel('金額').fill('1200.5');
  await judy.getByRole('button', { name: '儲存這一列' }).click();
  await expect(cell(judy, 1, '金額')).toHaveText('1200.5');

  for (const [who, kind, viewport] of [['bob', 'member', desktop], ['dave', 'guest', phone]] as const) {
    const reader = await signedIn(browser, who, viewport);
    await openTable(reader, name);
    await expect(reader.getByRole('cell', { name: '範例客戶' })).toBeVisible();
    await expect(reader.getByRole('button', { name: /編輯第|刪除|新增一列|新增欄位|資料表設定|的欄位設定/ })).toHaveCount(0);
    await expect(reader.getByText(readOnlyNote)).toBeVisible();
    await pictures(reader, info, `read-only-${kind}`, reader.getByRole('cell', { name: '範例客戶' }), /範例客戶/);
    await reader.getByRole('button', { name: '← 所有資料表' }).click();
    await expect(reader.getByRole('button', { name: new RegExp(name) })).toBeVisible();
    // An inner member may make a table of their own; a guest may not make any.
    await expect(reader.getByRole('button', { name: '新增資料表' })).toHaveCount(who === 'bob' ? 1 : 0);
  }

  await judy.getByRole('button', { name: '資料表設定' }).click();
  await judy.getByRole('button', { name: '封存資料表' }).click();
  const confirm = judy.getByRole('button', { name: '確定封存，封存後不能復原' });
  await expect(confirm).toBeVisible();
  // A press in the first half second of the question does not count.
  await judy.waitForTimeout(700);
  await confirm.click();
  await expect(judy.getByRole('heading', { level: 1, name: '資料表', exact: true })).toBeVisible();
  await expect(judy.getByRole('button', { name: new RegExp(name) })).toHaveCount(0);
});

test('someone else changed the row first: the page shows their value and keeps what was typed', async ({ browser }, info) => {
  test.setTimeout(60_000);
  const name = unique('同時修改');
  const page = await signedIn(browser, 'gina');
  const seeded = await seed(page, name, { scope: 'personal' });
  await openTable(page, name);
  await cell(page, 1, '客戶').click();
  const other = await page.request.patch(tableApiPaths.row(seeded.id, seeded.row.id), {
    data: { cells: { [seeded.column]: '別處改的' }, version: seeded.row.version },
  });
  expect(other.status()).toBe(200);
  await page.getByRole('textbox', { name: '客戶' }).fill('晚一步');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect(unsaved(page).getByRole('alert')).toHaveText('這一列剛被別人改過，已換成最新內容。');
  await expect(unsaved(page)).toContainText('晚一步');
  await expect(cell(page, 1, '客戶')).toHaveText('別處改的');
  expect(await stored(page, seeded)).toBe('別處改的');
  await pictures(page, info, 'stale-row', unsaved(page), /這一列剛被別人改過，已換成最新內容。.*晚一步/);

  await unsaved(page).getByRole('button', { name: '用我填的再存一次：客戶' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect(cell(page, 1, '客戶')).toHaveText('晚一步');
  await expect.poll(() => stored(page, seeded)).toBe('晚一步');
});

test('a save that never reached the server keeps the typed text until it is saved again', async ({ browser }, info) => {
  test.setTimeout(60_000);
  const name = unique('斷線時修改');
  const page = await signedIn(browser, 'ivan', phone);
  const seeded = await seed(page, name, { scope: 'personal' });
  await openTable(page, name);
  const rowPath = '**' + tableApiPaths.row(seeded.id, seeded.row.id);
  await page.route(rowPath, route => route.abort());
  await cell(page, 1, '客戶').click();
  await page.getByRole('textbox', { name: '客戶' }).fill('斷線時打的字');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect(unsaved(page)).toContainText('斷線時打的字');
  await expect(unsaved(page).getByRole('alert')).toHaveText(/目前無法讀取或儲存資料/);
  await expect(cell(page, 1, '客戶')).toHaveText('範例客戶');
  await pictures(page, info, 'offline', unsaved(page), /目前無法讀取或儲存資料.*斷線時打的字/);

  await page.unroute(rowPath);
  await unsaved(page).getByRole('button', { name: '用我填的再存一次：客戶' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect.poll(() => stored(page, seeded)).toBe('斷線時打的字');
});

test('a channel table: every member edits cells, only the channel owner sees level, archive and column removal', async ({ browser }, info) => {
  test.setTimeout(90_000);
  const name = unique('頻道清單');
  const heidi = await signedIn(browser, 'heidi');
  const erin = await signedIn(browser, 'erin');
  // Erin makes the second table, so Heidi manages that one only as the owner of the channel.
  const place = await channelOf(heidi, erin);
  await seed(heidi, name, place);
  const hers = unique('成員建的');
  await seed(erin, hers, place);

  // No write by an Agent in this fixture: the answer says that one made the last change, for Heidi.
  await erin.route('**/rows/query', async route => {
    const response = await route.fetch();
    const rows = tableRowsPage.parse(await response.json());
    await route.fulfill({ response, json: { ...rows, items: rows.items.map(row => ({ ...row, by_agent: true })) } });
  });
  await erin.reload();
  await openTable(erin, name);
  await expect(erin.getByRole('row').getByText('由 Heidi 的 Agent 寫入')).toBeVisible();
  await pictures(erin, info, 'agent-label', erin.getByRole('row').getByText('由 Heidi 的 Agent 寫入'), '由 Heidi 的 Agent 寫入');
  await expect(cell(erin, 1, '客戶')).toBeVisible();
  await erin.getByRole('button', { name: '客戶的欄位設定' }).click();
  await expect(erin.getByRole('button', { name: '儲存欄位' })).toBeVisible();
  await expect(erin.getByRole('button', { name: '刪除欄位' })).toHaveCount(0);
  await erin.getByRole('button', { name: '資料表設定' }).click();
  await expect(erin.getByRole('button', { name: '儲存設定' })).toBeVisible();
  await expect(erin.getByLabel('資料等級')).toHaveCount(0);
  await expect(erin.getByRole('button', { name: '封存資料表' })).toHaveCount(0);

  await heidi.reload();
  await openTable(heidi, hers);
  await heidi.getByRole('button', { name: '客戶的欄位設定' }).click();
  await expect(heidi.getByRole('button', { name: '刪除欄位' })).toBeVisible();
  await heidi.getByRole('button', { name: '資料表設定' }).click();
  await expect(heidi.getByLabel('資料等級')).toBeVisible();
  await expect(heidi.getByRole('button', { name: '封存資料表' })).toBeVisible();
});

test('the notes on who may change a table use the group names of the workspace', async ({ browser }, info) => {
  test.setTimeout(90_000);
  const name = unique('群組名稱');
  const heidi = await signedIn(browser, 'heidi');
  const erin = await signedIn(browser, 'erin');
  await seed(heidi, name, await channelOf(heidi, erin));
  // Other tests read the names of the shared fixture workspace at the same time, so only the answer to Erin's page has new ones.
  await erin.route('**' + memberApiPaths.tierSettings, async route => {
    const response = await route.fetch();
    const settings = tierSettings.parse(await response.json());
    await route.fulfill({ response, json: { ...settings, tier_labels: { core: '總召', inner: '組長', outer: '組員', guest: '來賓' } } });
  });
  await erin.reload();
  await openTable(erin, name);
  await erin.getByRole('button', { name: '客戶的欄位設定' }).click();
  await pictures(erin, info, 'note-column', erin.getByRole('form', { name: '欄位設定' }).locator('small').last(),
    '只有建立者、頻道擁有者和總召可以刪除欄位。');
  await erin.getByRole('button', { name: '資料表設定' }).click();
  await pictures(erin, info, 'note-settings', erin.getByRole('form', { name: '資料表設定' }).locator('small'),
    '只有建立者、頻道擁有者和總召可以改資料等級或封存。');

  await erin.getByRole('button', { name: '← 所有資料表' }).click();
  await erin.getByRole('button', { name: '新增資料表' }).click();
  const note = erin.getByRole('form', { name: '新增資料表' }).locator('small');
  await erin.getByLabel('放置位置').selectOption('channel');
  await pictures(erin, info, 'note-channel', note, '頻道成員裡，身分看得到這個等級的人都能看和改；來賓只能看。');
  await erin.getByLabel('放置位置').selectOption('tenant');
  await pictures(erin, info, 'note-company', note, '公司裡身分看得到這個等級的人都能看；只有你和總召能改。');
});

/** Someone on a table of their own, with one row in it. */
async function ownTable(browser: Browser, who: string, label: string, viewport?: typeof phone) {
  const name = unique(label);
  const page = await signedIn(browser, who, viewport);
  const seeded = await seed(page, name, { scope: 'personal' });
  await openTable(page, name);
  return { page, name, seeded, rowPath: '**' + tableApiPaths.row(seeded.id, seeded.row.id) };
}

async function typeInCell(page: Page, text: string) {
  await cell(page, 1, '客戶').click();
  await page.getByRole('textbox', { name: '客戶' }).fill(text);
}

test('leaving with an unsaved edit asks first: staying keeps the text, leaving drops it', async ({ browser }, info) => {
  test.setTimeout(60_000);
  const { page, name, seeded, rowPath } = await ownTable(browser, 'gina', '離開前提醒', phone);
  await page.route(rowPath, route => route.abort());
  await typeInCell(page, '還沒存到的字');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect(unsaved(page)).toContainText('還沒存到的字');

  await fromMore(page, '排程');
  await expect(question(page)).toBeVisible();
  // On a phone the open column would cover the question.
  const column = page.locator('.second-column');
  await expect(column).toBeHidden();
  await expect(page).toHaveURL(/#\/tables$/);
  await pictures(page, info, 'leave', question(page), /有修改還沒存到，確定離開/);
  await question(page).getByRole('button', { name: '留下' }).click();
  await expect(question(page)).toHaveCount(0);
  await expect(unsaved(page)).toContainText('還沒存到的字');
  await expect(column).toBeHidden();

  // A page picked in the jump menu asks the same.
  await category(page, '更多');
  await page.getByRole('button', { name: '跳到頁面或對話' }).click();
  await page.getByRole('option', { name: '全部排程' }).click();
  await question(page).getByRole('button', { name: '留下' }).click();
  await expect(unsaved(page)).toContainText('還沒存到的字');

  await fromMore(page, '排程');
  await expect(question(page)).toBeVisible();
  await question(page).getByRole('button', { name: '有修改還沒存到，確定離開' }).click();
  await expect(page).toHaveURL(/#\/schedules$/);
  await expect(page.getByRole('heading', { level: 1, name })).toHaveCount(0);
  await page.locator('.column-close').click();
  await openTable(page, name);
  await expect(cell(page, 1, '客戶')).toHaveText('範例客戶');
  await expect(unsaved(page)).toHaveCount(0);
  expect(await stored(page, seeded)).toBe('範例客戶');
});

test('with nothing unsaved another category opens at once', async ({ browser }) => {
  const { page, seeded } = await ownTable(browser, 'ivan', '已經存好');
  await typeInCell(page, '已存的字');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect.poll(() => stored(page, seeded)).toBe('已存的字');
  await expect(cell(page, 1, '客戶')).toHaveText('已存的字');
  await fromMore(page, '排程');
  await expect(page).toHaveURL(/#\/schedules$/);
  await expect(question(page)).toHaveCount(0);
});

test('Back while a cell is open asks first, and what was typed is still there', async ({ browser }) => {
  const { page, rowPath } = await ownTable(browser, 'gina', '打到一半');
  await page.route(rowPath, route => route.abort());
  await typeInCell(page, '打到一半的字');
  await page.goBack();
  await expect(question(page)).toBeVisible();
  await expect(page).toHaveURL(/#\/tables$/);
  await question(page).getByRole('button', { name: '留下' }).click();
  // The focus left the cell, so its save was tried, and that did not arrive.
  await expect(unsaved(page)).toContainText('打到一半的字');
});

test('a half-filled new row asks first too', async ({ browser }) => {
  const { page } = await ownTable(browser, 'ivan', '填到一半');
  await page.getByRole('button', { name: /新增一列/ }).click();
  const field = page.getByRole('form', { name: '新增一列' }).getByLabel('客戶');
  await field.fill('填到一半的字');
  await fromMore(page, '排程');
  await expect(question(page)).toBeVisible();
  await question(page).getByRole('button', { name: '留下' }).click();
  await expect(field).toHaveValue('填到一半的字');
});

test('a save still on its way holds the change of page until it has ended', async ({ browser }) => {
  const { page, seeded, rowPath } = await ownTable(browser, 'gina', '還在存');
  let release: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(rowPath, async route => { await held; await route.continue(); });
  await typeInCell(page, '慢慢存的字');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await fromMore(page, '排程');
  await expect(question(page)).toBeVisible();
  release();
  await expect(page).toHaveURL(/#\/schedules$/);
  expect(await stored(page, seeded)).toBe('慢慢存的字');
});

test('a double press on 刪除 deletes no row: it asks again in red, 取消 keeps the row, only a later press deletes it', async ({ browser }, info) => {
  const { page, seeded } = await ownTable(browser, 'ivan', '刪除一列');
  const remove = page.getByRole('button', { name: '刪除第 1 列', exact: true });
  const confirm = page.getByRole('button', { name: '確定刪除第 1 列，不能復原', exact: true });
  const cancel = page.getByRole('button', { name: '取消刪除第 1 列', exact: true });
  // The question opens on the button that was pressed, so the second half of the double press lands on it.
  const pressedAt = (await remove.boundingBox())?.x;
  await remove.dblclick();
  await expect(confirm).toHaveText('確定刪除，不能復原');
  // The row's column was already wide enough: the red button starts where 刪除 did, so 取消 is not under the pointer.
  expect((await confirm.boundingBox())?.x).toBe(pressedAt);
  await expect(confirm).toHaveClass(/\bdanger\b/);
  await expect(cancel).toHaveText('取消');
  await pictures(page, info, 'delete-row', page.getByRole('cell').filter({ has: confirm }), /確定刪除，不能復原\s*取消/);
  expect(await stored(page, seeded)).toBe('範例客戶');

  await cancel.click();
  await expect(remove).toHaveText('刪除');
  await expect(remove).toBeFocused();
  await expect(confirm).toHaveCount(0);
  await expect(cancel).toHaveCount(0);
  expect(await stored(page, seeded)).toBe('範例客戶');

  await remove.click();
  // A press in the first half second of the question does not count.
  await page.waitForTimeout(700);
  await confirm.click();
  await expect(page.getByText('還沒有資料列。')).toBeVisible();
  expect(await stored(page, seeded)).toBeUndefined();
});

test('a double press on 刪除欄位 deletes no column: it asks again in red, 取消 keeps it, only a later press deletes it', async ({ browser }) => {
  const { page, seeded } = await ownTable(browser, 'gina', '刪除一欄');
  const heading = page.getByRole('columnheader', { name: /^客戶/ });
  const remove = page.getByRole('button', { name: '刪除欄位', exact: true });
  const confirm = page.getByRole('button', { name: '確定刪除欄位與內容，不能復原', exact: true });
  const cancel = page.getByRole('button', { name: '取消刪除欄位', exact: true });
  await page.getByRole('button', { name: '客戶的欄位設定' }).click();
  await remove.dblclick();
  await expect(confirm).toHaveClass(/\bdanger\b/);
  await expect(cancel).toHaveText('取消');
  await expect(heading).toHaveCount(1);
  expect(await stored(page, seeded)).toBe('範例客戶');

  await cancel.click();
  await expect(remove).toBeFocused();
  await expect(confirm).toHaveCount(0);
  await expect(heading).toHaveCount(1);

  await remove.click();
  // A press in the first half second of the question does not count.
  await page.waitForTimeout(700);
  await confirm.click();
  await expect(heading).toHaveCount(0);
  await expect(page.getByText('這張表還沒有欄位，先新增一個。')).toBeVisible();
});

test('a double press on 封存資料表 archives nothing: it asks again in red, 取消 keeps the table, only a later press archives it', async ({ browser }) => {
  test.setTimeout(60_000);
  const { page, name, seeded } = await ownTable(browser, 'gina', '封存一張');
  const archive = page.getByRole('button', { name: '封存資料表', exact: true });
  const confirm = page.getByRole('button', { name: '確定封存，封存後不能復原', exact: true });
  const cancel = page.getByRole('button', { name: '取消封存資料表', exact: true });
  const quick = { timeout: 5_000 };
  const kept = async () => (await page.request.get(tableApiPaths.table(seeded.id), quick)).status();
  // Every archive request the page sends, so a double press that archives fails here at once, not on a button that is gone.
  const archives: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && request.url().endsWith(tableApiPaths.table(seeded.id)) && request.postData()?.includes('"archived":true')) {
      archives.push(request.url());
    }
  });
  await page.getByRole('button', { name: '資料表設定' }).click();
  await archive.dblclick(quick);
  // A request from the second press would have gone out by now.
  await page.waitForTimeout(1_000);
  expect(archives, 'a double press sent an archive request').toHaveLength(0);
  expect(await kept()).toBe(200);
  await expect(confirm).toHaveClass(/\bdanger\b/, quick);
  await expect(cancel).toHaveText('取消', quick);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible(quick);

  await cancel.click(quick);
  await expect(archive).toBeFocused(quick);
  await expect(confirm).toHaveCount(0, quick);
  expect(archives).toHaveLength(0);
  expect(await kept()).toBe(200);

  await archive.click(quick);
  // A press in the first half second of the question does not count.
  await page.waitForTimeout(700);
  await confirm.click(quick);
  await expect(page.getByRole('heading', { level: 1, name: '資料表', exact: true })).toBeVisible(quick);
  await expect(page.getByRole('button', { name: new RegExp(name) })).toHaveCount(0, quick);
  expect(archives).toHaveLength(1);
  expect(await kept()).toBe(404);
});

/** Holds Enter down on `button` well past the half second in which a press does not count: the key repeats, as a held key does. */
async function holdEnter(page: Page, button: Locator) {
  await button.focus();
  await page.keyboard.down('Enter');
  for (let repeat = 0; repeat < 8; repeat += 1) {
    await page.waitForTimeout(150);
    await page.keyboard.down('Enter');
  }
  await page.keyboard.up('Enter');
}

test('holding Enter down on a delete or archive button, or on its Cancel, deletes and archives nothing', async ({ browser }) => {
  test.setTimeout(60_000);
  const { page, name, seeded } = await ownTable(browser, 'ivan', '按住不放');
  const changes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'DELETE' || request.method() === 'PATCH') changes.push(`${request.method()} ${request.url()}`);
  });
  const kept = async () => (await page.request.get(tableApiPaths.table(seeded.id))).status();

  const removeRow = page.getByRole('button', { name: '刪除第 1 列', exact: true });
  const confirmRow = page.getByRole('button', { name: '確定刪除第 1 列，不能復原', exact: true });
  await holdEnter(page, removeRow);
  await expect(confirmRow).toBeFocused();
  await holdEnter(page, page.getByRole('button', { name: '取消刪除第 1 列', exact: true }));
  await expect(removeRow).toBeFocused();
  await expect(confirmRow).toHaveCount(0);

  await page.getByRole('button', { name: '客戶的欄位設定' }).click();
  const removeColumn = page.getByRole('button', { name: '刪除欄位', exact: true });
  const confirmColumn = page.getByRole('button', { name: '確定刪除欄位與內容，不能復原', exact: true });
  await holdEnter(page, removeColumn);
  await expect(confirmColumn).toBeFocused();
  await holdEnter(page, page.getByRole('button', { name: '取消刪除欄位', exact: true }));
  await expect(removeColumn).toBeFocused();
  await expect(confirmColumn).toHaveCount(0);

  await page.getByRole('button', { name: '資料表設定' }).click();
  const archive = page.getByRole('button', { name: '封存資料表', exact: true });
  const confirmArchive = page.getByRole('button', { name: '確定封存，封存後不能復原', exact: true });
  await holdEnter(page, archive);
  await expect(confirmArchive).toBeFocused();
  await holdEnter(page, page.getByRole('button', { name: '取消封存資料表', exact: true }));
  await expect(archive).toBeFocused();
  await expect(confirmArchive).toHaveCount(0);

  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: /^客戶/ })).toHaveCount(1);
  expect(await stored(page, seeded)).toBe('範例客戶');
  expect(await kept()).toBe(200);
  expect(changes).toEqual([]);
});

test('a double press on Back to all tables keeps unsaved text: it asks first, Stay keeps the text, only a later press leaves', async ({ browser }) => {
  test.setTimeout(60_000);
  const { page, name, seeded, rowPath } = await ownTable(browser, 'gina', '連點返回');
  await page.route(rowPath, route => route.abort());
  await typeInCell(page, '連點也不丟的字');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect(unsaved(page)).toContainText('連點也不丟的字');
  const back = page.getByRole('button', { name: '← 所有資料表', exact: true });
  const leaveNow = question(page).getByRole('button', { name: '有修改還沒存到，確定離開', exact: true });

  await back.dblclick();
  await expect(question(page)).toBeVisible();
  await expect(leaveNow).toHaveClass(/\bdanger\b/);
  // The second half of a double press that lands on the question answers nothing.
  await leaveNow.dispatchEvent('click', { detail: 2 });
  await expect(question(page)).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(unsaved(page)).toContainText('連點也不丟的字');

  await question(page).getByRole('button', { name: '留下', exact: true }).click();
  await expect(question(page)).toHaveCount(0);
  await expect(back).toBeVisible();
  await expect(unsaved(page)).toContainText('連點也不丟的字');

  await back.click();
  await expect(question(page)).toBeVisible();
  // A press in the first half second of the question does not count.
  await page.waitForTimeout(700);
  await leaveNow.click();
  await expect(page.getByRole('heading', { level: 1, name: '資料表', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name })).toHaveCount(0);
  expect(await stored(page, seeded)).toBe('範例客戶');
});

/** The settings form of the open table, and its level as the server keeps it. */
function settingsOf(page: Page, id: string) {
  const quick = { timeout: 5_000 };
  const form = page.getByRole('form', { name: '資料表設定' });
  const choice = form.getByLabel('資料等級');
  const badge = page.locator('.data-table-title .kb-level');
  const now = async () => tableDetail.parse(await (await page.request.get(tableApiPaths.table(id), quick)).json());
  return {
    quick, form, choice, badge, now,
    open: async (shown: string) => {
      await page.getByRole('button', { name: '資料表設定' }).click(quick);
      await expect(choice).toHaveValue(shown, quick);
    },
    /** Someone else sets the level. The page does not know yet. */
    setElsewhere: async (level: 'internal' | 'confidential') => {
      const data = { data_level: level, expected_data_level: (await now()).data_level };
      const response = await page.request.patch(tableApiPaths.table(id), { data, ...quick });
      expect(response.status(), await response.text()).toBe(200);
    },
    readAgain: async (shown: string) => {
      await page.getByRole('button', { name: '重新整理', exact: true }).click(quick);
      await expect(badge).toHaveText(shown, quick);
    },
    /** Presses 儲存設定 with a new description and returns what was sent. */
    send: async (description: string) => {
      await form.getByLabel('說明').fill(description, quick);
      const sent = page.waitForRequest(request => request.method() === 'PATCH' && request.url().endsWith(tableApiPaths.table(id)), quick);
      await form.getByRole('button', { name: '儲存設定' }).click(quick);
      const body: unknown = (await sent).postDataJSON();
      return body;
    },
  };
}

test('saving the settings sends a level only if it differs from the one shown at opening, so a level raised elsewhere stays raised', async ({ browser }) => {
  test.setTimeout(90_000);
  // Core may lower a level, so a level sent back by mistake would be taken.
  const { page, name, seeded } = await ownTable(browser, 'alice', '等級不變');
  const { quick, form, choice, badge, now, open, setElsewhere, readAgain, send } = settingsOf(page, seeded.id);
  const save = async (description: string) => {
    const body = await send(description);
    await expect(form).toHaveCount(0, quick);
    return body;
  };

  // Changed to another level and back to the one shown at opening, while the level was raised elsewhere.
  await open('internal');
  await setElsewhere('confidential');
  await readAgain('機密');
  await expect(form).toBeVisible(quick);
  await choice.selectOption('public', quick);
  await choice.selectOption('internal', quick);
  expect(await save('改走再改回')).toEqual({ name, description: '改走再改回' });
  await readAgain('機密');
  expect((await now()).data_level).toBe('confidential');

  // The choice not touched at all, while the level was raised elsewhere.
  await setElsewhere('internal');
  await readAgain('內部');
  await open('internal');
  await setElsewhere('confidential');
  await readAgain('機密');
  await expect(form).toBeVisible(quick);
  expect(await save('只改了說明')).toEqual({ name, description: '只改了說明' });
  await readAgain('機密');
  expect((await now()).data_level).toBe('confidential');

  // A level the person does choose is still sent, with the one the form showed.
  await open('confidential');
  await choice.selectOption('internal', quick);
  expect(await save('只改了說明')).toEqual({ name, description: '只改了說明', data_level: 'internal', expected_data_level: 'confidential' });
  await expect(badge).toHaveText('內部', quick);
  expect((await now()).data_level).toBe('internal');
});

const levelChanged = '這張表的等級剛被改過，這次沒有儲存。已換成最新的等級，你填的名稱和說明還在；要改等級請重新選，再按儲存。';

test('a level changed elsewhere: the save is refused, the page shows the level as it is now, and what was typed stays', async ({ browser }, info) => {
  test.setTimeout(90_000);
  const { page, name, seeded } = await ownTable(browser, 'alice', '等級被改');
  const { quick, form, choice, badge, now, open, setElsewhere, send } = settingsOf(page, seeded.id);
  let updates = 0;
  page.on('request', request => { if (request.method() === 'PATCH') updates += 1; });
  const renamed = `${name} 新名稱`;

  await open('internal');
  await setElsewhere('confidential');
  await form.getByLabel('名稱').fill(renamed, quick);
  await choice.selectOption('public', quick);
  expect(await send('範例說明')).toEqual({ name: renamed, description: '範例說明', data_level: 'public', expected_data_level: 'internal' });

  await expect(form.getByRole('alert')).toHaveText(levelChanged, quick);
  await expect(badge).toHaveText('機密', quick);
  await expect(choice).toHaveValue('confidential', quick);
  await expect(form.getByLabel('名稱')).toHaveValue(renamed);
  await expect(form.getByLabel('說明')).toHaveValue('範例說明');
  await pictures(page, info, 'level-changed', form.getByRole('alert'), levelChanged);
  expect(await now()).toMatchObject({ name, description: '', data_level: 'confidential' });
  expect(updates).toBe(1);

  // Saving now keeps what was typed and leaves the level alone.
  expect(await send('範例說明')).toEqual({ name: renamed, description: '範例說明' });
  await expect(form).toHaveCount(0, quick);
  expect(await now()).toMatchObject({ name: renamed, description: '範例說明', data_level: 'confidential' });
});

test('the level sent as seen is the one the form opened with, also after the page has read the table again', async ({ browser }) => {
  test.setTimeout(90_000);
  const { page, name, seeded } = await ownTable(browser, 'alice', '打開時的等級');
  const { quick, form, choice, now, open, setElsewhere, readAgain, send } = settingsOf(page, seeded.id);

  await open('internal');
  await setElsewhere('confidential');
  await readAgain('機密');
  await choice.selectOption('public', quick);
  expect(await send('第一次')).toEqual({ name, description: '第一次', data_level: 'public', expected_data_level: 'internal' });
  await expect(form.getByRole('alert')).toHaveText(levelChanged, quick);
  expect((await now()).data_level).toBe('confidential');

  // The person has now been shown the level and chooses again.
  await choice.selectOption('public', quick);
  expect(await send('第二次')).toEqual({ name, description: '第二次', data_level: 'public', expected_data_level: 'confidential' });
  await expect(form).toHaveCount(0, quick);
  expect((await now()).data_level).toBe('public');
});
