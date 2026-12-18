import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { category } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
const needsMe = (page: Page) => page.getByRole('region', { name: /^要你處理/ });
const asks = (page: Page) => needsMe(page).getByRole('list', { name: '私訊升級的申請' });
const card = (page: Page) => page.getByRole('article', { name: '同意卡：整理報價單（假資料）' });

async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.goto(configUrl('mockUrl'));
}

test('要你處理只寫誰和幾則，點進私訊看完內容再同意；預設焦點在拒絕', async ({ page }) => {
  await openMock(page);
  await expect(asks(page)).toContainText('Bob 想把私訊裡的 2 則訊息升級成工作項');
  // Only this line: other cards in 「要你處理」 (a fake dispatched task) may say 報價 themselves.
  await expect(asks(page)).not.toContainText('報價');
  await page.screenshot({ path: test.info().outputPath('s5k-01e-home.png') });
  await asks(page).getByRole('link', { name: '看內容再決定' }).click();

  await expect(card(page)).toContainText('報價單放這裡（假資料），你看一下。');
  await expect(card(page)).toContainText('收到，我下午回你。');
  await expect(card(page)).not.toContainText('去年的合約');
  await expect(card(page)).toContainText(`同意後，這 2 則訊息會複製成一筆工作項，資料等級是「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到`);
  await expect(card(page).getByRole('button', { name: '拒絕' })).toBeFocused();
  await expect(card(page).getByRole('button', { name: '同意' })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('s5k-01e-card.png') });
  await card(page).getByRole('button', { name: '同意' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已建立工作項「整理報價單（假資料）」' })
    .getByRole('link', { name: '查看工作項' })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await category(page, '首頁');
  await expect(needsMe(page)).toBeVisible();
  await expect(asks(page)).toHaveCount(0);
});

test('手機寬度：拒絕在上、兩個按鈕全寬而且都在畫面內；拒絕後什麼都不建立', async ({ page }) => {
  await openMock(page);
  await asks(page).getByRole('link', { name: '看內容再決定' }).click();
  await page.setViewportSize({ width: 390, height: 780 });
  const decline = card(page).getByRole('button', { name: '拒絕' });
  const accept = card(page).getByRole('button', { name: '同意' });
  await expect(decline).toBeInViewport({ ratio: 1 });
  await expect(accept).toBeInViewport({ ratio: 1 });
  // On the screen is not enough: nothing (the bottom bar) may lie over the buttons.
  for (const button of [decline, accept]) {
    expect(await button.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2));
    })).toBe(true);
  }
  const [upper, lower] = [await decline.boundingBox(), await accept.boundingBox()];
  expect(upper && lower && upper.y + upper.height <= lower.y && upper.width > 300 && lower.width > 300).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('s5k-01e-phone.png') });
  await decline.click();
  await expect(page.getByRole('status').filter({ hasText: '已拒絕。什麼都沒有建立，訊息仍然只在這個私訊裡。' })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});
