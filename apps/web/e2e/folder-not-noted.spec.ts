import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { closeContexts } from './close-contexts.ts';
import { desktopApp } from './desktop-fake.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

const name = 'a-folder-with-a-long-name-that-has-to-fit-on-a-narrow-screen';

for (const [width, narrow] of [['wide', false], ['narrow', true]] as const) {
  test(`${width}: a folder taken back that this Mac could not write down says so, and is gone`, async ({ browser }, testInfo) => {
    const page = await desktopApp(browser, contexts, { phase: 'running', revokeNotNoted: true, folders: [
      { id: 'fld_first', name, path: `/Users/me/work/${name}`, access: 'read_write', max_data_level: 'public', agents: 'staff',
        synced_cloud: false, status: 'ok', last_used: null, created_at: '2026-01-02T03:04:05.000Z' },
    ] });
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    const section = page.getByRole('region', { name: '授權資料夾' });
    await expect(section.getByRole('listitem')).toHaveCount(1);
    await expect(section.getByRole('listitem')).toContainText(name);
    await section.getByRole('button', { name: '撤銷', exact: true }).click();
    await expect(section.getByRole('status')).toHaveText('已撤銷，新的工作不能再用。如果之前的工作在背景留下程式，重新開機可以確定停止。但這台 Mac 沒辦法留下紀錄，之後用到剛撤銷的資料夾的 MCP，可能不先問你就啟動。');
    await expect(section).toContainText('還沒有授權資料夾。');
    await expect.poll(() => section.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await section.screenshot({ path: testInfo.outputPath(`folder-not-noted-${width}.png`) });
  });
}

for (const [width, narrow] of [['wide', false], ['narrow', true]] as const) {
  test(`${width}: a folder that cannot be given while an MCP runs says what to wait for, and is not given`, async ({ browser }, testInfo) => {
    const page = await desktopApp(browser, contexts, { phase: 'running', folders: [] });
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    // The fake app picks no folders of its own: here it picks one, and refuses to give it as the App does while an MCP runs.
    await page.evaluate(path => {
      const app = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
      const others = app.invoke;
      app.invoke = (command, args) => {
        if (command === 'folder_pick') return Promise.resolve({ picked: { path, synced_cloud: false, refusal: null } });
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        return command === 'folder_add' ? Promise.reject('mcp_running') : others(command, args);
      };
    }, `/Users/me/work/${name}`);
    const section = page.getByRole('region', { name: '授權資料夾' });
    await section.getByRole('button', { name: '加入資料夾…' }).click();
    const form = section.getByRole('form', { name: '授權這個資料夾' });
    await form.getByRole('radio', { name: '讀寫' }).check();
    await form.getByRole('button', { name: '授權', exact: true }).click();
    await expect(section.getByRole('alert')).toHaveText('沒有更改：這台 Mac 上有 MCP 正在執行，現在不能讓 Agent 改資料夾。請等用到它的工作結束再試。');
    await expect(section).toContainText('還沒有授權資料夾。');
    await expect(form).toBeVisible();
    await expect.poll(() => section.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    // Tall enough for the whole form: the page scrolls inside the window.
    await page.setViewportSize({ width: narrow ? 390 : 1280, height: 1600 });
    await section.screenshot({ path: testInfo.outputPath(`folder-mcp-running-${width}.png`) });
  });
}
