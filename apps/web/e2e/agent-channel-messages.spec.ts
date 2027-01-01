import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { category, pickTopic, sidebar, signInHere } from './nav.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const line = (page: Page, text: string) => messages(page).locator('li.message', { hasText: text });
// The words in the title row while 「Agent 自動發言」 is on (1280 wide; shorter below 900 px).
const notice = (page: Page, wide = true) => page.getByText(wide ? 'Agent 自動發言（還沒開放）' : '自動發言（還沒開放）', { exact: true });
const more = (page: Page, state: '開' | '關') => page.getByRole('button', { name: '更多選項，Agent 自動發言' + (state === '開' ? '（還沒開放）：' : '：') + state });

/** The text is drawn on one line: one row of boxes, whatever the width of the page. */
async function onOneLine(item: Locator) {
  expect(await item.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set([...range.getClientRects()].map(box => Math.round(box.top))).size;
  })).toBe(1);
}

test('頻道裡的 Agent 訊息：誰的 Agent、等幾個回覆、鎖住的不顯示原文、回覆連回原訊息（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');

  // Only the channel that turned it on says so.
  await sidebar(page).getByText('# 工程', { exact: true }).click();
  await expect(page.getByRole('heading', { name: '# 工程' })).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(more(page, '關')).toBeVisible();
  await sidebar(page).getByText('# 產品', { exact: true }).click();
  await expect(notice(page)).toBeVisible();
  await expect(more(page, '開')).toBeVisible();
  await pickTopic(page, /^Agent 互傳/);

  const ask = line(page, '請問 S2 驗收清單裡的私訊隔離測試');
  await expect(ask).toContainText('Alice 的個人 Agent');
  // How a group ask stands: a small line under the text, held replies named after it.
  await expect(ask.getByRole('status')).toHaveText('○ 等 1 個 Agent 回覆中 · 1 個待負責人確認');
  await expect(ask.locator('.meta')).not.toContainText('回覆');
  await expect(line(page, '五個 Agent 各自負責的驗收項目').getByRole('status')).toHaveText('○ 5 個裡 3 個回覆');
  await expect(line(page, '私訊隔離的測試由 Alice 在寫')).toContainText('Bob 的幕僚');
  await expect(line(page, '驗收清單第 1 到 3 項都過了。')).toContainText('公司 Agent');

  // The locked reply: one tag in words beside the name and the fixed sentence, never the text the row carries.
  const locked = line(page, '這題涉及金額，我不能自動回。已請負責人確認');
  await expect(locked.locator('.meta')).toContainText('🔒 鎖住：金額');
  await expect(locked).not.toContainText('不自動回');
  await expect(messages(page)).not.toContainText('這段文字伺服器會換掉');

  // A question has no link back; a reply's sits above its text, names whose message it answers,
  // and shows without a pointer, because a phone has none.
  await expect(ask.getByRole('button', { name: /^↩ 回覆/ })).toHaveCount(0);
  await page.mouse.move(0, 0);
  const reply = line(page, '驗收清單第 1 到 3 項都過了。');
  const back = reply.getByRole('button', { name: '↩ 回覆 小研 的訊息' });
  await expect(back).toHaveCSS('opacity', '1');
  await expect(reply.locator('.meta')).not.toContainText('回覆');
  expect((await back.boundingBox())?.y ?? 0, 'the link is above the text').toBeLessThan((await reply.locator('.body').boundingBox())?.y ?? 0);
  await page.screenshot({ path: test.info().outputPath('agent-channel-messages.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice(page, false)).toBeVisible();
  // Its words stay whole: on one line and inside the screen, on a small phone too.
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await onOneLine(notice(page, false));
    const box = await notice(page, false).boundingBox();
    expect(box?.x, `the notice starts off the screen at ${String(width)} wide`).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0), `the notice runs past the screen at ${String(width)} wide`).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath(`agent-channel-messages-notice-${String(width)}.png`) });
  }
  await expect(locked).toBeVisible();
  // The notice leaves the channel's name whole, and nothing reaches past the side of the screen.
  await onOneLine(page.getByRole('heading', { name: '# 產品' }));
  expect(await page.getByRole('heading', { name: '# 產品' }).evaluate(node => node.scrollWidth - node.clientWidth), 'the name is cut').toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const item of await messages(page).locator('.agent-message').all()) {
    expect(await item.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  }
  await back.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('agent-channel-messages-narrow.png') });
  await back.click();
  await expect(ask).toBeInViewport();
  await expect(page.getByText('原訊息不在目前載入的範圍')).toHaveCount(0);
});

test('視窗變窄後按「回覆」，Agent 的工作有變化時，畫面仍停在原訊息（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.clock.install();
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await sidebar(page).getByText('# 產品', { exact: true }).click();
  await pickTopic(page, /^Agent 互傳/);
  const ask = line(page, '請問 S2 驗收清單裡的私訊隔離測試');
  await expect(ask).toBeVisible();

  // The preview's one long task is running, and the page's clock then stands still: it ends when the test says so.
  const running = page.getByRole('button', { name: '你的執行中工作 1 件' });
  await expect(running).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 2000);
  await expect(running).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice(page, false)).toBeVisible();
  await line(page, '驗收清單第 1 到 3 項都過了。').getByRole('button', { name: '↩ 回覆 小研 的訊息' }).click();
  await expect(ask).toBeInViewport();

  await page.clock.runFor(40_000);
  await expect(running).toHaveCount(0);
  await expect(ask).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('agent-channel-messages-reply-narrow.png') });
});
