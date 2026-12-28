// Before signing in: the start page and the download page. The first step of 用網頁版登入 is checked where focus is real.
import { expect, test } from '@playwright/test';
import type { Browser } from '@playwright/test';

import { rail } from './nav.ts';

const shots = process.env['START_PAGE_SHOTS'];
const macAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const windowsAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

async function open(browser: Browser, address: string, userAgent: string, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport, userAgent });
  const page = await context.newPage();
  await page.goto(address);
  return page;
}

test('on a Mac: the start page leads to the download page, which says the app is not open yet, and back to signing in', async ({ browser }) => {
  const page = await open(browser, '/?as=alice', macAgent);
  await expect(page.getByRole('heading', { name: 'Brain Ripple', exact: true })).toBeVisible();
  await expect(page.locator('.start-way h2')).toHaveText(['有 Apple 晶片的 Mac', '沒有 Apple 晶片的 Mac']);
  if (shots) await page.screenshot({ path: shots + '/1-start-mac.png', fullPage: true });
  await page.getByRole('link', { name: '下載 Mac App' }).click();
  await expect(page.getByRole('heading', { name: '下載 Brain Ripple Mac App' })).toBeVisible();
  await expect(page.getByText('Mac App 還沒開放下載。可以先用網頁版。')).toBeVisible();
  if (shots) await page.screenshot({ path: shots + '/2-download-mac.png', fullPage: true });
  await page.getByRole('link', { name: '用網頁版登入' }).click();
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await page.context().close();
});

test('on Windows the web version comes first, and 用網頁版登入 moves to the sign-in buttons', async ({ browser }) => {
  const page = await open(browser, '/?as=alice', windowsAgent);
  await expect(page.locator('.start-way h2')).toHaveText(['沒有 Apple 晶片的 Mac', '有 Apple 晶片的 Mac']);
  await page.getByRole('button', { name: '用網頁版登入' }).click();
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeFocused();
  if (shots) await page.screenshot({ path: shots + '/3-start-windows.png', fullPage: true });
  await page.context().close();
});

test('on a phone both pages fit the width, and the download page says the app cannot be installed there', async ({ browser }) => {
  const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const page = await open(browser, '/?as=alice', phone, { width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeInViewport();
  const tooWide = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(await tooWide()).toBe(false);
  if (shots) await page.screenshot({ path: shots + '/4-start-phone.png', fullPage: true });
  await page.goto('/?as=alice#/download');
  await expect(page.getByText('這台裝置不能安裝 Mac App。')).toBeVisible();
  expect(await tooWide()).toBe(false);
  if (shots) await page.screenshot({ path: shots + '/5-download-phone.png', fullPage: true });
  await page.context().close();
});
