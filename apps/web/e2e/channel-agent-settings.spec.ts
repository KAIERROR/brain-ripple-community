import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, channelMore, pickTopic, sidebar, signInHere } from './nav.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
// The words in the title row while 「Agent 可自動發言」 is on.
const notice = (page: Page) => page.getByText('Agent 可自動發言', { exact: true });
const panel = (page: Page) => page.getByRole('region', { name: '頻道設定' });
const autoSpeak = (page: Page) => panel(page).getByRole('switch', { name: '允許 Agent 自動發言' });

async function openSettings(page: Page, channel: string) {
  await sidebar(page).getByText(channel, { exact: true }).click();
  await expect(page.getByRole('heading', { name: channel })).toBeVisible();
  await (await channelMore(page)).getByRole('button', { name: '頻道設定', exact: true }).click();
  await expect(panel(page)).toBeVisible();
}

async function openPreview(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
}

async function say(page: Page, text: string) {
  await page.getByRole('textbox', { name: '訊息', exact: true }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
  await expect(page.getByRole('list', { name: '訊息', exact: true }).getByText(text)).toBeVisible();
}

test('頻道設定：管理者開關 Agent 自動發言、暫停與恢復 Agent，有訪客的頻道不能開（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);

  // A channel with a guest: the switch is off and locked, and the screen says why.
  await openSettings(page, '# 工程');
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(autoSpeak(page)).toBeDisabled();
  await expect(panel(page)).toContainText('這個頻道有訪客或外部成員，不能開');
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-guest.png') });

  // Turning it off takes one click; turning it on asks first, and 取消 leaves it off.
  await openSettings(page, '# 產品');
  await expect(autoSpeak(page)).toBeChecked();
  await expect(notice(page)).toBeVisible();
  await autoSpeak(page).click();
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(notice(page)).toHaveCount(0);
  const confirm = panel(page).getByRole('alertdialog', { name: '確認開啟' });
  await autoSpeak(page).click();
  await expect(confirm).toContainText('每個 Agent 每天最多 15 則');
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-confirm.png') });
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(autoSpeak(page)).not.toBeChecked();
  await autoSpeak(page).click();
  await confirm.getByRole('button', { name: '開啟' }).click();
  await expect(autoSpeak(page)).toBeChecked();
  await expect(notice(page)).toBeVisible();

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

test('頻道設定：不是管理者只能看，沒有暫停或恢復的按鈕（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  // A channel this person is in without being its owner.
  await page.evaluate(() => { window.location.hash = '#/channel/chn_mock_unit_sales'; });
  await expect(page.getByRole('heading', { name: '業務部', level: 1 })).toBeVisible();
  await (await channelMore(page)).getByRole('button', { name: '頻道設定', exact: true }).click();
  await expect(panel(page)).toContainText('只有頻道管理者可以改這些設定。');
  await expect(panel(page)).toContainText('目前沒有暫停的 Agent。');
  await expect(autoSpeak(page)).toBeDisabled();
  await expect(panel(page).getByRole('combobox')).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: /暫停|恢復/ })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-member.png') });
});

test('頻道設定：存好的值換主題後還在；之後頻道有訪客加入，畫面跟著關閉並鎖住（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  await openSettings(page, '# 產品');
  await expect(autoSpeak(page)).toBeChecked();
  await autoSpeak(page).click();
  await expect(autoSpeak(page)).not.toBeChecked();

  // Another topic builds the view again, with the panel closed; the saved value is still there.
  await pickTopic(page, /^歷史紀錄/);
  await expect(panel(page)).toHaveCount(0);
  await (await channelMore(page)).getByRole('button', { name: '頻道設定', exact: true }).click();
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(notice(page)).toHaveCount(0);
  await autoSpeak(page).click();
  await panel(page).getByRole('button', { name: '開啟' }).click();
  await expect(autoSpeak(page)).toBeChecked();
  await expect(notice(page)).toBeVisible();

  // The list changes after that save: the open panel and the notice follow it.
  await say(page, '[訪客加入]');
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(autoSpeak(page)).toBeDisabled();
  await expect(panel(page)).toContainText('這個頻道有訪客或外部成員，不能開');
  await expect(notice(page)).toHaveCount(0);
});

test('頻道設定：按下開啟才被拒絕，因為有訪客剛加入：開關鎖住並說明原因（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  await openSettings(page, '# 產品');
  await autoSpeak(page).click();
  await expect(autoSpeak(page)).not.toBeChecked();
  await say(page, '[訪客加入未通知]');

  // The screen does not know about the guest, so it still lets the owner try.
  await expect(autoSpeak(page)).toBeEnabled();
  await autoSpeak(page).click();
  await panel(page).getByRole('button', { name: '開啟' }).click();
  await expect(panel(page)).toContainText('這個頻道有訪客或外部成員，不能開');
  await expect(panel(page).getByRole('alertdialog')).toHaveCount(0);
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(autoSpeak(page)).toBeDisabled();
  await expect(notice(page)).toHaveCount(0);
});

test('頻道設定：存不起來就說明，開關留在原來的值，再按一次就好（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  await openSettings(page, '# 產品');
  await say(page, '[設定儲存失敗]');
  await autoSpeak(page).click();
  await expect(panel(page).getByRole('alert')).toHaveText('設定沒有存好，請再試一次');
  await expect(autoSpeak(page)).toBeChecked();
  await expect(notice(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-error.png') });

  await autoSpeak(page).click();
  await expect(autoSpeak(page)).not.toBeChecked();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test('頻道設定：暫停清單還在讀的時候寫載入中，不說沒有暫停的 Agent；讀完才列出選項（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  await sidebar(page).getByText('# 產品', { exact: true }).click();
  await expect(page.getByRole('heading', { name: '# 產品' })).toBeVisible();
  await say(page, '[暫停清單讀取中]');
  await (await channelMore(page)).getByRole('button', { name: '頻道設定', exact: true }).click();
  await expect(panel(page).getByRole('status')).toHaveText('載入中…');
  await expect(panel(page)).not.toContainText('目前沒有暫停的 Agent。');
  await expect(panel(page).getByRole('combobox')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-loading.png') });

  await say(page, '[暫停清單讀完]');
  await expect(panel(page)).toContainText('目前沒有暫停的 Agent。');
  await expect(panel(page).getByRole('status')).toHaveCount(0);
  await expect(panel(page).getByRole('combobox', { name: '要暫停的 Agent' })).toBeVisible();
});
