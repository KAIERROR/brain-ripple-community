import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const text = '[叫 5 個 Agent]';
const messages = (page: Page) => page.getByRole('list', { name: '訊息', exact: true });
const rows = (page: Page) => messages(page).getByRole('list', { name: '這則訊息叫到的 Agent' }).getByRole('listitem');

/** Writes, in a channel, the message that the preview answers with the work of five Agents. */
async function callFive(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await sidebar(page).getByText('# 工程', { exact: true }).click();
  await expect(page.getByRole('heading', { name: '# 工程' })).toBeVisible();
  await page.getByRole('textbox', { name: '訊息', exact: true }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
  await expect(rows(page)).toHaveText([
    '寫作助理執行中停止', '研究助理等額度停止', '一位你看不到的 Agent排隊停止', '一位你看不到的 Agent等你核准停止', '產品經理已由同事接手',
  ]);
}

test('頻道裡叫到的 Agent：自己的訊息下面一個一列，寬窄都看得完整（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await callFive(page);
  // The rows came after the message: the end of the list is still what is on the screen.
  await expect(rows(page).last()).toBeInViewport({ ratio: 1 });

  const sent = messages(page).locator('li.message', { hasText: text });
  const each = Array.from({ length: 5 }, (_, place) => rows(page).nth(place));
  for (const width of [1280, 320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `the page at ${String(width)} wide`).toBeLessThanOrEqual(0);
    for (const item of [messages(page), ...each]) {
      expect(await item.evaluate(node => node.scrollWidth - node.clientWidth), `${String(item)} at ${String(width)} wide`).toBeLessThanOrEqual(0);
    }
  }
  for (const [name, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    await sent.evaluate(node => { node.scrollIntoView({ block: 'center', inline: 'nearest' }); });
    await picture(page, 'called-agents-' + name, [sent.getByText(text), ...each]);
  }
});

test('頻道裡叫到的 Agent：按停止只停那一個，按鈕消失後其他列不動（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await callFive(page);
  const other = rows(page).nth(1);
  const before = await other.boundingBox();
  await page.getByRole('button', { name: '停止工作：寫作助理', exact: true }).click();
  await expect(rows(page)).toHaveText([
    '寫作助理已停止', '研究助理等額度停止', '一位你看不到的 Agent排隊停止', '一位你看不到的 Agent等你核准停止', '產品經理已由同事接手',
  ]);
  expect(await other.boundingBox()).toEqual(before);
});
