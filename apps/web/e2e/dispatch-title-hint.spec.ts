import { expect, test } from '@playwright/test';

import { sidebar, signInHere } from './nav.ts';

const cardHint = '標題只有讀得到這個等級的人看得到，細節寫在派工卡。';
const formHint = '看得到這個工作項的人，都看得到標題和說明；只給少數人看的細節，不要寫在這裡。';
const sizes = [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 1300 }]] as const;

test('新增工作項：寫明看得到工作項的人都看得到標題和說明、少數人看的細節不要寫在這裡，寬窄畫面都看得到；新增決策沒有這句', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await page.getByRole('button', { name: '新增工作項' }).click();
  const form = page.getByRole('form', { name: '新增工作項' });
  for (const [size, viewport] of sizes) {
    await page.setViewportSize(viewport);
    // At phone width an open second column lies over the page.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    for (const field of ['標題', '說明']) await expect(form.getByLabel(field)).toHaveAccessibleDescription(formHint);
    await form.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(form.getByText(formHint)).toBeInViewport({ ratio: 1 });
    expect(await form.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await form.screenshot({ path: test.info().outputPath('work-item-hint-' + size + '.png') });
  }
  await page.setViewportSize(sizes[0][1]);
  await page.getByRole('button', { name: '決策', exact: true }).click();
  await page.getByRole('button', { name: '新增決策' }).click();
  const decision = page.getByRole('form', { name: '新增決策' });
  await expect(decision.getByLabel('標題')).toBeVisible();
  await expect(decision.getByText(formHint)).toHaveCount(0);
});

test('派工卡：標題下寫明誰看得到標題、細節寫在哪裡，寬窄畫面都看得到（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await signInHere(page);
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const card = page.getByRole('region', { name: '派工卡' }).getByRole('article').filter({ hasText: '這項是自動派工' }).first();
  for (const [size, viewport] of sizes) {
    await page.setViewportSize(viewport);
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    await card.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(card.getByText(cardHint)).toBeInViewport({ ratio: 1 });
    expect(await card.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await card.screenshot({ path: test.info().outputPath('card-title-hint-' + size + '.png') });
  }
});
