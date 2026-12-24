import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signInHere } from './nav.ts';

const widths = [['wide', 1280], ['narrow', 390]] as const;

async function openCards(page: Page) {
  await page.goto('/?as=bob');
  await signInHere(page);
  await page.goto(String(test.info().config.metadata['mockUrl']));
  return page.getByRole('region', { name: '派工卡' });
}

/** Shown, and inside the page from left to right. */
async function expectOnPage(part: Locator) {
  await expect(part).toBeVisible();
  const edges = await part.evaluate(element => {
    const { left, right } = element.getBoundingClientRect();
    return { left, right, page: document.documentElement.clientWidth };
  });
  expect(edges.left).toBeGreaterThanOrEqual(0);
  expect(edges.right).toBeLessThanOrEqual(edges.page);
}

/** The page with the whole card in it, between the bars a phone has at the top and the bottom. */
async function picture(page: Page, card: Locator, name: string) {
  await card.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  await expect(card).toBeInViewport({ ratio: 0.99 });
  await page.screenshot({ path: test.info().outputPath(name + '.png') });
}

test('派工卡：含本機內容的卡不能改派給別人，會說明原因，交給自己的 Agent 可以（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  const inbox = await openCards(page);
  const card = inbox.getByRole('article', { name: '含本機內容的報價比較', exact: true });
  await expect(card).toContainText('含你的本機內容 2 項');
  await expect(card).toContainText('你可以收回，之後只能再派給你自己的 Agent。');
  await expect(inbox.getByRole('article', { name: '小林讀不到的報價整理', exact: true })).not.toContainText('本機內容');

  // 收回 hands it back to the asker, who dispatched it: nothing goes to someone else, so no question.
  await card.getByRole('button', { name: '收回並改派' }).click();
  await card.getByRole('form', { name: '收回並改派' }).getByRole('button', { name: '確認收回' }).click();
  const redispatch = card.getByRole('form', { name: '改派' });
  await expect(redispatch).toBeVisible();
  await expect(card.getByRole('alertdialog')).toHaveCount(0);

  // Another person: it says why not, and there is nothing to send.
  await redispatch.getByLabel('新的接手人').selectOption({ label: '小陳' });
  const only = redispatch.getByText('這張卡含你的本機內容，只能派給你自己的 Agent。', { exact: true });
  for (const [name, width] of widths) {
    await page.setViewportSize({ width, height: 1300 });
    await expectOnPage(card.getByText('含你的本機內容 2 項', { exact: true }));
    await expectOnPage(only);
    await expectOnPage(redispatch.getByRole('button', { name: '確認改派' }));
    await expect(redispatch.getByRole('button', { name: '確認改派' })).toBeDisabled();
    await picture(page, card, `dispatch-local-content-only-own-${name}`);
  }
  await expect(card).toContainText('已退回');
  await expect(card).toContainText('你收回了這項工作。這張卡含你的本機內容，只能改派給你自己的 Agent；不能再派給退回過的人。');

  // The asker's own Agent: the sentence goes, and the card is sent.
  await redispatch.getByLabel('新的接手人').selectOption({ label: '我的整理助理' });
  await expect(only).toHaveCount(0);
  await redispatch.getByRole('button', { name: '確認改派' }).click();
  await expect(card).toContainText('待回應');
  await expect(card.getByRole('alertdialog')).toHaveCount(0);
  await expect(card.getByRole('form', { name: '改派' })).toHaveCount(0);
});

test('派工卡：收回含本機內容的卡，會先問要不要交回給派工的 Agent，寬窄畫面都看得到（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  const inbox = await openCards(page);
  const card = inbox.getByRole('article', { name: '比對舊版合約的條文', exact: true });
  await expect(card).toContainText('小林現在的權限看不到這項工作，沒辦法繼續做。你可以收回，之後只能再派給你自己的 Agent。');
  await card.getByRole('button', { name: '收回並改派' }).click();
  const form = card.getByRole('form', { name: '收回並改派' });
  const ask = form.getByRole('alertdialog', { name: '交出本機內容' });

  for (const [name, width] of widths) {
    await page.setViewportSize({ width, height: 1300 });
    await form.getByRole('button', { name: '確認收回' }).click();
    await expectOnPage(card.getByText('含你的本機內容 3 項', { exact: true }));
    await expectOnPage(ask.getByText('這張卡含你的本機內容 3 項。收回後會交回給交付助理（專案主管），'
      + '交付助理（專案主管）看得到這些內容；之後這張卡只能派給你自己的 Agent。', { exact: true }));
    await expectOnPage(ask.getByRole('button', { name: '仍要收回' }));
    await expectOnPage(ask.getByRole('button', { name: '先不要' }));
    // One way to send it: the usual button is not there next to the question.
    await expect(form.getByRole('button', { name: '確認收回' })).toHaveCount(0);
    await picture(page, card, `dispatch-local-content-ask-${name}`);
    // 先不要 sends nothing: the card is still with 小林.
    await ask.getByRole('button', { name: '先不要' }).click();
    await expect(ask).toHaveCount(0);
    await expect(card).toContainText('進行中');
  }

  await form.getByRole('button', { name: '確認收回' }).click();
  await ask.getByRole('button', { name: '仍要收回' }).click();
  await expect(card).toContainText('已退回給交付助理（專案主管），由它改派。');
  await expect(ask).toHaveCount(0);
  await expect(card.getByRole('button', { name: '收回並改派' })).toHaveCount(0);
});
