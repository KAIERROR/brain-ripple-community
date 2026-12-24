import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';
import { rail } from './nav.ts';


const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  return page;
}

test('a person links their own Google Drive in settings and can unlink it again', async ({ browser }) => {
  const page = await signIn(browser, 'bob');
  await page.getByRole('button', { name: '設定', exact: true }).click();
  const drive = page.getByRole('region', { name: '連結 Google Drive' });
  await expect(drive).toContainText('尚未連結');
  await drive.getByRole('button', { name: '連結 Google Drive' }).click();
  // Back from (fixture) Google on the settings page, linked read-only.
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(drive).toContainText('已連結（唯讀）');
  await expect(drive).toContainText('頻道裡的 Agent 不會讀你的 Drive');
  await drive.getByRole('button', { name: '中斷連結' }).click();
  await expect(drive).toContainText('尚未連結');
  expect(await (await page.request.get('/api/drive')).json()).toEqual({ available: true, linked: false });

  // Deleted here, but Google does not confirm: the page says so and where to finish it.
  await drive.getByRole('button', { name: '連結 Google Drive' }).click();
  await expect(drive).toContainText('已連結（唯讀）');
  await page.route('**/api/drive/link', async route => {
    if (route.request().method() !== 'DELETE') { await route.continue(); return; }
    await route.fetch();
    await route.fulfill({ json: { google_confirmed: false } });
  });
  await drive.getByRole('button', { name: '中斷連結' }).click();
  await expect(drive.getByRole('alert')).toContainText('這邊已刪除，Google 那邊沒有確認');
  await expect(drive.getByRole('alert')).toContainText('移除 Brain Ripple 的存取權');
  await expect(drive.getByRole('link', { name: 'Google 帳號的存取權頁面' })).toHaveAttribute('href', 'https://myaccount.google.com/permissions');
  await expect(drive).toContainText('尚未連結');
});
