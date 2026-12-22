import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, sidebar } from './nav.ts';
import { picture } from './picture.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const line = (page: Page, text: string) => messages(page).locator('li.message', { hasText: text });

test('改由我接手：三種狀態按鈕一樣、要確認、接手後原訊息改寫、被拒只說一句（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '接手目前只在本機預覽的假資料提供。');
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await sidebar(page).locator('[data-section="channels"]').getByText('# 產品', { exact: true }).click();
  const waiting = line(page, 'Alice 交辦的工作等待中。');
  await expect(waiting).toBeVisible({ timeout: 15_000 });

  // The same button on every 等待中, 失敗 and 已取消 line (a failure reads as the Agent's detail, like the server
  // sends it to people who may use the Agent); none on finished work, the 幕僚's work or my own.
  const buttons = [waiting, line(page, '失敗：整理本週週報'), line(page, 'Alice 交辦的工作已取消。')]
    .map(item => item.locator('.takeover'));
  const markup = await Promise.all(buttons.map(async item => item.evaluate(node => node.outerHTML)));
  expect(new Set(markup).size).toBe(1);
  await expect(line(page, '完成：整理上週週報').getByRole('button', { name: '改由我接手' })).toHaveCount(0);
  await expect(line(page, 'Alice 的幕僚分派的工作等待中。').getByRole('button', { name: '改由我接手' })).toHaveCount(0);
  await expect(messages(page).getByRole('button', { name: '改由我接手' })).toHaveCount(3);

  // Shown without hovering: other links on a message only appear under the pointer, and a phone has none.
  await page.mouse.move(0, 0);
  for (const item of buttons) await expect(item.getByRole('button', { name: '改由我接手' })).toHaveCSS('opacity', '1');

  // Confirm first (取消 backs out), then take over; the line is rewritten for everyone.
  await waiting.getByRole('button', { name: '改由我接手' }).click();
  const dialog = waiting.getByRole('alertdialog', { name: '改由我接手' });
  await expect(dialog).toContainText('會用你的電腦（Brain Bridge）和你自己的 AI 帳號');
  await expect(dialog).toContainText('同事接手不借 Alice 的帳號、不帶 Alice 的密鑰、不另收 AI 費。');
  await waiting.screenshot({ path: test.info().outputPath('take-over-confirm.png') });
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);

  // On a phone both answers stay inside the screen and nothing covers them.
  // Crossing the phone width draws the conversation again, so the confirm step is opened afresh.
  await page.setViewportSize({ width: 390, height: 844 });
  await waiting.getByRole('button', { name: '改由我接手' }).click();
  const [accept, cancel] = [dialog.getByRole('button', { name: '接手', exact: true }), dialog.getByRole('button', { name: '取消', exact: true })];
  // A trial click brings the answer onto the screen and checks that it can be pressed.
  for (const answer of [accept, cancel]) await answer.click({ trial: true });
  await picture(page, 'take-over-confirm-narrow', [accept, cancel]);
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.setViewportSize({ width: 1280, height: 720 });

  await waiting.getByRole('button', { name: '改由我接手' }).click();
  await waiting.getByRole('alertdialog').getByRole('button', { name: '接手', exact: true }).click();
  const taken = line(page, 'Alice 交辦的工作已由');
  await expect(taken).toContainText(/Alice 交辦的工作已由 .+ 接手。/u);
  await expect(taken.getByRole('button', { name: '改由我接手' })).toHaveCount(0);

  // A refusal says one sentence, whatever the reason.
  const cancelled = line(page, 'Alice 交辦的工作已取消。');
  await cancelled.getByRole('button', { name: '改由我接手' }).click();
  await cancelled.getByRole('alertdialog').getByRole('button', { name: '接手', exact: true }).click();
  await expect(cancelled.getByRole('alert')).toHaveText('請 Alice 停止或等 Alice。');
  await messages(page).screenshot({ path: test.info().outputPath('take-over-after.png') });
});
