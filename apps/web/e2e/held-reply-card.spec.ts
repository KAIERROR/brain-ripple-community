// Fake cards: an Agent's reply its owner has to approve, and a draft whose card carries the limited-reading reminder.
import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { sidebar } from './nav.ts';

const replyQuestion = '這則 Agent 回覆涉及承諾，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？';
const draftQuestion = '這則 Agent 草稿涉及承諾，你希望怎麼處理？';
const reminder = '這項工作讀過只有部分人能讀的內容，頻道成員不一定有權看。';
const replyText = '假資料：週五下班前可以把第二版交給你。';
const draftText = '假資料：下週一可以開始整理訪談稿。';

/** Visible is not enough: the menu or the bottom bar may lie over it. Looks at its top, middle and bottom. */
const uncovered = (target: Locator) => expect.poll(() => target.evaluate(element => {
  const box = element.getBoundingClientRect();
  return [box.top + 4, box.top + box.height / 2, box.bottom - 4]
    .every(y => element.contains(document.elementFromPoint(box.left + box.width / 2, y)));
})).toBe(true);

test('the held reply card and the limited-reading reminder show whole, on a wide and on a phone-sized page', async ({ page }) => {
  const info = test.info();
  const now = Date.now();
  await page.route('**/api/decision-cards?status=pending', async route => {
    const me = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
    const common = {
      agent_id: 'agt_fake_held', origin_user_id: me.user.id, recommended: null, risk: '', on_timeout: 'stay',
      status: 'pending', answer: null, answered_at: null,
      due_at: new Date(now + 3 * 3600_000).toISOString(), created_at: new Date(now).toISOString(),
    };
    await route.fulfill({ json: { items: [
      { ...common, id: 'dcc_fake_reply', task_id: 'tsk_fake_reply', held_message_id: 'msg_fake_reply',
        question: replyQuestion, speech_draft: replyText,
        options: [{ id: 'approve', label: '核准（可改字）', detail: '' }, { id: 'discard', label: '放棄這則回覆', detail: '' }] },
      { ...common, id: 'dcc_fake_limited', task_id: 'tsk_fake_limited', limited_notice: true,
        question: draftQuestion, speech_draft: draftText,
        options: [{ id: 'revise', label: '請 Agent 改寫', detail: '' }, { id: 'discard', label: '放棄這則發言', detail: '' }] },
    ] } });
  });
  await page.goto(String(info.config.metadata['webUrl']));
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  const waiting = page.getByRole('region', { name: /^要你處理/ });
  const reply = waiting.getByRole('article', { name: '決定卡：' + replyQuestion });
  const limited = waiting.getByRole('article', { name: '決定卡：' + draftQuestion });
  const box = reply.getByLabel('回覆內容（核准前可以改字）');
  const approve = reply.getByRole('button', { name: '核准（可改字）', exact: true });
  const discard = reply.getByRole('button', { name: '放棄這則回覆', exact: true });
  const note = limited.getByRole('note');

  for (const [name, width] of [['wide', 1280], ['phone', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    for (const [card, picture, parts] of [
      [reply, 'held-reply', [reply.locator('.question').filter({ hasText: replyQuestion }), box, approve, discard]],
      [limited, 'limited-notice', [note, limited.locator('.speech-draft p').filter({ hasText: draftText })]],
    ] as const) {
      // The rest of the page may still be loading and push the card away, so scroll again until it stays on screen.
      await expect(async () => {
        await card.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
        await expect(card).toBeInViewport({ ratio: 1, timeout: 1000 });
      }).toPass({ timeout: 15_000 });
      await uncovered(card);
      for (const part of parts) {
        await expect(part).toBeInViewport({ ratio: 1 });
        await uncovered(part);
      }
      await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
      if (card === reply) {
        await expect(box).toHaveValue(replyText);
        await expect(approve).toBeEnabled();
        await expect(discard).toBeEnabled();
        await expect(reply.getByRole('note')).toHaveCount(0);
      } else {
        await expect(note).toHaveText(reminder);
      }
      await card.screenshot({ path: info.outputPath(picture + '-' + name + '.png') });
    }
  }
});
