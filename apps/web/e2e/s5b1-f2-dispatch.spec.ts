import { expect, test } from '@playwright/test';

test('派工卡預覽可以接下、申請轉交、撤回、退回', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });
  await expect(inbox.getByText('示範資料')).toBeVisible();

  const card = inbox.getByRole('article', { name: '整理訪談重點', exact: true });
  await card.getByText('查看上層工作').click();
  await expect(card.getByText('整理使用者訪談')).toBeVisible();
  await card.getByRole('button', { name: '接下', exact: true }).click();
  await expect(card).toContainText('進行中');
  await card.getByRole('button', { name: '申請轉交' }).click();
  const transfer = card.getByRole('form', { name: '申請轉交' });
  await transfer.getByLabel('接手人').selectOption({ label: '小林' });
  await expect(transfer.getByRole('button', { name: '送出申請' })).toBeDisabled();
  await transfer.getByLabel('原因').fill('同一份訪談資料');
  await transfer.getByRole('button', { name: '送出申請' }).click();
  await expect(card).toContainText('轉交待同意');
  await expect(card).toContainText('目前仍由');
  await card.getByRole('button', { name: '撤回申請' }).click();
  await expect(card).toContainText('進行中');
  await card.getByRole('button', { name: '退回工作' }).click();
  const back = card.getByRole('form', { name: '退回工作' });
  await back.getByLabel('原因').fill('缺少訪談逐字稿');
  await back.getByRole('button', { name: '確認退回' }).click();
  await expect(card).toContainText('已退回');
  await expect(card).toContainText('缺少訪談逐字稿');
});

test('派工卡預覽：完成請驗收、同意轉交、確認派工，旁觀者沒有按鈕', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });
  await expect(inbox.getByText('示範資料')).toBeVisible();
  await inbox.screenshot({ path: test.info().outputPath('s5b1-f2-inbox.png') });

  const waiting = inbox.getByRole('article', { name: '更新專案資料', exact: true });
  await expect(waiting.getByRole('button', { name: '撤回申請' })).toBeVisible();
  await expect(waiting.getByRole('button', { name: '退回工作' })).toHaveCount(0);
  await expect(waiting).toContainText('要退回，請先撤回轉交申請。');

  const doing = inbox.getByRole('article', { name: '核對交付清單', exact: true });
  await doing.getByRole('button', { name: '完成，請驗收' }).click();
  const handIn = doing.getByRole('form', { name: '送出驗收' });
  await expect(handIn.getByRole('button', { name: '送出驗收' })).toBeDisabled();
  await handIn.getByLabel('成果摘要').fill('清單已核對');
  await doing.screenshot({ path: test.info().outputPath('s5b1-f2-hand-in.png') });
  await handIn.getByRole('button', { name: '送出驗收' }).click();
  await expect(doing).toContainText('待驗收');
  await expect(doing).toContainText('3 天沒有回覆會自動驗收');

  const own = inbox.getByRole('article', { name: '自己提問也自己接手的工作', exact: true });
  await own.getByRole('button', { name: '申請轉交' }).click();
  const transfer = own.getByRole('form', { name: '申請轉交' });
  await transfer.getByLabel('接手人').selectOption({ label: '小林' });
  await transfer.getByLabel('原因').fill('小林比較熟');
  await transfer.getByRole('button', { name: '送出申請' }).click();
  await expect(own).toContainText('等你同意');
  await own.screenshot({ path: test.info().outputPath('s5b1-f2-self-decide.png') });
  await own.getByRole('button', { name: '同意轉交' }).click();
  await expect(own).toContainText('已轉交');

  const confirm = inbox.getByRole('article', { name: '確認待派出的工作', exact: true });
  await confirm.getByRole('button', { name: '確認派工' }).click();
  await expect(confirm).toContainText('待回應');

  const bystander = inbox.getByRole('article', { name: '同事之間的派工', exact: true });
  await expect(bystander.getByRole('button')).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await inbox.getByRole('article', { name: '核准變更接手人', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('s5b1-f2-mobile-decide.png') });
});
