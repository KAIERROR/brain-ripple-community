import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { agentApiPaths, decisionCardList } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import { takeoverList, takeoverPaths } from '@brain-ripple/contracts/takeover-payment';

import { column, phone, signIn, signOutAll } from './home-company-fixtures.ts';
import { picture } from './picture.ts';
import { readSynced } from './synced-read.ts';

// A decision card and a takeover card on the home page, in the words the server sent. The answers of the server are FAKE
// (each parsed with the contract); apps/api/test/agent-card-shown-text.integration.ts tests which words the real API sends.

test.afterEach(signOutAll);

const together = { id: 'together', label: '請 @Agent 一起做', detail: '@Agent 整理前半，這個 Agent 整理後半。' };
const words = {
  question: '假資料：要請 @Agent 一起整理嗎？',
  options: [together, { id: 'alone', label: '不請 @Agent', detail: '這個 Agent 自己做完。' }],
  reason: '@Agent 上週做過同一份。',
  risk: '@Agent 會看到這份草稿。',
};
const note = '假資料：@Agent 要我先登入，\n再請 @Agent 接著做。';

async function waitingCards(page: Page) {
  const me = meView.parse(await readSynced(page, '/api/me')).user_id;
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const answer = (path: string, json: unknown) => page.route(url => url.pathname === path, route =>
    route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback());
  await answer(agentApiPaths.decisionCards, decisionCardList.parse({ items: [{
    id: 'dcc_fake_words', task_id: 'tsk_fake_words', agent_id: 'agt_fake_words', origin_user_id: me,
    question: words.question, options: words.options, recommended: { option_id: together.id, reason: words.reason }, risk: words.risk,
    on_timeout: 'stay', status: 'pending', answer: null, answered_at: null, due_at: at(180), created_at: at(-1),
  }] }));
  await answer(takeoverPaths.list, takeoverList.parse({ items: [{
    id: 'tko_fake_words', task_id: 'tsk_fake_words', agent_name: '研究助理（假資料）', reason: 'sign_in', site_origin: 'https://example.test',
    note, state: 'waiting', created_at: at(-1), expires_at: at(14), resolved_at: null,
  }] }));
}

/** Compares the whole text, not a part of it: a word lost, added or written in another way is seen. */
const reads = (place: Locator, text: string) => expect.poll(() => place.textContent()).toBe(text);

async function insideTheWindow(card: Locator) {
  await expect.poll(() => card.evaluate(item => item.getBoundingClientRect().right - window.innerWidth)).toBeLessThanOrEqual(0);
  await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
}

/** Scrolls to the first of `shown`, as a person would, then saves the picture. */
async function scrolledPicture(page: Page, name: string, shown: readonly [Locator, ...Locator[]]) {
  await shown[0].evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  await picture(page, name, shown);
}

test('a decision card and a takeover card show the words the server sent, on a wide and on a phone-sized page', async ({ browser }) => {
  const page = await signIn(browser, 'alice');
  await waitingCards(page);
  await page.goto('/');
  const place = column(page, '要你處理');
  const decision = place.getByRole('article', { name: '決定卡：' + words.question, exact: true });
  const takeover = place.getByRole('article', { name: '請你接手：這個網站要登入', exact: true });

  for (const width of ['wide', 'narrow'] as const) {
    if (width === 'narrow') await phone(page, '要你處理');
    await expect(decision).toBeVisible();
    await reads(decision.locator('.question'), words.question);
    for (const [index, option] of words.options.entries()) {
      await reads(decision.locator('.option strong').nth(index), option.label);
      await reads(decision.locator('.option small').nth(index), option.detail);
    }
    await reads(decision.locator('.recommendation > strong'), 'Agent 建議「' + together.label + '」');
    await reads(decision.locator('.reason'), words.reason);
    await reads(decision.locator('p.risk'), words.risk);
    await expect(decision).not.toContainText('agt_');
    await insideTheWindow(decision);
    await scrolledPicture(page, 'agent-card-words-decision-' + width, [
      decision.locator('fieldset'), decision.locator('.question'), decision.locator('.reason'), decision.locator('p.risk'),
    ]);

    await expect(takeover).toBeVisible();
    await reads(takeover.locator('.plain-words'), note);
    await expect(takeover).not.toContainText('agt_');
    await insideTheWindow(takeover);
    // The paragraph and not the words in it: the note has two lines, and the middle of its words is the gap between them.
    await scrolledPicture(page, 'agent-card-words-takeover-' + width, [
      takeover.locator('p.detail'), takeover.getByRole('button', { name: '完成了，繼續' }),
    ]);
  }
});
