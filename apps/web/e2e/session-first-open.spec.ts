import { expect, test } from '@playwright/test';
import { bridgePaths } from '@brain-ripple/contracts/bridge';

import { rail, signInHere } from './nav.ts';

// Every other test starts as a browser that was here before (playwright.config.ts).
test.use({ storageState: { cookies: [], origins: [] } });

test('第一次登入先打開「我的幕僚」；登出後整個對話消失，再登入就打開首頁', async ({ page }) => {
  // FAKE: this person has no computer with an AI. The rest is the server's.
  await page.route(url => url.pathname === bridgePaths.pair, route => route.fulfill({ json: { items: [] } }));
  const staff = page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true });

  await page.goto('/?as=alice');
  await signInHere(page);
  await expect(staff).toBeVisible();
  await expect(page).toHaveURL(/#\/staff$/);
  await expect(page.getByRole('list', { name: '上手步驟' })).toBeVisible();

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await expect(staff).toHaveCount(0);
  await expect(page.getByRole('list', { name: '上手步驟' })).toHaveCount(0);

  await page.goto('/?as=alice');
  await signInHere(page);
  await expect(page.getByRole('link', { name: '全部工作項和決策' })).toBeVisible();
  await expect(page).not.toHaveURL(/#\/staff$/);
});
