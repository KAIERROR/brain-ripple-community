// Fake list: a schedule 「停止」 paused says so on its card, on a wide and on a phone-sized page. It is mine, so it
// tells me it is mine to turn back on.
import { scheduleApiPaths } from '@brain-ripple/contracts/schedules';
import type { Schedule } from '@brain-ripple/contracts/schedules';
import { expect, test } from '@playwright/test';
import { fromMore, sidebar } from './nav.ts';

test('a schedule paused by a stop says why on its card, and stays off', async ({ page }) => {
  const info = test.info();
  const now = new Date().toISOString();
  await page.route('**' + scheduleApiPaths.list, async route => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
    const paused: Schedule = {
      id: 'sch_fake_paused', owner_id: me.user.id, agent_id: 'agt_fake_paused', title: '假資料：每天整理進度',
      instructions: '整理進度', trigger: { kind: 'cron', cron: '0 9 * * *', timezone: 'Asia/Taipei' },
      completion: { kind: 'never' }, action_level: 'A1', data_level: 'internal', enabled: false,
      disabled_reason: 'emergency_stop', completed_at: null, next_run_at: null, last_run: null, has_webhook_token: false,
      created_at: now, updated_at: now,
    };
    await route.fulfill({ json: { items: [paused] } });
  });
  await page.goto(String(info.config.metadata['webUrl']));
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  await fromMore(page, '排程');
  const card = page.getByRole('article', { name: '排程：假資料：每天整理進度' });
  await expect(card).toContainText('按停止時暫停，需要你按恢復');
  await expect(card.getByRole('button', { name: '開啟排程：假資料：每天整理進度' })).toHaveAttribute('aria-pressed', 'false');
  const state = card.getByText('按停止時暫停，需要你按恢復');
  for (const [name, width] of [['wide', 1280], ['phone', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    // On a phone the side column opens over the page; picking the page in it closes it, as a person would.
    const all = page.getByRole('button', { name: '全部排程', exact: true });
    if (name === 'phone' && await all.isVisible()) await all.click();
    await state.scrollIntoViewIfNeeded();
    // Visible is not enough: the menu or the bottom bar may lie over the card.
    await expect.poll(() => state.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath('schedule-paused-by-stop-' + name + '.png') });
  }
});
