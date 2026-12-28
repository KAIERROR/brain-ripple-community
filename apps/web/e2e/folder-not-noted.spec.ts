import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { closeContexts } from './close-contexts.ts';
import { desktopApp } from './desktop-fake.ts';
import { sidebar } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

const name = 'a-folder-with-a-long-name-that-has-to-fit-on-a-narrow-screen';

for (const [width, narrow] of [['wide', false], ['narrow', true]] as const) {
  test(`${width}: a folder taken back that this Mac could not write down says so, and is gone`, async ({ browser }, testInfo) => {
    const page = await desktopApp(browser, contexts, { phase: 'running', revokeNotNoted: true, folders: [
      { id: 'fld_one', name, path: `/Users/me/work/${name}`, access: 'read_write', max_data_level: 'public', agents: 'staff',
        synced_cloud: false, status: 'ok', last_used: null, created_at: '2026-01-02T03:04:05.000Z' },
    ] });
    if (narrow) {
      await page.setViewportSize({ width: 390, height: 844 });
      await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
    }
    const section = page.getByRole('region', { name: '授權資料夾' });
    await expect(section.getByRole('listitem')).toHaveCount(1);
    await expect(section.getByRole('listitem')).toContainText(name);
    await section.getByRole('button', { name: '撤銷', exact: true }).click();
    await expect(section.getByRole('status')).toHaveText('已撤銷。但這台 Mac 沒辦法留下紀錄，之後用到剛撤銷的資料夾的 MCP，可能不先問你就啟動。');
    await expect(section).toContainText('還沒有授權資料夾。');
    await expect.poll(() => section.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await section.screenshot({ path: testInfo.outputPath(`folder-not-noted-${width}.png`) });
  });
}
