// The owner's card for a held question, on the fake server (mock-s5a.ts, 「[提問]」): what it says, changing the words,
// sending it and dropping it. The pictures show the card at desktop and phone width.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, openAgent, questionAtBothWidths, signInHere } from './nav.ts';

const url = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const slow = { timeout: 15_000 };
const question = '這則 Agent 草稿涉及金額，你希望怎麼處理？';

async function openHeldQuestion(page: Page) {
  await page.goto(url('webUrl') + '/');
  await signInHere(page);
  await page.goto(url('mockUrl'));
  await openAgent(page, '研究助理');
  const input = page.getByRole('textbox', { name: '給 Agent 的訊息' });
  await input.fill('[提問] 場地費');
  await input.press('Enter');
  await expect(input).toHaveText('');
  await category(page, '首頁');
  const mine = page.getByRole('region', { name: /^要你處理/ });
  const card = mine.getByRole('article', { name: '決定卡：' + question });
  await expect(card).toBeVisible(slow);
  return { card, ended: mine.getByRole('status', { name: '決定卡：' + question }) };
}

test('被擋的提問：主人改字後核准送出；空白不能送；寬和手機寬度都看得完整', async ({ page }) => {
  const { card, ended } = await openHeldQuestion(page);
  const words = card.getByRole('textbox', { name: '提問內容（核准前可以改字）' });
  const send = card.getByRole('button', { name: '核准送出（可改字）' });
  await expect(words).toHaveValue(/場地費 12,000 元/);
  await expect(card).toContainText('要問：');
  await expect(card).toContainText('的名義發到頻道');
  await expect(card.getByRole('radio')).toHaveCount(0);

  await words.fill('   ');
  await expect(send).toBeDisabled();
  await words.fill('場地費 12,000 元算哪個專案？（假資料）');
  await questionAtBothWidths(page, card, test.info(), 'held-question');

  await page.setViewportSize({ width: 390, height: 1300 });
  await expect.poll(() => card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  for (const name of ['核准送出（可改字）', '請 Agent 改寫', '放棄這則發言']) await card.getByRole('button', { name }).click({ trial: true });
  await expect(words).toHaveValue('場地費 12,000 元算哪個專案？（假資料）');

  await send.click();
  await expect(ended).toContainText('已選「核准送出（可改字）」', slow);
  await expect(card).toHaveCount(0);
});

test('被擋的提問：主人放棄後卡片結束', async ({ page }) => {
  const { card, ended } = await openHeldQuestion(page);
  await card.getByRole('button', { name: '放棄這則發言' }).click();
  await expect(ended).toContainText('已選「放棄這則發言」', slow);
  await expect(card).toHaveCount(0);
});
