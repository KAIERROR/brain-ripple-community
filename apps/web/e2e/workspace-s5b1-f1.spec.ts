import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

import { category, sidebar, signInHere } from './nav.ts';

const run = Date.now().toString(36).slice(-5);
const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });

test('(S5b1-F1) 沒登入打開部門或專案的網址只看到登入頁、不讀單位資料；登入後同一個網址照常打開', async ({ browser }) => {
  test.setTimeout(90_000); // Two people's browsers and one unit made.
  const name = `E2E登入${run}`;

  // Alice makes a department, so there is a real unit id to open.
  const owner = await browser.newContext();
  const alice = await owner.newPage();
  await alice.goto('/?as=alice');
  await signInHere(alice);
  await category(alice, '設定');
  await sidebar(alice).getByRole('button', { name: '＋建立部門' }).click();
  const form = alice.getByRole('form', { name: '建立部門' });
  await form.getByLabel('名稱').fill(name);
  await form.getByLabel('說明').fill('E2E 部門（假資料）');
  await form.getByRole('button', { name: '建立部門' }).click();
  await expect(alice.getByRole('heading', { level: 1, name })).toBeVisible();
  const id = decodeURIComponent(alice.url().split('/').pop() ?? '');
  expect(id).not.toBe('');
  await owner.close();

  // A browser that has not signed in.
  const fresh = await browser.newContext();
  const page = await fresh.newPage();
  const unitReads: string[] = [];
  page.on('request', (request: Request) => {
    if (new URL(request.url()).pathname.startsWith('/api/org-units')) unitReads.push(request.method() + ' ' + request.url());
  });
  for (const hash of ['#/org-units', '#/new-org-unit/project', `#/org-unit/${encodeURIComponent(id)}`]) {
    await page.goto('/?as=alice' + hash);
    await expect(signInButton(page)).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name })).toHaveCount(0);
    await expect(page.getByRole('form', { name: '建立專案' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '封存部門' })).toHaveCount(0);
  }
  expect(unitReads).toEqual([]);

  // After signing in (sign-in returns to the home page, as for every address on main), the same address opens the unit.
  await signInHere(page);
  await page.goto('/?as=alice' + `#/org-unit/${encodeURIComponent(id)}`);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('button', { name: '封存部門' })).toBeVisible();
  expect(unitReads.length).toBeGreaterThan(0);
  await fresh.close();
});
