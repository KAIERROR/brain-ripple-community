import { expect, test } from '@playwright/test';
import { sidebar, signInHere } from './nav.ts';

for (const [size, viewport] of [['wide', { width: 1280, height: 800 }], ['narrow', { width: 390, height: 844 }]] as const) {
  test(`confirming a card that a stop ended says so and shows it stopped, ${size} (preview data)`, async ({ browser }) => {
    test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await page.goto('/?as=bob');
    await signInHere(page);
    await page.goto(String(test.info().config.metadata['mockUrl']));
    const card = page.getByRole('region', { name: '派工卡' }).getByRole('article', { name: '示範：確認前已被停止', exact: true });
    await expect(card).toBeVisible();
    // At phone width an open second column lies over the page.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    const state = card.locator('header');
    await expect(state).toContainText('等你確認');

    await card.getByRole('button', { name: '確認派工', exact: true }).click();
    const said = card.getByRole('alert');
    await expect(said).toHaveText('這張卡已停止，不能再確認。需要的話請重新派一張。');
    // Read again: it shows as stopped, with why, and cannot be confirmed any more.
    await expect(state).toContainText('已停止');
    await expect(card).toContainText('你按了「停止」。原因：停止 Agent 時，這張卡還沒開工，已一起停止。');
    await expect(card).not.toContainText('取消了這一項');
    await expect(card.getByRole('button', { name: '確認派工', exact: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: '再試一次', exact: true })).toHaveCount(0);
    await expect(card).not.toContainText('操作沒有成功。');

    await said.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(said).toBeInViewport({ ratio: 1 });
    // Nothing runs out of the card sideways.
    expect(await card.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await card.screenshot({ path: test.info().outputPath(`dispatch-confirm-stopped-${size}.png`) });
    await context.close();
  });
}
