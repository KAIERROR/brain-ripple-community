import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { kbApiPaths, kbSourceList } from '@brain-ripple/contracts/kb';
import type { KbSource } from '@brain-ripple/contracts/kb';
import { fromMore } from './nav.ts';

test('a source with files above what a personal space\'s owner may read says what came of the rest, wide and narrow', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?as=alice');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  const me = meView.parse(await (await page.request.get('/api/me')).json());
  const fake = (id: string, name: string, status: KbSource['status'], lastError: KbSource['last_error'],
    importError: KbSource['last_error'] = null): KbSource => ({
    id, name, repo: 'belltech/e2e-fake-vault', branch: 'main', sync_user_id: me.user_id, interval_minutes: 60,
    status, head_commit: null, last_synced_at: null, last_error: lastError,
    web_url: 'https://github.com/belltech/e2e-fake-vault', created_at: new Date().toISOString(), canonical: 'github',
    imported_at: null, imported_commit: null, import_error: importError,
  });
  const sources = kbSourceList.parse({ items: [
    fake('kbs_e2e_above_sync', '範例筆記（平常同步）', 'idle', 'above_owner_level'),
    fake('kbs_e2e_above_import', '範例筆記（匯入）', 'failed', 'import_above_owner_level', 'import_above_owner_level'),
    fake('kbs_e2e_above_later', '範例筆記（之後又同步）', 'idle', null, 'import_above_owner_level'),
  ] });
  await page.route(url => url.pathname === kbApiPaths.sources, route => route.fulfill({ json: sources }));
  await page.route(url => /^\/api\/kb\/sources\/kbs_e2e_above_[a-z]+\/runs$/.test(url.pathname),
    route => route.fulfill({ json: { items: [] } }));

  await fromMore(page, '知識庫');
  await page.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '知識庫', exact: true }).click();
  const panel = page.getByRole('region', { name: '來源' });
  const synced = panel.locator('[data-source="kbs_e2e_above_sync"]');
  const imported = panel.locator('[data-source="kbs_e2e_above_import"]');
  const later = panel.locator('[data-source="kbs_e2e_above_later"]');
  const leftOut = '有檔案的等級高於個人空間擁有者能看的等級，這些檔案沒有同步進來，其他照常同步';
  const noneTaken = '有檔案的等級高於個人空間擁有者能看的等級，匯入沒有完成，仍以 GitHub 為準';
  for (const [name, width, height] of [['wide', 1280, 800], ['narrow', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    // An everyday sync goes on without those files, so it does not read as a failed one.
    await expect(synced).toContainText('已同步（' + leftOut + '）');
    await expect(synced).not.toContainText('同步失敗');
    await expect(imported).toContainText('同步失敗（' + noneTaken + '）');
    await expect(imported.locator('[data-import-error]')).toHaveCount(0);
    await expect(later.locator('[data-import-error]')).toHaveText('上次匯入沒有完成：' + noneTaken);
    // The server keeps only how many files: there is no name to show.
    await expect(panel).not.toContainText('.md');
    for (const row of [synced, imported, later]) {
      await row.scrollIntoViewIfNeeded();
      expect(await row.evaluate(node => node.scrollWidth - node.clientWidth), name).toBeLessThanOrEqual(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), name).toBeLessThanOrEqual(0);
    await panel.screenshot({ path: test.info().outputPath('kb-above-owner-level-' + name + '.png') });
  }
});
