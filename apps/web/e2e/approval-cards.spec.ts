import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import {
  agentApiPaths, approvalList, approvalRecord, staffMessagePage, staffMessageRecord, taskList, taskRecord,
} from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { dmApiPaths, dmThreadPage } from '@brain-ripple/contracts/dm';

import { column, phone, signIn, signOutAll } from './home-company-fixtures.ts';
import { picture } from './picture.ts';
import { readSynced } from './synced-read.ts';

// A card and its message in the chat, on every page that draws them. The answers of the server are FAKE (each parsed with
// the contract). Their words are fixtures/approval-cards.json: apps/api/test/approval-cards.integration.ts tests that the
// real API sends exactly these words, so the two tests together follow one request from the Mac to the screen.

test.afterEach(signOutAll);

interface Shown { server: string; tool: string; detail: string[]; typed: string }
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/approval-cards.json', import.meta.url), 'utf8')) as Shown;
/** The one line that does not look as it was sent: a character nobody can see stands there as its code. */
const marked = '・marks：藏字U+202E在這裡，U+E003也是';
const typingDetail = '在 Chrome 的欄位打字（假資料）';

/** `length`: how many characters the step types, when some of them are hidden on the card. */
interface Card { name: string; action: string; detail: string; onPage: string; typed: string | null; length?: number }
const call: Card = {
  name: 'call', action: 'mcp.' + fixture.server + '.' + fixture.tool, detail: fixture.detail.join('\n'),
  onPage: fixture.detail.map(line => line.startsWith('・marks：') ? marked : line).join('\n'), typed: null,
};
const typing: Card = {
  name: 'typing', action: 'computer_use.type', detail: typingDetail, onPage: typingDetail, typed: fixture.typed,
};
const cards = [call, typing];
type Chat = 'staff' | 'agent';
/** Each chat has messages of its own: the page keeps them by id. */
const messageId = (chat: Chat, card: Card) => 'msg_fake_' + chat + '_' + card.name;
const opening = ' 要執行需要你核准的動作（A3）：';

/** An Agent of my own, and pieces of its work that each wait on a card. */
async function waitingCards(page: Page, held: readonly Card[] = cards) {
  const me = meView.parse(await readSynced(page, '/api/me')).user_id;
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '核准卡 ' + crypto.randomUUID().slice(0, 6), kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

  const tasks = held.map(card => {
    const title = '假資料：等核准的工作 ' + card.name;
    return taskRecord.parse({
      id: 'tsk_fake_' + card.name, tenant_id: 'tnt_fake', request_id: 'req_fake_' + card.name, agent_id: agent.id,
      status: 'awaiting_approval',
      executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
      summary: null, result: null, error_kind: null, error_message: null, run_record_id: null, created_at: at(-60), updated_at: at(-30),
      computer_use_possible: false,
      handoff: {
        version: 1, id: 'hnd_fake_' + card.name, tenant_id: 'tnt_fake', origin_user_id: me, hop: 1, to_agent_id: agent.id,
        chain: [{ kind: 'user', id: me }, { kind: 'agent', id: agent.id }], action_level: 'A1', data_level: 'internal',
        parent_task_id: null, request_id: 'req_fake_' + card.name, created_at: at(-60),
        task: { title, instructions: title, expected_output: '' }, context: { message_ids: [], source_ids: [] },
      },
    });
  });
  const approvals = held.map(card => approvalRecord.parse({
    id: 'apr_fake_' + card.name, tenant_id: 'tnt_fake', task_id: 'tsk_fake_' + card.name, agent_id: agent.id, origin_user_id: me,
    action: card.action, detail: card.detail, status: 'pending', decided_by: null, decided_at: null,
    created_at: at(-30), expires_at: at(3600), kind: card.typed === null ? 'action' : 'computer_use',
    ...(card.typed !== null && { computer_use: {
      app: { bundle_id: 'com.google.Chrome', name: 'Chrome' }, act: 'type', target: '欄位（假資料）',
      text_preview: card.typed, text_length: card.length ?? card.typed.length,
    } }),
  }));
  const said = (chat: Chat) => held.map(card => staffMessageRecord.parse({
    id: messageId(chat, card), owner_id: me, role: 'staff', agent_id: chat === 'agent' ? agent.id : null,
    body: '@[' + agent.name + '](' + agent.id + ')' + opening + card.action + '\n' + card.detail,
    task_id: 'tsk_fake_' + card.name, approval_id: 'apr_fake_' + card.name, created_at: at(-30),
  }));
  const asked = held.map(card => staffMessageRecord.parse({
    id: 'msg_fake_asked_' + card.name, owner_id: me, agent_id: agent.id, role: 'user', body: '假資料：請開始',
    task_id: 'tsk_fake_' + card.name, approval_id: null, created_at: at(-60),
  }));

  const answer = (path: string, json: (query: URLSearchParams) => unknown) => page.route(url => url.pathname === path, route =>
    route.request().method() === 'GET' ? route.fulfill({ json: json(new URL(route.request().url()).searchParams) }) : route.fallback());
  await answer(agentApiPaths.approvals, query => approvalList.parse({ items: query.get('status') === 'pending' ? approvals : [] }));
  await answer(agentApiPaths.tasks, () => taskList.parse({ items: tasks }));
  await answer(agentApiPaths.staffMessages, () => staffMessagePage.parse({ items: said('staff'), has_more: false }));
  await answer(dmApiPaths.messages(agent.id), () => dmThreadPage.parse({ items: [...asked, ...said('agent')], has_more: false }));
  return agent;
}

