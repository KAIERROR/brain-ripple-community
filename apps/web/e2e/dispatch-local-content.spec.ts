import { expect, test } from '@playwright/test';
import { rail } from './nav.ts';

test('派工卡：含本機內容的卡不能改派給別人，會說明原因，交給自己的 Agent 可以（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });

  const card = inbox.getByRole('article', { name: '含本機內容的報價比較', exact: true });
  await expect(card).toContainText('含你的本機內容 2 項');
  await expect(inbox.getByRole('article', { name: '小林讀不到的報價整理', exact: true })).not.toContainText('本機內容');

  // 收回 hands it back to the asker, who dispatched it: nothing goes to someone else, so no question.
  await card.getByRole('button', { name: '收回並改派' }).click();
  await card.getByRole('form', { name: '收回並改派' }).getByRole('button', { name: '確認收回' }).click();
  const redispatch = card.getByRole('form', { name: '改派' });
  await expect(redispatch).toBeVisible();
  await expect(card.getByRole('alertdialog')).toHaveCount(0);

  // Another person: it says why not, and there is nothing to send.
  await redispatch.getByLabel('新的接手人').selectOption({ label: '小陳' });
  const only = redispatch.getByText('這張工作有只給提問人看的本機內容，只能派給提問人自己的 Agent。', { exact: true });
  await expect(only).toBeVisible();
  await expect(redispatch.getByRole('button', { name: '確認改派' })).toBeDisabled();
  await expect(card).toContainText('已退回');
  await expect(card).toContainText('你收回了這項工作。');
  await card.screenshot({ path: test.info().outputPath('dispatch-local-content-only-own.png') });

  // The asker's own Agent: the sentence goes, and the card is sent.
  await redispatch.getByLabel('新的接手人').selectOption({ label: '我的整理助理' });
  await expect(only).toHaveCount(0);
  await redispatch.getByRole('button', { name: '確認改派' }).click();
  await expect(card).toContainText('待回應');
  await expect(card.getByRole('alertdialog')).toHaveCount(0);
  await expect(card.getByRole('form', { name: '改派' })).toHaveCount(0);
});
