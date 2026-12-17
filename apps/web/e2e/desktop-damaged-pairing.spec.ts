import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { desktopCalls, desktopHome } from './desktop-fake.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });
const server = 'https://brain.example.test';

test('桌面版：存的配對權杖壞了，按「清除權杖」後變回還沒配對', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, { phase: 'token_damaged', server });
  const pairing = page.getByRole('region', { name: 'Bridge 配對' });
  await expect(pairing).toContainText('配對權杖壞了');
  await expect(pairing).toContainText('解鎖鑰匙圈也沒有用');
  await page.screenshot({ path: testInfo.outputPath('pairing-damaged.png') });
  await pairing.getByRole('button', { name: '清除權杖' }).click();
  await expect(pairing).toHaveCount(0);
  expect((await desktopCalls(page)).filter(call => call.command === 'bridge_disconnect')).toHaveLength(1);
});

test('桌面版：讀不到鑰匙圈時只請人解鎖，沒有清除或中斷的按鈕', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, { phase: 'keychain_unreadable', server });
  const pairing = page.getByRole('region', { name: 'Bridge 配對' });
  await expect(pairing).toContainText('解鎖');
  await expect(pairing.getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('pairing-keychain.png') });
  expect((await desktopCalls(page)).map(call => call.command)).not.toContain('bridge_disconnect');
});
