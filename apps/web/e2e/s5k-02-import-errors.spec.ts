import { expect, test } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { kbApiPaths, kbSourceList } from '@brain-ripple/contracts/kb';
import type { KbSource } from '@brain-ripple/contracts/kb';
import { fromMore } from './nav.ts';

test('an import that did not finish says why on 「來源」, and that GitHub stays the source', async ({ page }) => {
  await page.goto('/?as=alice');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  const me = meView.parse(await (await page.request.get('/api/me')).json());
  const fake = (id: string, name: string, lastError: KbSource['last_error'], importError = lastError): KbSource => ({
    id, name, repo: 'belltech/e2e-fake-vault', branch: 'main', sync_user_id: me.user_id, interval_minutes: 60,
    status: lastError ? 'failed' : 'idle', head_commit: null, last_synced_at: null, last_error: lastError,
    web_url: 'https://github.com/belltech/e2e-fake-vault', created_at: new Date().toISOString(), canonical: 'github',
    imported_at: null, imported_commit: null, import_error: importError,
  });
  const sources = kbSourceList.parse({ items: [
    fake('kbs_e2e_s5k02_large', '範例筆記（有大檔）', 'import_incomplete'),
    fake('kbs_e2e_s5k02_empty', '範例筆記（沒有 Markdown）', 'import_empty'),
    fake('kbs_e2e_s5k02_later', '範例筆記（之後又同步）', null, 'import_incomplete'),
  ] });
  await page.route(url => url.pathname === kbApiPaths.sources, route => route.fulfill({ json: sources }));
  await page.route(url => /^\/api\/kb\/sources\/kbs_e2e_s5k02_[a-z]+\/runs$/.test(url.pathname),
    route => route.fulfill({ json: { items: [] } }));

  await fromMore(page, '知識庫');
  await page.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '知識庫', exact: true }).click();
  const panel = page.getByRole('region', { name: '來源' });
  const large = panel.locator('[data-source="kbs_e2e_s5k02_large"]');
  const empty = panel.locator('[data-source="kbs_e2e_s5k02_empty"]');
  const later = panel.locator('[data-source="kbs_e2e_s5k02_later"]');
  await expect(large).toContainText('同步失敗（有檔案超過 1 MiB 或是捷徑（symlink），匯入沒有完成，仍以 GitHub 為準；檔名寫在同步那台電腦的 Bridge 紀錄）');
  await expect(empty).toContainText('同步失敗（分支裡沒有可匯入的 Markdown 檔（沒有 .md，或全在「不給 AI 用」清單裡），匯入沒有完成，仍以 GitHub 為準）');
  // The same reason is not repeated on its own line while it is also the latest run's error.
  await expect(large.locator('[data-import-error]')).toHaveCount(0);
  await expect(later).toContainText('已同步');
  await expect(later.locator('[data-import-error]')).toHaveText('上次匯入沒有完成：有檔案超過 1 MiB 或是捷徑（symlink），匯入沒有完成，仍以 GitHub 為準；檔名寫在同步那台電腦的 Bridge 紀錄');
  await panel.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: test.info().outputPath('s5k-02-import-errors.png') });
});
