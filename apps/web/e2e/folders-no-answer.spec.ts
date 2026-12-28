import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { closeContexts } from './close-contexts.ts';
import { desktopApp, desktopCalls } from './desktop-fake.ts';
import { sidebar } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

const folder = (name: string): DesktopOutput<'folders_list'>['items'][number] => ({
  id: `fld_${name}`, name, path: `/Volumes/${name}`, access: 'read_write', max_data_level: 'public', agents: 'staff',
  synced_cloud: false, status: 'ok', last_used: null, created_at: '2026-01-02T03:04:05.000Z',
});

test('桌面版：資料夾一直沒有回應時，清單照樣在，按「撤銷」就撤銷', async ({ browser }, testInfo) => {
  const page = await desktopApp(browser, contexts, { phase: 'running', statusesWait: true, folders: [folder('stuck'), folder('other')] });
  const section = page.getByRole('region', { name: '授權資料夾' });
  const rows = section.getByRole('list', { name: '已授權的資料夾' }).getByRole('listitem');
  const noStatus = section.getByRole('alert').filter({ hasText: '現在讀不到資料夾的狀態，不知道還有沒有工作在用。清單上的資料夾照樣可以撤銷。' });
  await expect(rows).toHaveCount(2);
  for (const name of ['stuck', 'other']) await expect(rows.filter({ hasText: name })).toContainText('還沒讀到狀態');
  await expect(noStatus).toHaveCount(0);

  await page.evaluate(() => { (window as unknown as { __failFolders: () => void }).__failFolders(); });
  await expect(noStatus).toBeVisible();
  for (const name of ['stuck', 'other']) await expect(rows.filter({ hasText: name })).toContainText('讀不到狀態');
  await expect(section.getByRole('button', { name: '全部撤銷' })).toBeVisible();
  await section.screenshot({ path: testInfo.outputPath('folders-no-status-wide.png') });

  const wide = page.viewportSize();
  if (!wide) throw new Error('no viewport to go back to');
  await page.setViewportSize({ width: 390, height: 844 });
  await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
  await expect(noStatus).toBeVisible();
  for (const name of ['stuck', 'other']) await expect(rows.filter({ hasText: name })).toContainText('讀不到狀態');
  await expect.poll(() => section.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await section.screenshot({ path: testInfo.outputPath('folders-no-status-narrow.png') });
  await page.setViewportSize(wide);

  await rows.filter({ hasText: 'stuck' }).getByRole('button', { name: '撤銷' }).click();
  await expect(section.getByRole('status')).toHaveText('已撤銷，立即生效。');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('other');
  // The list is read again after that, and its statuses do not come either.
  await expect(rows).toContainText('還沒讀到狀態');
  await page.evaluate(() => { (window as unknown as { __failFolders: () => void }).__failFolders(); });
  await expect(noStatus).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(section.getByRole('status')).toHaveText('已撤銷，立即生效。');
  expect((await desktopCalls(page)).filter(call => call.command === 'folder_revoke').map(call => call.args))
    .toEqual([{ input: { id: 'fld_stuck', all: false, confirm: false } }]);
});
