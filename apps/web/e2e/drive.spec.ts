import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';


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
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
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
});
