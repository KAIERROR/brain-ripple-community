// 「快捷鍵」: opened from the account menu and with ⌘ / (Ctrl / when not on a Mac), on the page with made-up data.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { openAgent, rail, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png') });
const list = (page: Page) => page.getByRole('dialog', { name: '快捷鍵', exact: true });
const account = (page: Page) => rail(page).getByRole('button', { name: /^帳號：/ });

/** The page with made-up data. It has no sign-in of its own: that happens on the main page first. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(rail(page)).toBeVisible();
}

/** Every line of the list, its keys after its name. */
const lines = (hold: string) => [
  `打開指令選單${hold}K`, `打開快捷鍵清單${hold}/`, '關掉視窗或選單Esc', '送出Enter', '換行ShiftEnter', '提及成員或 Agent@', '上下移動↑↓', '選取Enter',
];

/** The whole list is on the screen, nothing in it is cut off, and its words can be read. */
async function readable(page: Page, hold: string) {
  await expect(list(page).locator('dl > div')).toHaveText(lines(hold));
  await expect(list(page).getByText('核准、拒絕和停止沒有快捷鍵，要用按的。', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(list(page).getByRole('button', { name: '關閉' })).toBeInViewport({ ratio: 1 });
  expect(await list(page).evaluate(box => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page }).include('.shortcut-list').withRules(['color-contrast', 'button-name']).analyze();
  expect(violations).toEqual([]);
}

test.describe('on Windows', () => {
  test.use({ viewport: { width: 1280, height: 800 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' });

  test('the account menu opens the list of shortcuts; Esc closes it and the focus is on the avatar again', async ({ page }) => {
    await openMock(page);
    await account(page).click();
    const menu = rail(page).getByRole('group', { name: '帳號' });
    await expect(menu.getByRole('button')).toHaveText(['快捷鍵', '登出']);
    await shot(page, 'account-menu-desktop');
    await menu.getByRole('button', { name: '快捷鍵' }).click();
    await expect(list(page)).toBeVisible();
    await expect(menu).toHaveCount(0);
    await readable(page, 'Ctrl');
    await shot(page, 'shortcut-list-desktop');
    await page.keyboard.press('Escape');
    await expect(list(page)).toHaveCount(0);
    await expect(account(page)).toBeFocused();
  });

  test('the arrows move through the account menu; Esc closes it and the focus is on the avatar again', async ({ page }) => {
    await openMock(page);
    await account(page).click();
    const menu = rail(page).getByRole('group', { name: '帳號' });
    await expect(menu).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('button', { name: '快捷鍵' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('button', { name: '登出' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(account(page)).toBeFocused();
  });

  test('Ctrl / opens and closes the list while a message is being written, and the message stays', async ({ page }) => {
    await openMock(page);
    await openAgent(page, '研究助理');
    const input = page.getByRole('textbox', { name: '給 Agent 的訊息' });
    await input.fill('幫我整理三點');
    await input.press('Control+/');
    await expect(list(page)).toBeVisible();
    await page.keyboard.press('Control+/');
    await expect(list(page)).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveText('幫我整理三點');

    // The / key of a Zhuyin keyboard writes ㄥ. While a character is being chosen, the same press is not a shortcut.
    const zhuyin = (isComposing: boolean) => input.evaluate((box, composing) => box.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'ㄥ', code: 'Slash', ctrlKey: true, bubbles: true, cancelable: true, isComposing: composing })), isComposing);
    expect(await zhuyin(true)).toBe(true);
    await expect(list(page)).toHaveCount(0);
    expect(await zhuyin(false)).toBe(false);
    await expect(list(page)).toBeVisible();
  });

  test('Ctrl / does nothing while the question which work to stop is open', async ({ page }) => {
    await openMock(page);
    await rail(page).getByRole('button', { name: '停止 Agent 工作' }).click();
    const question = page.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
    await expect(question).toBeVisible();
    await page.keyboard.press('Control+/');
    await expect(list(page)).toHaveCount(0);
    await question.getByRole('button', { name: '取消' }).click();
    await expect(question).toHaveCount(0);
    await page.keyboard.press('Control+/');
    await expect(list(page)).toBeVisible();
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });

  test('the account menu has no list of shortcuts; with a keyboard ⌘ / opens it over the whole width', async ({ page }) => {
    await openMock(page);
    await account(page).click();
    const menu = rail(page).getByRole('group', { name: '帳號' });
    await expect(menu.getByRole('button', { name: '登出' })).toBeVisible();
    await expect(menu.getByRole('button', { name: '快捷鍵' })).toBeHidden();
    await shot(page, 'account-menu-phone');
    // The hidden entry cannot take the focus: the arrow goes past it.
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('button', { name: '登出' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await page.keyboard.press('Meta+/');
    await expect(list(page)).toBeVisible();
    await readable(page, '⌘');
    expect(await list(page).evaluate(box => box.getBoundingClientRect().width - document.documentElement.clientWidth)).toBe(0);
    await shot(page, 'shortcut-list-phone');
    await list(page).getByRole('button', { name: '關閉' }).click();
    await expect(list(page)).toHaveCount(0);
  });
});