/** Compares the whole text, not a part of it: a word lost, added or written in another way is seen. */
const reads = (words: Locator, text: string) => expect.poll(() => words.textContent()).toBe(text);

async function cardReads(place: Locator, card: Card) {
  await expect(place).toBeVisible();
  const title = place.locator('h3, dt + dd').and(place.getByText(card.action, { exact: true }));
  // Measure the text itself: the card and heading boxes can fit even when the text overflows.
  await expect.poll(() => title.evaluate(element => {
    const container = element.closest('article.approval-card, section.inline-decision');
    if (!container) throw new Error('approval title has no card');
    const cardBounds = container.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const textBounds = range.getBoundingClientRect();
    return Math.max(cardBounds.left - textBounds.left, textBounds.right - cardBounds.right);
  }), { message: 'the approval title stays inside the card' }).toBeLessThanOrEqual(0);
  await reads(place.locator('.detail:not(.typed) .plain-words'), card.onPage);
  await expect(place.locator('.detail a, .detail .mention')).toHaveCount(0);
  if (card.typed === null) return;
  await reads(place.locator('.detail-label'), '要打的字（共 84 字）：');
  await reads(place.locator('.detail.typed .plain-words'), card.typed);
}

/** The card ends inside the window: a chat scrolls sideways by itself, so the width of the page does not say it. */
const fitsWindow = (place: Locator) => expect.poll(() => place.evaluate(node => node.getBoundingClientRect().right - window.innerWidth),
  { message: 'the card goes past the right edge of the window' }).toBeLessThanOrEqual(0);

const messageWords = (page: Page, chat: Chat, card: Card) => page.locator('li[data-id="' + messageId(chat, card) + '"] p.body');

async function messageReads(page: Page, chat: Chat, name: string, card: Card) {
  const words = messageWords(page, chat, card);
  await reads(words, '@' + name + opening + card.action + '\n' + card.onPage);
  await expect(words.locator('a')).toHaveCount(0);
}

