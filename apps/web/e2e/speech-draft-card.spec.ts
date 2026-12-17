// Fake card: a channel message an Agent may not send by itself waits on a decision card, with its draft.
import { expect, test } from '@playwright/test';
import { sidebar } from './nav.ts';

test('the draft keeps its lines and stays inside the card, on a wide and on a phone-sized page', async ({ page }) => {
  const info = test.info();
  const now = Date.now();
  await page.route('**/api/decision-cards?status=pending', async route => {
    const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
    await route.fulfill({ json: { items: [{
      id: 'dcc_fake_draft', task_id: 'tsk_fake_draft', agent_id: 'agt_fake_draft', origin_user_id: me.user.id,
      question: '假資料：要在頻道送出這段話嗎？',
      options: [{ id: 'send', label: '送出', detail: '' }, { id: 'keep', label: '先不要', detail: '' }],
      recommended: null, risk: '', on_timeout: 'stay', status: 'pending', answer: null, answered_at: null,
      speech_draft: '假資料：第一行\n第二行，網址 https://example.test/' + 'a'.repeat(120),
      due_at: new Date(now + 3 * 3600_000).toISOString(), created_at: new Date(now).toISOString(),
    }] } });
  });
  await page.goto(String(info.config.metadata['webUrl']));
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  const card = page.getByRole('region', { name: /^要我處理/ }).getByRole('article', { name: '決定卡：假資料：要在頻道送出這段話嗎？' });
  const draft = card.getByText('第二行');
  await expect(card.getByText('發言草稿', { exact: true })).toBeVisible();
  for (const [name, width] of [['wide', 1280], ['phone', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    await draft.scrollIntoViewIfNeeded();
    // Visible is not enough: the menu or the bottom bar may lie over the card.
    await expect.poll(() => draft.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
    expect(await draft.evaluate(element => element.innerText.split('\n').length)).toBe(2);
    await card.screenshot({ path: info.outputPath('speech-draft-' + name + '.png') });
  }
});
