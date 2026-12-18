import { expect, test } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { sidebar, signInHere } from './nav.ts';

test('派工卡的文字被移除後：卡片和成果寫明已移除，還能繼續做，寬窄畫面都看得到（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await signInHere(page);
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const removed = page.getByRole('region', { name: '派工卡' }).getByRole('article', { name: '已由管理員移除', exact: true });
  await expect(removed).toHaveCount(2);
  const ongoing = removed.filter({ hasText: '卡片沒有取消。' });
  const finished = removed.filter({ hasText: '成果的文字已由管理員移除。' });
  for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 1300 }]] as const) {
    await page.setViewportSize(viewport);
    // At phone width an open second column lies over the page.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    for (const [name, card] of [['ongoing', ongoing], ['finished', finished]] as const) {
      await expect(card).toHaveCount(1);
      await expect(card.getByRole('heading', { name: '已由管理員移除', exact: true })).toBeVisible();
      for (const term of ['為何交給你', '要交回什麼']) {
        await expect(card.locator('dt', { hasText: term }).locator('xpath=following-sibling::dd[1]')).toHaveText('已由管理員移除');
      }
      await expect(card).toContainText('這張派工卡的文字已由管理員移除。');
      await expect(card).toContainText(`它開出的工作可能還有副本，需要時請${defaultTierLabels.core}到那件工作分別移除。`);
      // The words every other made-up card has.
      for (const original of ['你熟悉這次訪談的背景。', '一份可以分享給專案同事的重點清單。']) await expect(card).not.toContainText(original);
      await card.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
      await expect(card.getByText('這張派工卡的文字已由管理員移除。')).toBeInViewport();
      // Nothing runs out of the card sideways.
      expect(await card.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      await card.screenshot({ path: test.info().outputPath('removed-' + name + '-' + size + '.png') });
    }
    await expect(ongoing.getByRole('button', { name: '完成，請驗收' })).toBeVisible();
    await expect(finished.getByText('查看成果')).toHaveCount(0);
  }
});
