import { expect, test } from '@playwright/test';

test('派工卡：發問人收回並改派、取消這一項（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });

  // 收回並改派: 小林 can no longer read it; the asker (who also dispatched it) takes it back and picks someone else.
  const quote = inbox.getByRole('article', { name: '小林讀不到的報價整理', exact: true });
  await expect(quote).toContainText('小林已經讀不到這項工作的等級');
  await quote.screenshot({ path: test.info().outputPath('s5b1-02k-reclaimable.png') });
  await quote.getByRole('button', { name: '收回並改派' }).click();
  const reclaim = quote.getByRole('form', { name: '收回並改派' });
  await expect(reclaim).toContainText('接著選新的接手人');
  await reclaim.getByRole('button', { name: '確認收回' }).click();
  const redispatch = quote.getByRole('form', { name: '改派' });
  await expect(redispatch).toBeVisible();
  await expect(quote).toContainText('你收回了這項工作。');
  await expect(redispatch.getByLabel('新的接手人').locator('option', { hasText: '小林' })).toHaveCount(0);
  await quote.screenshot({ path: test.info().outputPath('s5b1-02k-redispatch.png') });
  await redispatch.getByLabel('新的接手人').selectOption({ label: '小陳' });
  await redispatch.getByRole('button', { name: '確認改派' }).click();
  await expect(quote).toContainText('待回應');
  await expect(quote.getByRole('button', { name: '收回並改派' })).toHaveCount(0);

  // 取消這一項: the reason is required; 先不要 closes the form with nothing sent.
  const transfer = inbox.getByRole('article', { name: '核准變更接手人', exact: true });
  await transfer.getByRole('button', { name: '取消這一項' }).click();
  let cancel = transfer.getByRole('form', { name: '取消這一項' });
  await expect(cancel).toContainText('待同意的轉交申請會一併作廢');
  await expect(cancel.getByRole('button', { name: '確認取消這一項' })).toBeDisabled();
  await cancel.getByRole('button', { name: '先不要' }).click();
  await expect(cancel).toHaveCount(0);
  await expect(transfer.getByRole('button', { name: '同意轉交' })).toBeVisible();
  await transfer.getByRole('button', { name: '取消這一項' }).click();
  cancel = transfer.getByRole('form', { name: '取消這一項' });
  await cancel.getByLabel('取消原因').fill('客戶取消了這次改版。');
  await transfer.screenshot({ path: test.info().outputPath('s5b1-02k-cancel-form.png') });
  await cancel.getByRole('button', { name: '確認取消這一項' }).click();
  await expect(transfer).toContainText('你取消了這一項。原因：客戶取消了這次改版。');
  await expect(transfer.getByRole('button', { name: '同意轉交' })).toHaveCount(0);
  await transfer.screenshot({ path: test.info().outputPath('s5b1-02k-cancelled.png') });

  // The executor never gets either button.
  const mine = inbox.getByRole('article', { name: '核對交付清單', exact: true });
  await expect(mine.getByRole('button', { name: '接下' }).or(mine.getByRole('button', { name: '退回工作' })).first()).toBeVisible();
  await expect(mine.getByRole('button', { name: '取消這一項' })).toHaveCount(0);
  await expect(mine.getByRole('button', { name: '收回並改派' })).toHaveCount(0);
});
