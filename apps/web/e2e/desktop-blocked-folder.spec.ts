import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { desktopHome } from './desktop-fake.ts';
import { closeContexts } from './close-contexts.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

// Long, and with no place to break inside a name, as a folder of an Agent can be.
const path = '/Users/fake/Library/Application Support/brain-ripple-example/agents/agent_0123456789abcdefghijklmnopqrstuvwxyz0123456789/work';

for (const [size, width] of [['wide', 1280], ['narrow', 390]] as const) {
  test(`桌面版：App 自己的頁說出哪個資料夾讓本機工作沒有開始（${size}）`, async ({ browser }, testInfo) => {
    const page = await desktopHome(browser, contexts, { server: 'https://brain.example.test', blockedFolder: { why: 'git', path } });
    await page.setViewportSize({ width, height: 844 });
    const notice = page.getByRole('region', { name: '有一件本機工作沒有開始' });
    await expect(notice.getByText(path, { exact: true })).toBeVisible();
    await expect(notice).toContainText('再把 .git 移到別的地方。處理好後再交辦一次，這裡就會消失。');
    await expect(page.getByText('已連線到 brain.example.test')).toBeVisible();
    // The long place wraps and stays inside its section.
    expect(await notice.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: testInfo.outputPath(`desktop-blocked-folder-${size}.png`), fullPage: true });
  });
}
