import { expect, test } from '@playwright/test';
import { rail } from './nav.ts';

test('派工卡：含本機內容的卡改派給別人前先問，先不要就不送出，交給自己的 Agent 不問（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });

  const card = inbox.getByRole('article', { name: '含本機內容的報價比較', exact: true });
  await expect(card).toContainText('含你的本機內容 2 項');
  await expect(inbox.getByRole('article', { name: '小林讀不到的報價整理', exact: true })).not.toContainText('本機內容');

  // 收回 hands it back to the asker, who dispatched it: no question yet; it comes with the next executor.
  await card.getByRole('button', { name: '收回並改派' }).click();
  await card.getByRole('form', { name: '收回並改派' }).getByRole('button', { name: '確認收回' }).click();
  const redispatch = card.getByRole('form', { name: '改派' });
  await expect(redispatch).toBeVisible();
  await expect(card.getByRole('alertdialog')).toHaveCount(0);

  // Another person: asked first, saying to whom and how many.
  await redispatch.getByLabel('新的接手人').selectOption({ label: '小陳' });
  await redispatch.getByRole('button', { name: '確認改派' }).click();
  const ask = redispatch.getByRole('alertdialog', { name: '交出本機內容' });
  // On a wide and on a narrow screen: the label, the whole question and both answers are on the page.
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    for (const part of [
      card.getByText('含你的本機內容 2 項', { exact: true }),
      ask.getByText('這張卡含你的本機內容 2 項。改派給小陳後，對方會看到這些內容。', { exact: true }),
      ask.getByRole('button', { name: '仍要改派' }),
      ask.getByRole('button', { name: '先不要' }),
    ]) {
      await expect(part).toBeVisible();
      const edges = await part.evaluate(element => {
        const { left, right } = element.getBoundingClientRect();
        return { left, right, page: document.documentElement.clientWidth };
      });
      expect(edges.left).toBeGreaterThanOrEqual(0);
      expect(edges.right).toBeLessThanOrEqual(edges.page);
    }
    await card.screenshot({ path: test.info().outputPath(`dispatch-local-content-ask-${name}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  // 先不要: nothing goes; the card is still returned and the form keeps the choice.
  await ask.getByRole('button', { name: '先不要' }).click();
  await expect(ask).toHaveCount(0);
  await expect(card).toContainText('已退回');
  await expect(card).toContainText('你收回了這項工作。');
  await expect(redispatch.getByLabel('新的接手人')).toHaveValue('usr_demo_other');

  // The asker's own Agent: no question, it goes at once.
  await redispatch.getByLabel('新的接手人').selectOption({ label: '我的整理助理' });
  await redispatch.getByRole('button', { name: '確認改派' }).click();
  await expect(card).toContainText('待回應');
  await expect(card.getByRole('alertdialog')).toHaveCount(0);
  await expect(card.getByRole('form', { name: '改派' })).toHaveCount(0);
});

test('派工卡：含本機內容的卡改派給別人，按了仍要改派才送出（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const card = page.getByRole('region', { name: '派工卡' }).getByRole('article', { name: '含本機內容的報價比較', exact: true });
  await card.getByRole('button', { name: '收回並改派' }).click();
  await card.getByRole('form', { name: '收回並改派' }).getByRole('button', { name: '確認收回' }).click();
  const redispatch = card.getByRole('form', { name: '改派' });
  await redispatch.getByLabel('新的接手人').selectOption({ label: '小陳' });
  await redispatch.getByRole('button', { name: '確認改派' }).click();
  const ask = redispatch.getByRole('alertdialog', { name: '交出本機內容' });
  await expect(ask).toBeVisible();
  // Asked, not sent yet.
  await expect(card).toContainText('已退回');

  await ask.getByRole('button', { name: '仍要改派' }).click();
  await expect(card).toContainText('待回應');
  await expect(card.locator('dt:text-is("接手人") + dd')).toHaveText('小陳');
  await expect(card.getByRole('alertdialog')).toHaveCount(0);
  await expect(redispatch).toHaveCount(0);
});
