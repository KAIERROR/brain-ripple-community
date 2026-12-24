import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { category, messageAdd } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const line = (page: Page, text: string) => messages(page).locator('li.message', { hasText: text });
const bar = (page: Page) => page.getByRole('group', { name: '選取要升級的訊息' });
const form = (page: Page) => page.getByRole('form', { name: '升級訊息' });
const level = (page: Page) => form(page).getByRole('combobox', { name: '資料等級' });

async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
}

async function promoteFrom(page: Page, text: string, label: string) {
  await line(page, text).hover();
  await line(page, text).getByRole('button', { name: /^更多：/ }).click();
  await page.getByRole('menuitem', { name: label }).click();
}

test('頻道訊息升級成工作項：選單、勾選、誰看得到、建立；內部頻道沒有「公開」可選', async ({ page }) => {
  await openMock(page);
  await sidebar(page).getByText('# 產品', { exact: true }).click();
  await promoteFrom(page, '私訊隔離的測試我來寫。', '升級成工作項／決策');
  await expect(bar(page)).toContainText('已選 1 則（最多 20 則）');
  // The whole row ticks (a phone has no small target to hit); nothing ticked: no 下一步.
  await line(page, '私訊隔離的測試我來寫。').getByRole('paragraph').click();
  await expect(bar(page).getByRole('button', { name: '下一步' })).toBeDisabled();
  await line(page, '私訊隔離的測試我來寫。').getByRole('checkbox').check();
  await line(page, '可以幫忙看一下左側欄的順序嗎？').getByRole('checkbox').check();
  await expect(bar(page)).toContainText('已選 2 則');
  await page.screenshot({ path: test.info().outputPath('s5k-01d-picking.png') });
  await bar(page).getByRole('button', { name: '下一步' }).click();

  await expect(form(page).getByRole('radio', { name: '決策' })).toBeEnabled();
  // Never wider than the channel: 公開 is not in the menu.
  await expect(level(page)).toHaveValue('internal');
  await expect(level(page).getByRole('option', { name: '公開' })).toHaveCount(0);
  await expect(form(page)).toContainText('選「內部」：外圈看得到。');
  await expect(form(page)).toContainText(`這 2 則訊息會複製成一筆工作項，資料等級是「內部」，${defaultTierLabels.core}、${defaultTierLabels.inner}和${defaultTierLabels.outer}看得到，不只這個頻道的成員。`);
  await expect(form(page).getByRole('button', { name: '建立工作項' })).toBeDisabled();
  await form(page).getByRole('textbox', { name: '標題' }).fill('整理左側欄（假資料）');
  // The form scrolls inside itself here: what is copied is read before the title, and the buttons stay.
  await expect(form(page).getByText('可能會讀到這段內容')).toBeInViewport({ ratio: 1 });
  await expect(form(page).getByRole('button', { name: '建立工作項' })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('s5k-01d-form.png') });
  await form(page).getByRole('button', { name: '建立工作項' }).click();
  const made = page.getByRole('status').filter({ hasText: '已建立工作項「整理左側欄（假資料）」' });
  await expect(made.getByRole('link', { name: '查看工作項' })).toHaveAttribute('href', '#/work-items');
  await expect(messages(page).getByRole('checkbox')).toHaveCount(0);
  await made.getByRole('button', { name: '關閉' }).click();
  await expect(made).toHaveCount(0);
});

test('公開頻道可以升級成決策，預設「機密」；選「公開」會說訪客也看得到，換目標回到預設', async ({ page }) => {
  await openMock(page);
  await (await messageAdd(page)).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await page.getByRole('button', { name: '加入 閒聊' }).click();
  await page.getByRole('textbox', { name: '訊息' }).fill('週五一起吃麵（假資料）');
  await page.getByRole('button', { name: '送出' }).click();
  await promoteFrom(page, '週五一起吃麵（假資料）', '升級成工作項／決策');
  await bar(page).getByRole('button', { name: '下一步' }).click();
  await form(page).getByRole('radio', { name: '決策' }).check();
  await expect(form(page)).toContainText(`這 1 則訊息會複製成一筆決策，資料等級是「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到，不只這個頻道的成員。`);
  await page.screenshot({ path: test.info().outputPath('s5k-01d-decision.png') });
  await level(page).selectOption({ label: '公開' });
  await expect(form(page)).toContainText('選「公開」：訪客也看得到，包含訊息原文。');
  await expect(form(page)).toContainText(`資料等級是「公開」，全公司都看得到，包含${defaultTierLabels.guest}。`);
  await page.screenshot({ path: test.info().outputPath('s5k-01d-level-public.png') });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 780 });
  await level(page).scrollIntoViewIfNeeded();
  await expect(level(page)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('s5k-01d-level-public-phone.png') });
  if (size) await page.setViewportSize(size);
  // Another target starts at its own default again.
  await form(page).getByRole('radio', { name: '工作項' }).check();
  await expect(level(page)).toHaveValue('internal');
  await form(page).getByRole('radio', { name: '決策' }).check();
  await expect(level(page)).toHaveValue('confidential');
  await form(page).getByRole('textbox', { name: '標題' }).fill('週五午餐');
  await form(page).getByRole('button', { name: '建立決策' }).click();
  await expect(page.getByRole('link', { name: '查看決策' })).toHaveAttribute('href', /^#\/decision\/dec_/);
});

test('私訊只能升級成工作項，先送出申請等對方同意；手機寬度整列可點、按鈕都在畫面內', async ({ page }) => {
  await openMock(page);
  await sidebar(page).locator('[data-section="dms"]').getByText('Bob', { exact: true }).click();
  await page.setViewportSize({ width: 390, height: 780 });
  await promoteFrom(page, '收到，我下午回你。', '升級成工作項');
  await line(page, '報價單放這裡').getByText('報價單放這裡（假資料），你看一下。').click();
  await expect(bar(page)).toContainText('已選 2 則');
  await expect(bar(page).getByRole('button', { name: '下一步' })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('s5k-01d-phone-picking.png') });
  await bar(page).getByRole('button', { name: '下一步' }).click();
  await expect(form(page).getByRole('radio')).toHaveCount(0);
  await expect(form(page)).toContainText('Bob 同意後才會建立。');
  await expect(form(page)).toContainText(`資料等級是「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到`);
  await form(page).getByRole('textbox', { name: '標題' }).fill('回覆報價（假資料）');
  await page.screenshot({ path: test.info().outputPath('s5k-01d-phone-form.png') });
  const send = form(page).getByRole('button', { name: '送出，等對方同意' });
  await send.scrollIntoViewIfNeeded();
  await expect(send).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('s5k-01d-phone-form-end.png') });
  await send.click();
  await expect(page.getByRole('status').filter({ hasText: '已送出「回覆報價（假資料）」，等對方同意後才會建立工作項。' })).toBeVisible();
});
