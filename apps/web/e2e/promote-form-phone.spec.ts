import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { category } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
const bar = (page: Page) => page.getByRole('group', { name: '選取要升級的訊息' });
const form = (page: Page) => page.getByRole('form', { name: '升級訊息' });

test('手機寬度打開升級表單：游標在標題欄，整個欄位在按鈕上面；390 寬也還看得到要對方同意', async ({ page }) => {
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await sidebar(page).locator('[data-section="dms"]').getByText('Bob', { exact: true }).click();
  await page.setViewportSize({ width: 390, height: 780 });
  const message = page.getByRole('list', { name: '訊息' }).locator('li.message', { hasText: '收到，我下午回你。' });
  await message.hover();
  await message.getByRole('button', { name: /^更多：/ }).click();
  await page.getByRole('menuitem', { name: '升級成工作項' }).click();
  const title = form(page).getByRole('textbox', { name: '標題' });
  // The narrower one breaks the words in the buttons, so they take more of the form.
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 780 });
    await bar(page).getByRole('button', { name: '下一步' }).click();
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport({ ratio: 1 });
    const [field, buttons] = await Promise.all([title.boundingBox(), form(page).locator('.promote-send').boundingBox()]);
    if (!field || !buttons) throw new Error('the title or the buttons have no place on the screen');
    expect(field.y + field.height, 'the buttons lie over the title').toBeLessThanOrEqual(buttons.y);
    // On the narrower one the text above the field has more lines than fit.
    if (width === 390) await expect(form(page).getByText('Bob 同意後才會建立。')).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath('promote-form-phone-' + String(width) + '.png') });
    await form(page).getByRole('button', { name: '回去重選' }).click();
  }
});

test('360 寬打開升級表單：要對方同意、誰看得到這兩段都完整留在畫面上', async ({ page }) => {
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await sidebar(page).locator('[data-section="dms"]').getByText('Bob', { exact: true }).click();
  await page.setViewportSize({ width: 390, height: 780 });
  const message = page.getByRole('list', { name: '訊息' }).locator('li.message', { hasText: '收到，我下午回你。' });
  await message.hover();
  await message.getByRole('button', { name: /^更多：/ }).click();
  await page.getByRole('menuitem', { name: '升級成工作項' }).click();
  await page.setViewportSize({ width: 360, height: 780 });
  await bar(page).getByRole('button', { name: '下一步' }).click();
  // Wait for the form to have scrolled to the title: before that it shows its top, whatever it does next.
  await expect(form(page).getByRole('textbox', { name: '標題' })).toBeFocused();
  const readers = form(page).getByRole('region', { name: '誰看得到' });
  await expect(readers.getByText('Bob 同意後才會建立。')).toBeInViewport({ ratio: 1 });
  await expect(readers.getByText(/^同意後，/)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('promote-form-phone-readers-360.png') });
});
