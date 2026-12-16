// The table page behind sign-in: nothing is asked for before someone signs in, and nothing stays after the session ends.
import { expect, test } from '@playwright/test';
import { tableApiPaths, tableCreate, tableDetail } from '@brain-ripple/contracts/tables';

import { signInHere } from './nav.ts';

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

test('a cell saved after the session ended goes back to sign-in, and the table is gone from the page', async ({ page }) => {
  test.setTimeout(60_000);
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
  await page.getByRole('button', { name: '編輯第 1 列客戶' }).click();

  // Every other request waits from here on, so it is the save itself that meets the ended session.
  await page.route('**/api/**', async route => { if (route.request().method() === 'PATCH') await route.continue(); });
  const ended = await page.request.post('/api/auth/sign-out', { headers: { origin: new URL(page.url()).origin }, data: {} });
  expect(ended.status()).toBe(200);
  await page.getByRole('textbox', { name: '客戶' }).fill('來不及存');
  await page.getByRole('textbox', { name: '客戶' }).press('Enter');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('登入已失效，請重新登入。');
  await expect(page.getByText(name)).toHaveCount(0);
  await expect(page.getByText('範例客戶')).toHaveCount(0);
});
