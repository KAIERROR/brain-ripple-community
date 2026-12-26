import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { bridgePaths } from '@brain-ripple/contracts/bridge';
import { desktopApp, everyBridge } from './desktop-fake.ts';
import { sidebar } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const activeNamed = async (page: Page, device: string) =>
  (await everyBridge(page)).filter(bridge => bridge.revoked_at === null && bridge.device_name === device);
const unique = (label: string) => `Bob 的 MacBook（${label} ${String(Date.now())}）`;
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __desktopCalls: { command: string; args: unknown }[] }).__desktopCalls);
const pair = async (page: Page, device: string) => {
  await page.getByLabel('裝置名稱').fill(device);
  await page.getByRole('button', { name: '連接這台電腦' }).click();
};
// The fake answers only the pairing commands, so the page's other desktop sections show their own alerts: look for
// the pairing one by its words, and make sure the generic fallback is not what the person reads.
const pairingSaid = async (page: Page, words: string) => {
  await expect(page.getByRole('alert').filter({ hasText: words })).toHaveText(words);
  await expect(page.getByRole('alert').filter({ hasText: '目前無法完成' })).toHaveCount(0);
};

test('桌面版：這台 Mac 已經配對，按配對只說明怎麼中斷，伺服器不多出裝置', async ({ browser }, testInfo) => {
  const page = await desktopApp(browser, contexts, { phase: 'running' });
  const device = unique('已配對');
  await pair(page, device);
  await pairingSaid(page, '這台 Mac 已經配對。要換帳號，請先從選單「Brain Ripple → 伺服器與桌面設定…」中斷配對。');
  expect((await everyBridge(page)).filter(bridge => bridge.device_name === device)).toHaveLength(0);
  expect((await calls(page)).map(call => call.command)).not.toContain('bridge_connect');
  await page.screenshot({ path: testInfo.outputPath('s6p-32-already-paired.png') });
});

for (const [why, refuse, picture] of [
  ['存權杖', '讀不到鑰匙圈，沒有配對。請確認鑰匙圈已解鎖，再試一次。', 'pairing-refused'],
  ['沒通過 Touch ID 的配對', '沒有通過 Touch ID 或密碼確認，沒有配對。', 'pairing-no-touch-id'],
] as const) {
  test(`桌面版：App 拒絕${why}時顯示它的原因，剛建的裝置被撤銷`, async ({ browser }, testInfo) => {
    const page = await desktopApp(browser, contexts, { phase: 'not_paired', refuse });
    const device = unique(why);
    await pair(page, device);
    await pairingSaid(page, refuse);
    // The server did make the device, then the page revoked it.
    const made = (await everyBridge(page)).filter(bridge => bridge.device_name === device);
    expect(made).toHaveLength(1);
    expect(made[0]?.revoked_at).not.toBeNull();
    expect(await activeNamed(page, device)).toHaveLength(0);
    await expect(page.getByTestId('bridge-token')).toHaveCount(0);
    const said = page.getByRole('alert').filter({ hasText: refuse });
    for (const [width, height, suffix] of [[1280, 720, ''], [390, 844, '-phone']] as const) {
      await page.setViewportSize({ width, height });
      // At phone width an open second column lies over the page.
      const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
      if (await close.isVisible()) await close.click();
      await said.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
      await expect(said).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath(picture + suffix + '.png') });
    }
  });
}

test('桌面版：還沒配對的 Mac，權杖交給 App，不出現在畫面上', async ({ browser }, testInfo) => {
  const page = await desktopApp(browser, contexts, { phase: 'not_paired' });
  const device = unique('新配對');
  await pair(page, device);
  await expect(page.getByRole('status').filter({ hasText: '連接到這個 App' })).toContainText(device);
  await expect(page.getByTestId('bridge-token')).toHaveCount(0);
  const connect = (await calls(page)).find(call => call.command === 'bridge_connect');
  expect(connect?.args).toMatchObject({
    token: expect.stringMatching(/^[\w-]{32,128}$/), bridge_id: expect.stringMatching(/^brg_/), tenant_id: expect.stringMatching(/^tnt_/),
    user_id: expect.stringMatching(/^usr_/),
  });
  const added = await activeNamed(page, device);
  expect(added).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath('s6p-32-paired.png') });
  // Leave Bob as he was.
  if (added[0]) await page.request.delete(`${bridgePaths.pair}/${added[0].id}`);
});

test('桌面版：解除配對後鑰匙圈沒刪掉 MCP 金鑰，設定頁會說，而且照樣可以重新配對', async ({ browser }, testInfo) => {
  const page = await desktopApp(browser, contexts, { phase: 'not_paired', keysLeft: true });
  const told = page.getByRole('status').filter({ hasText: '金鑰還沒刪掉' });
  await expect(told).toContainText('下次開啟 Brain Ripple 時會自動再刪一次');
  await expect(page.getByText('這台電腦還沒有連線。')).toBeVisible();
  // The state stays on the settings page; the app's own settings form is only on the app's own page.
  await expect(page.getByRole('region', { name: '應用行為' })).toHaveCount(0);
  await page.getByLabel('裝置名稱').fill(unique('金鑰沒刪掉'));
  await expect(page.getByRole('button', { name: '連接這台電腦' })).toBeEnabled();
  await told.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('mcp-keys-left.png') });
});

test('桌面版：重新配對後舊的 MCP 金鑰還沒刪掉，設定頁說下次中斷配對時會一起刪', async ({ browser }, testInfo) => {
  const page = await desktopApp(browser, contexts, { phase: 'running', keysLeft: true });
  const told = page.getByRole('status').filter({ hasText: '金鑰還沒刪掉' });
  await expect(told).toContainText('下次中斷配對或變更伺服器時會一起刪掉');
  await expect(told).not.toContainText('下次開啟');
  await told.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('mcp-keys-left-paired.png') });
});

test('桌面版：有些金鑰沒能從舊的位置搬過來，設定頁會說，擴充工具不能用時請人關掉再打開', async ({ browser }, testInfo) => {
  const page = await desktopApp(browser, contexts, { phase: 'running', keysNotMoved: true });
  const told = page.getByRole('status').filter({ hasText: '還留在舊的位置' });
  await expect(told).toContainText('如果有擴充工具不能用，請到設定的「擴充工具（進階）」把它關掉再打開');
  await told.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('keys-not-moved.png') });
});
