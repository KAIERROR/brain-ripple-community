import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { category, sidebar, signInHere } from './nav.ts';

// A page left open keeps its live connection, and the service allows each person five: the next tests would get none.
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}

const isMe = (url: URL) => url.pathname === agentApiPaths.me;
const wide = { width: 1280, height: 800 };
const widths = [wide, { width: 390, height: 844 }];

for (const viewport of widths) {
  test(`身分讀不到時也有「停止」；外圈的人按了，伺服器拒絕，畫面說清楚沒有停掉（${String(viewport.width)} 寬）`, async ({ browser }) => {
    // Carol is in the outer tier. Every read of who she is fails before she signs in, so the page never learns it.
    const context = await browser.newContext({ viewport });
    contexts.push(context);
    const page = await context.newPage();
    let failedReads = 0;
    await page.route(isMe, async route => {
      failedReads += 1;
      await route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: '假的故障' } } });
    });
    await page.goto('/?as=carol');
    await signInHere(page);
    await expect.poll(() => failedReads).toBeGreaterThan(0);

    const stop = page.getByRole('button', { name: '停止 Agent 工作' });
    await expect(stop).toBeVisible();
    await stop.click();
    // The real server answers: Carol is not core, so it refuses and nothing stops.
    const sent = page.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.stop);
    await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停我的/ }).click();
    expect((await sent).status()).toBe(403);
    const refused = page.getByRole('alert').filter({ hasText: `只有${defaultTierLabels.core}可以停止 Agent 工作，這次沒有停掉任何工作。` });
    await expect(refused).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: /^已停止/ })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`stop-refused-${String(viewport.width)}.png`) });

    // Once the page knows she is an ordinary member, 「停止」 is gone again.
    await page.unroute(isMe);
    const known = page.waitForResponse(response => isMe(new URL(response.url())) && response.ok());
    await page.reload();
    await known;
    await expect(stop).toHaveCount(0);
    // The staff picture loads after the page. A screenshot taken before that shows an empty space in its place.
    await page.locator('.home-ask .agent-avatar img').evaluate((image: HTMLImageElement) => image.decode());
    await page.screenshot({ path: test.info().outputPath(`stop-member-${String(viewport.width)}.png`) });
  });
}

test('核心圈的人：身分還在讀時就有「停止」，讀到之後也還在', async ({ browser }) => {
  const page = await signIn(browser, 'alice', wide);
  let release: () => void = () => { /* replaced below */ };
  const held = new Promise<void>(resolve => { release = resolve; });
  let heldReads = 0;
  await page.route(isMe, async route => { heldReads += 1; await held; await route.continue(); });
  await page.reload();
  await expect.poll(() => heldReads).toBeGreaterThan(0);

  // 「＋建立部門」 is for the core tier only, so it shows once the page has taken in who Alice is, and not before.
  await category(page, '設定');
  const coreOnly = sidebar(page).getByRole('button', { name: '＋建立部門' });
  const stop = page.getByRole('button', { name: '停止 Agent 工作' });
  await expect(stop).toBeVisible();
  await expect(coreOnly).toHaveCount(0);
  // Nothing here presses a stop choice, so no work of the other tests stops.
  release();
  await expect(coreOnly).toBeVisible();
  await expect(stop).toBeVisible();
});
