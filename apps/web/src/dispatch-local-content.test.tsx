// A dispatch card that holds results from the asker's local files: the label, who it may go to, and the question before it
// goes back to someone else. FAKE data from mock-dispatch.ts; the same in a browser: e2e/dispatch-local-content.spec.ts.
import { renderToStaticMarkup } from 'react-dom/server';
import { assert, beforeEach, expect, test, vi } from 'vitest';

import { sharesLocalContent } from './dispatch-api.ts';
import type { DispatchApi, DispatchCommand } from './dispatch-api.ts';
import { DispatchCard } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';
import { openPage } from './test-page.ts';

// React looks for a page when it loads, so the tests with a page load it after openPage.
beforeEach(() => { vi.resetModules(); });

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

test("a card with local content may go to the asker's own Agent, not to another person or their Agent", async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '含本機內容的報價比較');
  expect(render(api, card)).toContain('含你的本機內容 2 項');
  expect(sharesLocalContent(card, me.id, { kind: 'user', id: 'usr_demo_other' }, api)).toBe(true);
  // Someone else's Agent is someone else too.
  expect(sharesLocalContent(card, me.id, { kind: 'agent', id: 'agt_demo_dispatch' }, api)).toBe(true);
  expect(sharesLocalContent(card, me.id, { kind: 'agent', id: 'agt_demo_own' }, api)).toBe(false);
  expect(sharesLocalContent(card, me.id, { kind: 'user', id: me.id }, api)).toBe(false);
  // When the page cannot tell whose an Agent is, it is not the asker's.
  expect(sharesLocalContent(card, me.id, { kind: 'agent', id: 'agt_demo_own' }, {})).toBe(true);
  // The own Agent is on offer for this card.
  expect((await api.candidates(card.id)).map(choice => choice.name)).toEqual(['小陳', '我的整理助理']);
});

test('a card without the field, or without local content, shows no label and goes to anyone', async () => {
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

const onlyOwn = '這張卡含你的本機內容，只能派給你自己的 Agent。';

/** The card on a page that runs. `answer`: what the server says to a command; the commands sent are kept in `sent`. */
async function open(card: Awaited<ReturnType<typeof find>>, api: DispatchApi, answer: DispatchApi['act']) {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { DispatchCard: Card } = await import('./dispatch-card.tsx');
  const sent: DispatchCommand[] = [];
  const act: DispatchApi['act'] = (current, command) => { sent.push(command); return answer(current, command); };
  const onReload = vi.fn(() => Promise.resolve());
  const onChanged = vi.fn();
  const root = createRoot(page.root);
  /** Shows the card as it is now, as when the page reads it again. */
  const show = (current: typeof card) => {
    root.render(<Card card={current} me={me.id} now={Date.now()} api={{ ...api, act }} name={party => api.partyName?.(party) ?? '成員'}
      onChanged={onChanged} onReload={onReload} />);
  };
  show(card);
  return { page, sent, show, onReload, onChanged, close: () => { root.unmount(); } };
}

test('redispatching to another person says that only my own Agents may have it, and sends nothing', async () => {
  const api = createMockDispatch(me);
  const card = await api.act(await find(api, '含本機內容的報價比較'), { type: 'reclaim' });
  const { page, sent, close } = await open(card, api, current => Promise.resolve(current));
  try {
    await vi.waitFor(() => { page.press('改派'); });
    await vi.waitFor(() => { page.choose('usr_demo_other'); });
    await vi.waitFor(() => { expect(page.shown()).toContain(onlyOwn); });
    page.submit('改派');
    expect(sent).toEqual([]);
    // My own Agent: the sentence goes and the card is sent.
    page.choose('agt_demo_own');
    await vi.waitFor(() => { expect(page.shown()).not.toContain(onlyOwn); });
    page.submit('改派');
    await vi.waitFor(() => { expect(sent).toEqual([{ type: 'redispatch', to: { kind: 'agent', id: 'agt_demo_own' } }]); });
  } finally {
    close();
  }
});

test('taking a card back asks before local content goes to someone else', async () => {
  const api = createMockDispatch(me);
  const card = { ...await find(api, '含本機內容的報價比較'), dispatcher: { kind: 'user' as const, id: 'usr_demo_other' } };
  const { page, sent, close } = await open(card, api, current => Promise.resolve(current));
  try {
    await vi.waitFor(() => { page.press('收回並改派'); });
    await vi.waitFor(() => { expect(page.shown()).toContain('確認收回'); });
    page.submit('收回並改派');
    await vi.waitFor(() => {
      expect(page.shown()).toContain('這張卡含你的本機內容 2 項。收回後會交回給小陳，小陳看得到這些內容；之後這張卡只能派給你自己的 Agent。');
    });
    expect(sent).toEqual([]);
    page.submit('收回並改派');
    await vi.waitFor(() => { expect(sent).toEqual([{ type: 'reclaim' }]); });
  } finally {
    close();
  }
});

test('taking a card back asks for a card that a shared Agent dispatched, in the preview too', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '比對舊版合約的條文');
  expect(card.dispatcher).toEqual({ kind: 'agent', id: 'agt_demo_dispatch' });
  const { page, sent, close } = await open(card, api, (current, command) => api.act(current, command));
  try {
    await vi.waitFor(() => { page.press('收回並改派'); });
    await vi.waitFor(() => { expect(page.shown()).toContain('確認收回'); });
    page.submit('收回並改派');
    await vi.waitFor(() => {
      expect(page.shown()).toContain('這張卡含你的本機內容 3 項。收回後會交回給交付助理（專案主管），交付助理（專案主管）看得到這些內容；之後這張卡只能派給你自己的 Agent。');
    });
    expect(sent).toEqual([]);
    page.submit('收回並改派');
    await vi.waitFor(() => { expect(sent).toEqual([{ type: 'reclaim' }]); });
    await vi.waitFor(async () => { expect((await find(api, '比對舊版合約的條文')).status).toBe('returned'); });
  } finally {
    close();
  }
});

test('the question about local content does not stay for another form when the card can no longer be taken back', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '比對舊版合約的條文');
  const { page, sent, show, close } = await open(card, api, current => Promise.resolve(current));
  try {
    await vi.waitFor(() => { page.press('收回並改派'); });
    await vi.waitFor(() => { expect(page.shown()).toContain('確認收回'); });
    page.submit('收回並改派');
    await vi.waitFor(() => { expect(page.shown()).toContain('仍要收回'); });
    // The executor hands the work in meanwhile: it can be cancelled, not taken back.
    show({ ...card, status: 'submitted', reclaimable: false, version: card.version + 1 });
    await vi.waitFor(() => { page.press('取消這一項'); });
    await vi.waitFor(() => { expect(page.shown()).toContain('確認取消這一項'); });
    expect(page.shown()).not.toContain('仍要收回');
    expect(page.shown()).not.toContain('交出本機內容');
    expect(sent).toEqual([]);
  } finally {
    close();
  }
});

test('the preview refuses to redispatch local content to someone else, with the 422 of the server', async () => {
  const api = createMockDispatch(me);
  const card = await api.act(await find(api, '含本機內容的報價比較'), { type: 'reclaim' });
  await expect(api.act(card, { type: 'redispatch', to: { kind: 'user', id: 'usr_demo_other' } }))
    .rejects.toMatchObject({ status: 422, code: 'CARD_WORDS_LIMITED' });
  expect((await api.act(card, { type: 'redispatch', to: { kind: 'agent', id: 'agt_demo_own' } })).status).toBe('pending');
});
