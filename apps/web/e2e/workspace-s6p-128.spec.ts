import { expect, test } from '@playwright/test';

const cases = [
  { who: 'dave', tier: 'guest', levels: [] },
  { who: 'erin', tier: 'inner', levels: ['公開', '內部', '機密'] },
  { who: 'alice', tier: 'core', levels: ['公開', '內部', '機密', '極機密'] },
] as const;

for (const { who, tier, levels } of cases) {
  test(' 建立頻道只列出 ' + tier + ' 讀得到的等級，預設內部', async ({ page }) => {
    await page.goto('/?as=' + who);
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
    await page.goto('/?as=' + who + '#/new-channel');
    const form = page.getByRole('form', { name: '建立頻道' });
    if (tier === 'guest') {
      // One level only: a sentence and a hidden field, never a menu a guest could open. Wait for the sentence, not
      // 資料等級: until GET /api/me answers, the form shows the default 公開/內部 menu, and that label only proved the race.
      await expect(form).toContainText('你目前只能建立「公開」頻道', { timeout: 20_000 });
      await expect(form.getByRole('combobox', { name: /資料等級/ })).toHaveCount(0);
      await expect(form.locator('input[type=hidden][name=data_level]')).toHaveValue('public');
      return;
    }
    await expect(form).toContainText('資料等級', { timeout: 20_000 });
    const menu = form.getByRole('combobox', { name: /資料等級/ });
    await expect(menu).toHaveValue('internal');
    await expect(menu.locator('option')).toHaveText([...levels]);
  });
}
