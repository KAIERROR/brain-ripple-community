import { expect, test } from '@playwright/test';

test('派工卡 B15 等核准標籤、B16 失敗再試、B17 已停止、首頁確認卡（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });

  // 首頁確認卡 comes first.
  await expect(inbox.getByRole('article').first()).toHaveAccessibleName('確認待派出的工作');
  const confirm = inbox.getByRole('article', { name: '確認待派出的工作', exact: true });
  await expect(confirm).toContainText('超過了你設的自動派工上限');
  await confirm.screenshot({ path: test.info().outputPath('s5b1-02e-confirm.png') });

  const waiting = inbox.getByRole('article', { name: '上層等核准時的資料整理', exact: true });
  await expect(waiting).toContainText('上層工作等核准');
  await expect(waiting.getByRole('button', { name: '完成，請驗收' })).toBeVisible();
  await waiting.screenshot({ path: test.info().outputPath('s5b1-02e-wait.png') });

  // B16: the first try fails; the reason stays in the form and 再試一次 sends it.
  const flaky = inbox.getByRole('article', { name: '示範：第一次操作會失敗', exact: true });
  await flaky.getByRole('button', { name: '退回工作' }).click();
  const form = flaky.getByRole('form', { name: '退回工作' });
  await form.getByLabel('原因').fill('這週沒有時間');
  await form.getByRole('button', { name: '確認退回' }).click();
  const alert = flaky.getByRole('alert');
  await expect(alert).toContainText('操作沒有成功。你填的內容還在。');
  await expect(form.getByLabel('原因')).toHaveValue('這週沒有時間');
  await flaky.screenshot({ path: test.info().outputPath('s5b1-02e-fail.png') });
  await alert.getByRole('button', { name: '再試一次' }).click();
  await expect(flaky).toContainText('已退回');
  await expect(flaky.getByRole('alert')).toHaveCount(0);

  // B17: stopped, the transfer request is void, 知道了 hides it.
  const stopped = inbox.getByRole('article', { name: '撤回已取消的工作', exact: true });
  await expect(stopped).toContainText('待同意的轉交申請已一併作廢');
  await stopped.screenshot({ path: test.info().outputPath('s5b1-02e-stop.png') });
  await stopped.getByRole('button', { name: '知道了' }).click();
  await expect(stopped).toHaveCount(0);
});
