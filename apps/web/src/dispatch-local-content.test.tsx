// A dispatch card that holds results from the asker's local files: the label, and who it may go to without a question.
// FAKE data from mock-dispatch.ts; the clicks themselves are in e2e/dispatch-local-content.spec.ts.
import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { sharesLocalContent } from './dispatch-api.ts';
import { DispatchCard } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };

async function find(api: ReturnType<typeof createMockDispatch>, title: string) {
  const card = (await api.list()).find(row => row.title === title);
  assert.isDefined(card);
  return card;
}

function render(api: ReturnType<typeof createMockDispatch>, card: Awaited<ReturnType<typeof find>>) {
  return renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api}
    name={party => api.partyName?.(party) ?? '成員'} onChanged={vi.fn()} onReload={vi.fn()} />);
}

test("a card with local content asks before it goes to another person, not before the asker's own Agent", async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '含本機內容的報價比較');
  expect(render(api, card)).toContain('含你的本機內容 2 項');
  expect(sharesLocalContent(card, me.id, { kind: 'user', id: 'usr_demo_other' }, api)).toBe(true);
  // Someone else's Agent is someone else too.
  expect(sharesLocalContent(card, me.id, { kind: 'agent', id: 'agt_demo_dispatch' }, api)).toBe(true);
  expect(sharesLocalContent(card, me.id, { kind: 'agent', id: 'agt_demo_own' }, api)).toBe(false);
  expect(sharesLocalContent(card, me.id, { kind: 'user', id: me.id }, api)).toBe(false);
  // When the page cannot tell whose an Agent is, it asks.
  expect(sharesLocalContent(card, me.id, { kind: 'agent', id: 'agt_demo_own' }, {})).toBe(true);
  // The own Agent is on offer for this card.
  expect((await api.candidates(card.id)).map(choice => choice.name)).toEqual(['小陳', '我的整理助理']);
});

test('a card without the field, or without local content, shows no label and goes on without the question', async () => {
  const api = createMockDispatch(me);
  const plain = await find(api, '小林讀不到的報價整理');
  expect(plain).not.toHaveProperty('has_local_content');
  // The label, not the words: the title of the second card has them too.
  expect(render(api, plain)).not.toContain('含你的本機內容');
  expect(sharesLocalContent(plain, me.id, { kind: 'user', id: 'usr_demo_other' }, api)).toBe(false);
  const card = await find(api, '含本機內容的報價比較');
  const none = { ...card, has_local_content: false, local_content_count: 0 };
  expect(render(api, none)).not.toContain('含你的本機內容');
  expect(sharesLocalContent(none, me.id, { kind: 'user', id: 'usr_demo_other' }, api)).toBe(false);
});
