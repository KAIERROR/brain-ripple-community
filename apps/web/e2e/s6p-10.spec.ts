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

test('「停止」只給核心圈：內圈和外圈看不到按鈕，直接呼叫也被拒', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await expect(alice.getByRole('button', { name: '停止 Agent 工作' })).toBeVisible();
  for (const who of ['bob', 'carol']) {
    const page = await signIn(browser, who);
    // While /api/me is still being read the button shows to everyone (stopShown); once the answer is in, it is gone.
    await expect(page.getByRole('button', { name: '設定', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '停止 Agent 工作' })).toHaveCount(0);
    const origin = new URL(page.url()).origin;
    for (const scope of ['mine', 'tenant']) {
      expect((await page.request.post('/api/stop', { headers: { origin }, data: { scope } })).status(), who + ' ' + scope).toBe(403);
    }
  }
});
