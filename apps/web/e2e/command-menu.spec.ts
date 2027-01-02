// The jump menu: ⌘ K (Ctrl K when not on a Mac), or 「更多」 on a phone, on the page with made-up data.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, openAgent, rail, signInHere } from './nav.ts';
import { searchHash } from './s6p-95-shared.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png'), animations: 'disabled' });
const menu = (page: Page) => page.getByRole('dialog', { name: '跳到頁面或對話' });
const box = (page: Page) => menu(page).getByRole('combobox');
const marked = (page: Page) => menu(page).getByRole('option', { selected: true });

/** The page with made-up data. It has no sign-in of its own: that happens on the main page first. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(rail(page)).toBeVisible();
}

/** The whole menu is on the screen, nothing sticks out of it, and its words can be read. */
async function readable(page: Page) {
  await expect(menu(page)).toHaveCSS('opacity', '1');
  await expect(menu(page)).toBeInViewport({ ratio: 1 });
  expect(await menu(page).evaluate(shown => shown.scrollWidth - shown.clientWidth)).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page }).include('[data-slot="dialog-content"]')
    .withRules(['color-contrast', 'button-name', 'label', 'aria-required-children', 'aria-valid-attr-value']).analyze();
  expect(violations).toEqual([]);
}

test.describe('on Windows', () => {
  test.use({ viewport: { width: 1280, height: 800 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' });

  test('Ctrl K opens and closes it while a message is being written; the message and the focus stay', async ({ page }) => {
    await openMock(page);
    await openAgent(page, '研究助理');
    const input = page.getByRole('textbox', { name: '給 Agent 的訊息' });
    await input.fill('幫我整理三點');
    await input.press('Control+k');
    await expect(box(page)).toBeFocused();
    await expect(menu(page).getByRole('group', { name: '前往' }).getByRole('option').first()).toHaveText('首頁');
    await readable(page);
    await shot(page, 'command-menu-desktop');
    for (const key of ['Escape', 'Control+k']) {
      await page.keyboard.press(key);
      await expect(menu(page)).toHaveCount(0);
      await expect(input).toBeFocused();
      await expect(input).toHaveText('幫我整理三點');
      if (key === 'Escape') {
        await page.keyboard.press('Control+k');
        await expect(box(page)).toBeFocused();
      }
    }
  });

  test('part of a name and Enter open the conversation, and the button that had the focus does not get it back', async ({ page }) => {
    await openMock(page);
    const agents = rail(page).getByRole('button', { name: /^Agent/ });
    await agents.focus();
    await page.keyboard.press('Control+k');
    await box(page).fill('工程');
    await expect(marked(page)).toHaveText('# 工程');
    await shot(page, 'command-menu-typed-desktop');
    await page.keyboard.press('Enter');
    await expect(menu(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: '# 工程' })).toBeVisible();
    await expect(agents).not.toBeFocused();
  });

  test('words that fit nothing say so, and the last row searches the messages for them', async ({ page }) => {
    await openMock(page);
    await page.keyboard.press('Control+k');
    await box(page).fill('沒有這個名字');
    await expect(menu(page).getByRole('status')).toHaveText('找不到「沒有這個名字」');
    await expect(marked(page)).toHaveText('搜尋訊息：「沒有這個名字」');
    await shot(page, 'command-menu-nothing-desktop');
    await marked(page).click();
    await expect(menu(page)).toHaveCount(0);
    await expect(page).toHaveURL(address => address.hash === searchHash('沒有這個名字'));
  });

  test('快捷鍵 in it opens the list of shortcuts; closing the list gives the focus back to the message', async ({ page }) => {
    await openMock(page);
    await openAgent(page, '研究助理');
    const input = page.getByRole('textbox', { name: '給 Agent 的訊息' });
    await input.press('Control+k');
    await box(page).fill('快捷');
    await expect(marked(page)).toHaveText('快捷鍵');
    // Down to the last row, and around to the first.
    for (const text of ['搜尋訊息：「快捷」', '快捷鍵']) {
      await page.keyboard.press('ArrowDown');
      await expect(marked(page)).toHaveText(text);
    }
    await page.keyboard.press('Enter');
    const list = page.getByRole('dialog', { name: '快捷鍵', exact: true });
    await expect(list).toBeVisible();
    await expect(menu(page)).toHaveCount(0);
    // One window at a time.
    await page.keyboard.press('Control+k');
    await expect(menu(page)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(input).toBeFocused();
  });

  test('Ctrl K does nothing while the question which work to stop is open', async ({ page }) => {
    await openMock(page);
    await rail(page).getByRole('button', { name: '停止 Agent 工作' }).click();
    const question = page.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
    await expect(question).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(menu(page)).toHaveCount(0);
    await question.getByRole('button', { name: '取消' }).click();
    await expect(question).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await expect(menu(page)).toBeVisible();
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('「更多」 opens it over the whole screen; a row is 44 high and opens its page', async ({ page }) => {
    await openMock(page);
    await category(page, '更多');
    const entry = page.getByRole('button', { name: '跳到頁面或對話', exact: true });
    expect((await entry.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await shot(page, 'more-phone');
    await entry.click();
    await expect(box(page)).toBeFocused();
    await expect.poll(() => menu(page).boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
    const heights = await menu(page).getByRole('option').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(44);
    await readable(page);
    await shot(page, 'command-menu-phone');
    await menu(page).getByRole('button', { name: '取消' }).click();
    await expect(menu(page)).toHaveCount(0);
    await expect(entry).toBeFocused();

    await entry.click();
    await menu(page).getByRole('option', { name: '知識庫' }).click();
    await expect(menu(page)).toHaveCount(0);
    await expect(page).toHaveURL(/#\/kb$/);
    await expect(page.locator('.second-column')).toBeHidden();
  });
});
