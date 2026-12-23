import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { desktopCalls, desktopHome } from './desktop-fake.ts';
import { closeContexts } from './close-contexts.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));
const server = 'https://brain.example.test';
const vaultOf = (page: Page) => page.getByRole('region', { name: '密碼庫' });
const opened = async (page: Page) => (await desktopCalls(page)).filter(call => call.command === 'vault_open');

const sizes = [['wide', { width: 1280, height: 900 }], ['narrow', { width: 390, height: 844 }]] as const;
for (const [name, viewport] of sizes) {
  test(`桌面版首頁的密碼庫（${name}）：按一次只開一次，並說明視窗開在哪裡`, async ({ browser }, testInfo) => {
    const page = await desktopHome(browser, contexts, { phase: 'running', server, vault: 'open' });
    await page.setViewportSize(viewport);
    const vault = vaultOf(page);
    const button = vault.getByRole('button', { name: '打開密碼庫' });
    await expect(button).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`vault-${name}.png`), fullPage: true });
    await button.click();
    await expect(vault.getByRole('status')).toContainText('密碼庫已在另一個視窗打開');
    await expect(button).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`vault-${name}-open.png`), fullPage: true });
    expect(await opened(page)).toHaveLength(1);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'the page must not scroll sideways').toBeLessThanOrEqual(0);
  });
}

test('桌面版首頁的密碼庫：登入的人不是配對的人時，說明原因', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, { phase: 'running', server, vault: 'not_signed_in' });
  const vault = vaultOf(page);
  await vault.getByRole('button', { name: '打開密碼庫' }).click();
  await expect(vault.getByRole('alert')).toContainText('還沒確認登入的是配對這台 Mac 的人');
  await expect(vault.getByRole('status')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('vault-not-signed-in.png'), fullPage: true });
});

for (const [name, viewport] of sizes) {
  test(`桌面版首頁的密碼庫（${name}）：自己加的 MCP 伺服器在跑時不打開，並說明怎麼辦`, async ({ browser }, testInfo) => {
    const page = await desktopHome(browser, contexts, { phase: 'running', server, vault: 'vault_in_use' });
    await page.setViewportSize(viewport);
    const vault = vaultOf(page);
    await expect(vault).toContainText('也不能用你自己加的本機 MCP 伺服器（由 App 啟動，或用 localhost 這類本機網址連線）');
    const button = vault.getByRole('button', { name: '打開密碼庫' });
    await button.click();
    await expect(vault.getByRole('alert')).toContainText('所以先不打開密碼庫。等用到它的工作做完，或先停掉那個工作，再按一次。');
    await expect(vault.getByRole('status')).toHaveCount(0);
    await expect(button).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`vault-${name}-in-use.png`), fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'the page must not scroll sideways').toBeLessThanOrEqual(0);
  });
}

test('桌面版首頁的密碼庫：還沒配對時沒有這一區', async ({ browser }) => {
  const page = await desktopHome(browser, contexts, { phase: 'not_paired', server });
  await expect(page.getByRole('status').filter({ hasText: '已連線到' })).toBeVisible();
  // The page asks once a second: at the second question the first answer is on the page.
  await expect.poll(async () => (await desktopCalls(page)).filter(call => call.command === 'bridge_status').length)
    .toBeGreaterThan(1);
  await expect(vaultOf(page)).toHaveCount(0);
});
