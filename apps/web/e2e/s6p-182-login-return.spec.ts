import { expect, test } from '@playwright/test';

import { category, fromMore, rail, signInHere } from './nav.ts';

test('沒登入時開部門頁的網址：登入後停在原頁；登出再登入才回首頁', async ({ browser }) => {
  const name = `E2E回原頁${Date.now().toString(36).slice(-5)}`;
  const maker = await browser.newContext();
  const alice = await maker.newPage();
  await alice.goto('/?as=alice');
  await signInHere(alice);
  const created = await alice.request.post('/api/org-units', {
    headers: { origin: new URL(alice.url()).origin }, data: { kind: 'department', name },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json() as { id: string };
  await maker.close();

  const context = await browser.newContext();
  const page = await context.newPage();
  const deep = new RegExp(`#/org-unit/${id}$`);
  await page.goto(`/?as=alice#/org-unit/${id}`);
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await signInHere(page);
  await expect(page).toHaveURL(deep);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(page).not.toHaveURL(deep);
  await signInHere(page);
  await expect(page).not.toHaveURL(deep);
  await expect(page.getByRole('heading', { level: 1, name })).toHaveCount(0);
  await context.close();
});

test('登入失效：網址留在原頁，重新登入回到那一頁；按登出時才發現已失效，網址照樣清掉', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const signInButton = page.getByRole('button', { name: '用 Google 帳號登入' });
  await page.goto('/?as=alice');
  await signInHere(page);
  await fromMore(page, '排程');
  await expect(page).toHaveURL(/#\/.+/);
  const opened = page.url();
  await category(page, '首頁');
  await expect(page).not.toHaveURL(opened);

  // The session ends on the server (as if it expired) once 排程 is open, and only then may the page's requests go out:
  // a background one answered 401 while 首頁 was still showing would keep 首頁's address instead.
  let release: () => void = () => undefined;
  const ended = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/**', async route => { await ended; await route.continue(); });
  await fromMore(page, '排程');
  await expect(page).toHaveURL(opened);
  const signedOut = await page.request.post('/api/auth/sign-out', { headers: { origin: new URL(opened).origin }, data: {} });
  expect(signedOut.status()).toBe(200);
  release();
  await expect(signInButton).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('登入已失效，請重新登入。');
  await expect(page).toHaveURL(opened);
  await page.unroute('**/api/**');
  await signInHere(page);
  await expect(page).toHaveURL(opened);

  // Signing out when the session had already ended: the person asked to leave, so the page goes from the address.
  await page.route('**/api/auth/sign-out', route => route.fulfill({ status: 401, body: '' }), { times: 1 });
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton).toBeVisible();
  await expect(page).not.toHaveURL(/#\/.+/);
  await context.close();
});
