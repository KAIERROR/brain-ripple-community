import { expect, test } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { signInHere } from './nav.ts';

for (const [size, viewport] of [['wide', { width: 1280, height: 800 }], ['narrow', { width: 390, height: 844 }]] as const) {
  test(`a stop that is not complete says to press again, ${size}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await page.goto('/?as=alice');
    await signInHere(page);
    // Answered here, so no work of the other tests stops: the first press is not complete, the second one is.
    const answers = [{ stopped_task_ids: ['tsk_fake_one', 'tsk_fake_two'], complete: false }, { stopped_task_ids: [], complete: true }];
    await page.route('**' + agentApiPaths.stop, route => route.fulfill({ json: { ...answers.shift(), deadline_at: new Date().toISOString() } }));
    const press = async () => {
      await page.getByRole('button', { name: '停止 Agent 工作' }).click();
      await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停我的/ }).click();
    };

    await press();
    const incomplete = page.getByRole('alert').filter({ hasText: '停止沒有全部完成' });
    await expect(incomplete).toHaveText('停止沒有全部完成，請再按一次。已停止 2 件');
    await expect(incomplete).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`stop-incomplete-${size}.png`) });
    await expect(page.getByRole('status').filter({ hasText: '已停止' })).toHaveCount(0);

    await press();
    await expect(page.getByRole('status').filter({ hasText: '已停止' })).toHaveText('已停止 0 件');
    await expect(incomplete).toHaveCount(0);
    await context.close();
  });
}
