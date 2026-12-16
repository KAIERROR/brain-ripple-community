import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, sidebar, signInHere } from './nav.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const notice = '這個頻道允許 Agent 自動發言';
const panel = (page: Page) => page.getByRole('region', { name: '頻道設定' });
const autoSpeak = (page: Page) => panel(page).getByRole('switch', { name: '允許 Agent 自動發言' });

async function openSettings(page: Page, channel: string) {
  await sidebar(page).getByText(channel, { exact: true }).click();
  await expect(page.getByRole('heading', { name: channel })).toBeVisible();
  await page.getByRole('button', { name: '頻道設定', exact: true }).click();
  await expect(panel(page)).toBeVisible();
}

test('頻道設定：管理者開關 Agent 自動發言、暫停與恢復 Agent，有訪客的頻道不能開（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '對話');

  // A channel with a guest: the switch is off and locked, and the screen says why.
  await openSettings(page, '# 工程');
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(autoSpeak(page)).toBeDisabled();
  await expect(panel(page)).toContainText('這個頻道有訪客或外部成員，不能開');

  // Turning it off takes one click; turning it on asks first, and 取消 leaves it off.
  await openSettings(page, '# 產品');
  await expect(autoSpeak(page)).toBeChecked();
  await expect(page.getByText(notice)).toBeVisible();
  await autoSpeak(page).click();
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(page.getByText(notice)).toHaveCount(0);
  const confirm = panel(page).getByRole('alertdialog', { name: '確認開啟' });
  await autoSpeak(page).click();
  await expect(confirm).toContainText('每個 Agent 每天最多 15 則');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(autoSpeak(page)).not.toBeChecked();
  await autoSpeak(page).click();
  await confirm.getByRole('button', { name: '開啟' }).click();
  await expect(autoSpeak(page)).toBeChecked();
  await expect(page.getByText(notice)).toBeVisible();

  // A paused Agent moves from the choices to the list, and back.
  const choices = panel(page).getByRole('combobox', { name: '要暫停的 Agent' });
  const name = await choices.evaluate(node => (node as HTMLSelectElement).selectedOptions[0]?.text ?? '');
  expect(name).not.toBe('');
  const count = await choices.getByRole('option').count();
  await panel(page).getByRole('button', { name: '暫停', exact: true }).click();
  const paused = panel(page).getByRole('listitem').filter({ hasText: name });
  await expect(paused).toHaveCount(1);
  await expect(panel(page).getByRole('option')).toHaveCount(count - 1);
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings.png') });

  // On a phone the panel is the whole page, with nothing past its side.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(paused).toBeVisible();
  expect(await panel(page).boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  expect(await panel(page).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-narrow.png') });

  await paused.getByRole('button', { name: '恢復' }).click();
  await expect(panel(page)).toContainText('目前沒有暫停的 Agent。');
  await expect(panel(page).getByRole('option')).toHaveCount(count);
  await panel(page).getByRole('button', { name: '關閉' }).click();
  await expect(panel(page)).toHaveCount(0);
});
