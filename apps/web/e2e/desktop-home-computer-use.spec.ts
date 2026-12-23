import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { desktopCalls, desktopHome } from './desktop-fake.ts';
import { closeContexts } from './close-contexts.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

test('桌面版：App 自己的頁在伺服器表單上面顯示 Computer Use 設定，並說明允許清單在哪裡', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, {
    server: 'https://brain.example.test',
    computerUse: {
      status: { screen_recording: 'granted', accessibility: 'not_granted', enabled: false, browser: 'agent_profile', supported: true },
      apps: [
        { bundle_id: 'com.apple.Safari', name: 'Safari', decision: 'allow', fixed: null },
        { bundle_id: 'com.apple.Passwords', name: '密碼', decision: 'deny', fixed: 'passwords' },
      ],
    },
  });
  const settings = page.getByRole('region', { name: 'Computer Use 和瀏覽器' });
  await expect(settings.getByRole('switch', { name: '允許 Computer Use' })).toBeDisabled();
  await expect(settings.getByRole('list', { name: 'macOS 權限' }).getByRole('button', { name: '打開系統設定' })).toHaveCount(1);
  await expect(settings.getByRole('combobox', { name: 'Safari 的設定' })).toHaveValue('allow');
  await expect(settings).toContainText('「這次對話都允許」的清單在伺服器網頁的「設定 › 這台 Mac › Computer Use」，要收回請到那裡。');
  await expect(settings.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('已連線到 brain.example.test')).toBeVisible();
  const [first, second] = await Promise.all([settings.boundingBox(), page.getByText('已連線到 brain.example.test').boundingBox()]);
  expect((first?.y ?? 0) + (first?.height ?? 0)).toBeLessThanOrEqual(second?.y ?? 0);
  await page.screenshot({ path: testInfo.outputPath('desktop-home-computer-use.png'), fullPage: true });
  // Opening the page only reads the settings.
  expect((await desktopCalls(page)).map(call => call.command).filter(command => /^(computer_use|open_system)/.test(command)))
    .toEqual(['computer_use_get']);
});
