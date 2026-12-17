// The table page behind sign-in: nothing is asked for before someone signs in, and nothing stays after the session ends.
import { expect, test } from '@playwright/test';
import { tableApiPaths, tableCreate, tableDetail } from '@brain-ripple/contracts/tables';
import type { Page, Route } from '@playwright/test';

import { fromMore, signInHere } from './nav.ts';

test('a table address opened while signed out asks to sign in first, then opens the tables', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', request => { asked.push(new URL(request.url()).pathname); });
  await page.goto('/?as=frank#/tables');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '資料表' })).toHaveCount(0);
  expect(asked.filter(path => path.startsWith(tableApiPaths.tables))).toEqual([]);

  await signInHere(page);
  await expect(page).toHaveURL(/#\/tables$/);
  await expect(page.getByRole('heading', { level: 1, name: '資料表', exact: true })).toBeVisible();
  await expect.poll(() => asked.includes(tableApiPaths.tables)).toBe(true);
});

/** Signs Grace in and opens a new personal table with one row, 範例客戶. Realtime never reaches the server: its heartbeat
 *  closes the socket of an ended session (4401), which signs the page out on its own, so a save that missed the 401 would
 *  still pass whenever the heartbeat came first. Cut off before the page opens it, as an open socket is not routed. */
async function openOwnTable(page: Page) {
  await page.routeWebSocket(/\/api\/realtime/, () => undefined);
  await page.goto('/?as=grace#/tables');
  await signInHere(page);
  const name = `登入到期 ${crypto.randomUUID().slice(0, 8)}`;
  const created = await page.request.post(tableApiPaths.tables, { data: tableCreate.parse({
    name, scope: 'personal', data_level: 'internal', columns: [{ name: '客戶', kind: 'text', position: 0 }],
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const table = tableDetail.parse(await created.json());
  const added = await page.request.post(tableApiPaths.rows(table.id), { data: { rows: [{ [table.columns[0]?.id ?? '']: '範例客戶' }] } });
  expect(added.status(), await added.text()).toBe(201);
  await page.reload();
  await page.getByRole('button', { name: new RegExp(name) }).click();
  return name;
}

async function endSession(page: Page) {
  // Every other request waits from here on and realtime is cut off (openOwnTable), so it is the save itself that meets
  // the ended session.
  await page.route('**/api/**', async route => { if (route.request().method() === 'PATCH') await route.continue(); });
  const ended = await page.request.post('/api/auth/sign-out', { headers: { origin: new URL(page.url()).origin }, data: {} });
  expect(ended.status()).toBe(200);
}

test('a cell saved after the session ended goes back to sign-in, and the table is gone from the page', async ({ page }) => {
  test.setTimeout(60_000);
  const name = await openOwnTable(page);
  await page.getByRole('button', { name: '編輯第 1 列客戶' }).click();

  await endSession(page);
  await page.getByRole('textbox', { name: '客戶' }).fill('來不及存');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('登入已失效，請重新登入。');
  await expect(page.getByText(name)).toHaveCount(0);
  await expect(page.getByText('範例客戶')).toHaveCount(0);
});

test('an ended session does not wait for an unsaved edit: the question and the typed text are gone too', async ({ page }) => {
  test.setTimeout(60_000);
  const name = await openOwnTable(page);
  const offline = '**/api/tables/*/rows/*';
  const abort = (route: Route) => route.request().method() === 'PATCH' ? route.abort() : route.continue();
  await page.route(offline, abort);
  await page.getByRole('button', { name: '編輯第 1 列客戶' }).click();
  await page.getByRole('textbox', { name: '客戶' }).fill('來不及存');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  const unsaved = page.getByRole('region', { name: '還沒存到的修改' });
  await expect(unsaved).toContainText('來不及存');
  await fromMore(page, '排程');
  const question = page.getByRole('alertdialog', { name: '確認離開資料表' });
  await expect(question).toBeVisible();

  await page.unroute(offline, abort);
  await endSession(page);
  await unsaved.getByRole('button', { name: '用我填的再存一次：客戶' }).click();
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(question).toHaveCount(0);
  for (const text of [name, '來不及存', '範例客戶']) await expect(page.getByText(text)).toHaveCount(0);
});
