import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category, channelMore, pickTopic, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
// The words in the title row while 「Agent 自動發言」 is on.
const notice = (page: Page) => page.getByText('Agent 自動發言（還沒開放）', { exact: true });
const panel = (page: Page) => page.getByRole('region', { name: '頻道設定' });
const autoSpeak = (page: Page) => panel(page).getByRole('switch', { name: '允許 Agent 自動發言' });

/** Off: the panel says the feature is not open yet and has nothing that turns it on. */
async function expectNotOpen(page: Page) {
  await expect(panel(page)).toContainText('允許 Agent 自動發言：這個功能還沒開放。Agent 只在被 @ 時回覆。');
  await expect(panel(page).getByRole('switch')).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: /開啟|打開/ })).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
}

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

test('頻道設定：Agent 自動發言還沒開放，已開的只能關；暫停與恢復 Agent（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);

  // Off: no switch, and the screen says the feature is not open yet.
  await openSettings(page, '# 工程');
  await expectNotOpen(page);
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-off.png') });

  // Still on from before: the owner sees what it does and turns it off with one click. There is no way back.
  await openSettings(page, '# 產品');
  await expect(autoSpeak(page)).toBeChecked();
  await expect(panel(page)).toContainText('這個功能還沒開放，開著時 Agent 也只在被 @ 時回覆。關掉後不能再打開。');
  await expect(notice(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-on.png') });
  await autoSpeak(page).click();
  await expectNotOpen(page);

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
  await picture(page, 'channel-agent-settings-narrow', [panel(page), paused]);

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
  await expectNotOpen(page);
  await expect(panel(page).getByRole('combobox')).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: /暫停|恢復/ })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('channel-agent-settings-member.png') });
});

test('頻道設定：關掉後換主題還是關的（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  await openSettings(page, '# 產品');
  await expect(autoSpeak(page)).toBeChecked();
  await autoSpeak(page).click();
  await expectNotOpen(page);

  // Another topic builds the view again, with the panel closed; the saved value is still there.
  await pickTopic(page, /^歷史紀錄/);
  await expect(panel(page)).toHaveCount(0);
  await (await channelMore(page)).getByRole('button', { name: '頻道設定', exact: true }).click();
  await expectNotOpen(page);
});

test('頻道設定：開著的時候有訪客加入，伺服器關掉後畫面跟著變（假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await openPreview(page);
  await openSettings(page, '# 產品');
  await expect(autoSpeak(page)).toBeChecked();
  await expect(notice(page)).toBeVisible();
  await say(page, '[訪客加入]');
  await expectNotOpen(page);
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
  await expectNotOpen(page);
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
