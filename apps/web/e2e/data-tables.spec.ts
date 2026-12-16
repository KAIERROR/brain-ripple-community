// Shared tables. The fake-data preview (VITE_CHAT_MOCK=1) covers pins and every kind of edit; the rest runs on the real
// API with several people. Fixture: Alice is core, Dave a guest, everyone else here inner.
import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { tableApiPaths, tableCreate, tableDetail, tableRowList, tableRowsPage } from '@brain-ripple/contracts/tables';
import type { tableScope } from '@brain-ripple/contracts/tables';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { z } from 'zod';
import { category, fromMore, rail, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const phone = { width: 390, height: 844 };
const unique = (name: string) => `${name} ${crypto.randomUUID().slice(0, 8)}`;
const cell = (page: Page, row: number, column: string) => page.getByRole('button', { name: `編輯第 ${String(row)} 列${column}`, exact: true });
const unsaved = (page: Page) => page.getByRole('region', { name: '還沒存到的修改' });

async function signedIn(browser: Browser, who: string, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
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
  await page.getByRole('button', { name: '釘選到左側：資料表' }).click();
  await expect(rail(page).getByRole('button', { name: '資料表' })).toBeVisible();
  await page.getByRole('button', { name: '取消釘選：資料表' }).click();
  await page.keyboard.press('Escape');
  if (await page.getByRole('list', { name: '全部大類' }).isVisible()) await category(page, '更多');
  await fromMore(page, '資料表');
  await expect(page.getByRole('heading', { level: 1, name: '資料表', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /我的待辦/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath('tables-list.png') });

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
  await page.screenshot({ path: info.outputPath('tables-grid.png') });
  await page.setViewportSize(phone);
  await page.screenshot({ path: info.outputPath('tables-grid-390.png') });
  await page.setViewportSize({ width: 1280, height: 800 });

  await addColumn(page, '備註');
  await table.getByRole('button', { name: '備註的欄位設定' }).click();
  await page.getByRole('button', { name: '刪除欄位', exact: true }).click();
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
  await addColumn(judy, '客戶');
  await addColumn(judy, '金額', '數字');
  await judy.getByRole('button', { name: /新增一列/ }).click();
  const form = judy.getByRole('form', { name: '新增一列' });
  await form.getByLabel('客戶').fill('範例客戶');
  await form.getByLabel('金額').fill('1200.5');
  await judy.getByRole('button', { name: '儲存這一列' }).click();
  await expect(cell(judy, 1, '金額')).toHaveText('1200.5');

  for (const [who, viewport] of [['bob', { width: 1280, height: 800 }], ['dave', phone]] as const) {
    const reader = await signedIn(browser, who, viewport);
    await openTable(reader, name);
    await expect(reader.getByRole('cell', { name: '範例客戶' })).toBeVisible();
    await expect(reader.getByRole('button', { name: /編輯第|刪除|新增一列|新增欄位|資料表設定|的欄位設定/ })).toHaveCount(0);
    await reader.screenshot({ path: info.outputPath(`tables-read-only-${who}.png`) });
    await reader.getByRole('button', { name: '← 所有資料表' }).click();
    await expect(reader.getByRole('button', { name: new RegExp(name) })).toBeVisible();
    // An inner member may make a table of their own; a guest may not make any.
    await expect(reader.getByRole('button', { name: '新增資料表' })).toHaveCount(who === 'bob' ? 1 : 0);
  }

  await judy.getByRole('button', { name: '資料表設定' }).click();
  await judy.getByRole('button', { name: '封存資料表' }).click();
  const confirm = judy.getByRole('button', { name: '確定封存，封存後不能復原' });
  await expect(confirm).toBeVisible();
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
  await page.screenshot({ path: info.outputPath('tables-stale-row.png') });

  await unsaved(page).getByRole('button', { name: '用我填的再存一次：客戶' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect(cell(page, 1, '客戶')).toHaveText('晚一步');
  expect(await stored(page, seeded)).toBe('晚一步');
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
  await page.screenshot({ path: info.outputPath('tables-offline-390.png') });

  await page.unroute(rowPath);
  await unsaved(page).getByRole('button', { name: '用我填的再存一次：客戶' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  expect(await stored(page, seeded)).toBe('斷線時打的字');
});

test('a channel table: every member edits cells, only the channel owner sees level, archive and column removal', async ({ browser }, info) => {
  test.setTimeout(90_000);
  const name = unique('頻道清單');
  const heidi = await signedIn(browser, 'heidi');
  const erin = await signedIn(browser, 'erin');
  const member = meView.parse(await (await erin.request.get('/api/me')).json()).user_id;
  const made = await heidi.request.post('/api/channels', {
    data: channelCreate.parse({ name: unique('表格'), visibility: 'private', data_level: 'internal', member_ids: [member] }),
  });
  expect(made.status(), await made.text()).toBe(201);
  // Erin makes the second table, so Heidi manages that one only as the owner of the channel.
  const place = { scope: 'channel' as const, channel_id: channelRecord.parse(await made.json()).id };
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
  await erin.screenshot({ path: info.outputPath('tables-agent-label.png') });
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
