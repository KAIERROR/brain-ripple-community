import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

import { rail, signInHere } from './nav.ts';

const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });
const inbox = (page: Page) => page.getByRole('region', { name: '派工卡' });
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);

test('(S5b1-F2) 正式網頁登入前後都沒有派工卡；登入前不讀派工資料，登入後只讀要我驗收的', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const reads: string[] = [];
  page.on('request', (request: Request) => {
    if (/^\/api\/.*dispatch/.test(new URL(request.url()).pathname)) reads.push(request.method() + ' ' + new URL(request.url()).pathname + new URL(request.url()).search);
  });
  await page.goto('/?as=bob');
  await expect(signInButton(page)).toBeVisible();
  await expect(inbox(page)).toHaveCount(0);
  expect(reads).toEqual([]);
  await signInHere(page);
  await expect(page.getByRole('heading', { name: /^要你處理/ })).toBeVisible();
  await expect(inbox(page)).toHaveCount(0);
  await expect.poll(() => reads[0]).toBe('GET /api/dispatch-cards?box=waiting');
  expect(reads.filter(read => !read.startsWith('GET /api/dispatch-cards'))).toEqual([]);
  await context.close();
});

test('(S5b1-F2) 派工卡預覽：沒登入看不到；登出馬上消失；換人登入看不到前一個人的處理', async ({ browser }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  const context = await browser.newContext();
  const page = await context.newPage();
  // The preview runs on its own port; the API only takes a sign-out from the web app's origin.
  const origin = new URL(configUrl('webUrl')).origin;
  await page.route('**/api/auth/sign-out', async (route) => {
    await route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), origin } }) });
  });

  await page.goto(configUrl('mockUrl'));
  await expect(signInButton(page)).toBeVisible();
  await expect(inbox(page)).toHaveCount(0);

  // Sign-in returns to the web app; the session cookie is the same host's, so the preview opens signed in.
  await page.goto('/?as=bob');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  const card = inbox(page).getByRole('article', { name: '整理訪談重點', exact: true });
  await card.getByRole('button', { name: '接下', exact: true }).click();
  await expect(card).toContainText('進行中');

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(inbox(page)).toHaveCount(0);
  await page.reload();
  await expect(signInButton(page)).toBeVisible();
  await expect(inbox(page)).toHaveCount(0);

  await page.goto('/?as=alice');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(card.getByRole('button', { name: '接下', exact: true })).toBeVisible();
  await expect(card).not.toContainText('進行中');
  await context.close();
});