/** Scrolls to the first of `shown`, as a person would, then saves the picture. Both again when the chat moved to its end meanwhile. */
async function scrolledPicture(page: Page, name: string, shown: readonly [Locator, ...Locator[]]) {
  await expect(async () => {
    await shown[0].evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await picture(page, name, shown, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

/** Reads both cards, and in a chat their messages, as wide as a computer shows them and as narrow as a phone, with pictures of each. */
async function readsAndPictures(page: Page, name: string, place: (card: Card) => Locator, narrow: () => Promise<void>, chat?: { kind: Chat; agent: string }) {
  const wide = page.viewportSize();
  for (const width of ['wide', 'narrow'] as const) {
    if (width === 'narrow') await narrow();
    for (const card of cards) {
      await cardReads(place(card), card);
      await fitsWindow(place(card));
      if (chat) await messageReads(page, chat.kind, chat.agent, card);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the window')
      .toBeLessThanOrEqual(0);
    const marks = place(call).locator('.detail .unseen');
    await scrolledPicture(page, `${name}-marks-${width}`, [marks.first(), marks.last()]);
    const types = place(typing);
    await scrolledPicture(page, `${name}-typed-${width}`, [
      types.locator('.detail.typed'), types.locator('.detail-label'),
      types.getByRole('button', { name: /^核准/ }), types.getByRole('button', { name: '拒絕', exact: true }),
    ]);
    if (chat) await scrolledPicture(page, `${name}-message-${width}`, [messageWords(page, chat.kind, typing)]);
  }
  if (wide) await page.setViewportSize(wide);
}

test('a card and its message say every word as it was sent, unseen characters marked, at home and in both chats', async ({ browser }) => {
  expect(fixture.detail.filter(line => line.startsWith('・marks：')), 'one line has characters nobody can see').toHaveLength(1);
  const page = await signIn(browser, 'alice');
  const agent = await waitingCards(page);
  const asPhone = () => page.setViewportSize({ width: 390, height: 844 });
  const named = (card: Card) => ({ name: '核准卡：' + card.action, exact: true });

  await page.goto('/');
  await readsAndPictures(page, 'approval-cards-home', card => column(page, '要你處理').getByRole('article', named(card)), () => phone(page, '要你處理'));

  await page.goto('/#/staff');
  const staff = page.getByRole('list', { name: '幕僚對話' });
  await readsAndPictures(page, 'approval-cards-staff', card => staff.getByRole('article', named(card)), asPhone, { kind: 'staff', agent: agent.name });

  await page.goto('/#/agent-dm/' + agent.id);
  await readsAndPictures(page, 'approval-cards-agent', card => page.getByRole('region', named(card)), asPhone, { kind: 'agent', agent: agent.name });
});

// What the label over the words to type says about their end.
const ends = [
  { end: 'a line break at the end may send or run them', picture: 'line-break', typed: 'echo 假資料\n', length: 9,
    label: '要打的字（共 9 字，結尾有換行，可能會直接送出或執行）：' },
  { end: 'a hidden end is not taken for a missing one', picture: 'hidden-end', typed: fixture.typed + '[已遮蔽]', length: 120,
    label: '要打的字（共 120 字，有 1 處沒有顯示）：' },
];
for (const { end, picture: name, typed, length, label } of ends) {
  test('the label over the words to type: ' + end, async ({ browser }) => {
    const page = await signIn(browser, 'alice');
    const agent = await waitingCards(page, [{ ...typing, typed, length }]);
    const named = { name: '核准卡：' + typing.action, exact: true };
    const saysLabel = async (place: Locator, width: string) => {
      await reads(place.locator('.detail-label'), label);
      await reads(place.locator('.detail.typed .plain-words'), typed);
      await fitsWindow(place);
      await scrolledPicture(page, `approval-cards-${width}`, [
        place.locator('.detail-label'), place.locator('.detail.typed'), place.getByRole('button', { name: /^核准/ }),
      ]);
    };

    await page.goto('/');
    const home = column(page, '要你處理').getByRole('article', named);
    await saysLabel(home, `home-${name}-wide`);
    await phone(page, '要你處理');
    await saysLabel(home, `home-${name}-narrow`);

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/#/agent-dm/' + agent.id);
    const chat = page.getByRole('region', named);
    await saysLabel(chat, `agent-${name}-wide`);
    await page.setViewportSize({ width: 390, height: 844 });
    await saysLabel(chat, `agent-${name}-narrow`);
  });
}
