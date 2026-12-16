import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { DispatchCard, dispatchActions, returnedBy } from './dispatch-card.tsx';
import { maxDispatchFiles } from './dispatch-api.ts';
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

test('B4: the person who dispatched redispatches a returned card; it starts over at 待回應 and is not a transfer', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '小林退回的資料核對');
  expect(card.status).toBe('returned');
  expect(dispatchActions(card, me.id, api.outcome?.(card.id))).toMatchObject({ redispatch: true, return: false });
  const html = render(api, card);
  expect(html).toContain('小林退回了這項工作');
  expect(html).toContain('退回原因：這週都在客戶現場');
  expect(html).toContain('>改派</button>');
  const target = (await api.candidates(card.id)).find(choice => choice.name === '小陳');
  assert.isDefined(target);
  const next = await api.act(card, { type: 'redispatch', to: target.party });
  expect(next).toMatchObject({ status: 'pending', assignee: target.party, transfer_count: card.transfer_count });
  expect(next.handlers).toContainEqual(target.party);
  expect(next.events.at(-1)?.type).toBe('redispatched');
  // The 改派 button goes away with the new executor.
  expect(dispatchActions(next, me.id, api.outcome?.(next.id)).redispatch).toBe(false);
});

test('B4: nobody who returned the card is offered or accepted as the next executor', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '小林退回的資料核對');
  const [returner] = returnedBy(card);
  assert.isDefined(returner);
  expect(returner.id).toBe('usr_demo_peer');
  // Even if a candidate list still carried 小林, the server answers RETURNED_BY_TARGET.
  await expect(api.act(card, { type: 'redispatch', to: returner })).rejects.toMatchObject({ code: 'RETURNED_BY_TARGET' });
  expect((await api.candidates(card.id)).some(choice => choice.party.id === returner.id)).toBe(false);
});

test('B4: an Agent dispatcher that did not ask keeps the decision; the returner sees who redispatches', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '複核舊版資料');
  expect(card.dispatcher.kind).toBe('agent');
  expect(dispatchActions(card, me.id, api.outcome?.(card.id)).redispatch).toBe(false);
  const html = render(api, card);
  expect(html).toContain('由它改派');
  expect(html).not.toContain('>改派</button>');
  const target = (await api.candidates(card.id)).at(0);
  assert.isDefined(target);
  await expect(api.act(card, { type: 'redispatch', to: target.party })).rejects.toMatchObject({ status: 403 });
});

test('B4: a person who dispatched redispatches without being asked; others never can', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '小林退回的資料核對');
  const mine = { ...card, dispatcher: { kind: 'user' as const, id: me.id } };
  expect(dispatchActions(mine, me.id).redispatch).toBe(true);
  expect(dispatchActions(mine, 'usr_demo_other').redispatch).toBe(false);
  expect(dispatchActions({ ...mine, status: 'pending' }, me.id).redispatch).toBe(false);
});

test('B4: with an Agent dispatcher the original asker gets no 改派, like the server (FORBIDDEN)', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '小林退回的資料核對');
  const byAgent = { ...card, dispatcher: { kind: 'agent' as const, id: 'agt_demo_dispatch' } };
  expect(byAgent.origin_user_id).toBe(me.id);
  expect(dispatchActions(byAgent, me.id).redispatch).toBe(false);
  expect(render(api, byAgent)).not.toContain('>改派</button>');
});

test('B9: files go with the delivery and show under 查看成果; more than the limit is refused', async () => {
  const api = createMockDispatch(me);
  expect(api.canAttach).toBe(true);
  const doing = await find(api, '核對交付清單');
  const tooMany = Array.from({ length: maxDispatchFiles + 1 }, (_, index) => `檔案${String(index)}.pdf`);
  await expect(api.act(doing, { type: 'submit', summary: '清單已核對。', files: tooMany })).rejects.toMatchObject({ status: 400 });
  const sent = await api.act(doing, { type: 'submit', summary: '清單已核對。', files: ['交付清單.xlsx', '截圖.png'] });
  expect(sent.status).toBe('submitted');
  expect(api.outcome?.(sent.id)?.files).toEqual(['交付清單.xlsx', '截圖.png']);
  expect(render(api, sent)).toContain('附檔：交付清單.xlsx、截圖.png');
  // No files: no 附檔 line.
  const plain = await api.act(await find(api, '整理已過期限的訪談'), { type: 'submit', summary: '整理好了。' });
  expect(render(api, plain)).not.toContain('附檔：');
});
