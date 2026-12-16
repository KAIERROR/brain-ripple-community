import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { DispatchCard, dispatchActions, stopInfo } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };

async function find(api: ReturnType<typeof createMockDispatch>, title: string) {
  const card = (await api.list()).find(row => row.title === title);
  assert.isDefined(card);
  return card;
}

function render(api: ReturnType<typeof createMockDispatch>, card: Awaited<ReturnType<typeof find>>, onDismiss?: () => void) {
  return renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api} onDismiss={onDismiss}
    name={party => api.partyName?.(party) ?? '成員'} onChanged={vi.fn()} onReload={vi.fn()} />);
}

test('B15: a waiting upper task only adds a tag; the card keeps its state and actions', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '上層等核准時的資料整理');
  expect(card.status).toBe('in_progress');
  expect(dispatchActions(card, me.id)).toMatchObject({ submit: true, return: true, transfer: true });
  const html = render(api, card);
  expect(html).toContain('上層工作等核准');
  expect(html).toContain('你這邊照常進行');
  expect(html).toContain('>完成，請驗收</button>');
  // Cards whose upper task does not wait carry no tag.
  expect(render(api, await find(api, '核對交付清單'))).not.toContain('上層工作等核准');
});

test('B15: the tag is never shown for a hidden upper task or a finished card', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '上層等核准時的資料整理');
  expect(render(api, { ...card, parent: { hidden: true } })).not.toContain('上層工作等核准');
  expect(render(api, { ...card, status: 'stopped' })).not.toContain('上層工作等核准');
});

test('B16: a failed action can be sent again and then goes through', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '示範：第一次操作會失敗');
  await expect(api.act(card, { type: 'accept' })).rejects.toMatchObject({ status: 503 });
  const again = await api.act(card, { type: 'accept' });
  expect(again).toMatchObject({ status: 'in_progress', version: card.version + 1 });
});

test('B17: a stopped card says why, that the waiting transfer is void, and offers 知道了 with no other action', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '撤回已取消的工作');
  expect(stopInfo(card)).toEqual({ reason: '小安取消了上層工作「整理使用者訪談」。', voidedTransfer: true, by: null });
  expect(Object.entries(dispatchActions(card, me.id)).filter(([key, on]) => key !== 'capped' && on)).toEqual([]);
  const html = render(api, card, vi.fn());
  expect(html).toContain('這項工作也停了');
  expect(html).toContain('原因：小安取消了上層工作');
  expect(html).toContain('待同意的轉交申請已一併作廢');
  expect(html).toContain('>知道了</button>');
  await expect(api.act(card, { type: 'accept' })).rejects.toMatchObject({ status: 403 });
});

test('B17: a transfer that was already decided is not called void', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '撤回已取消的工作');
  const [asked, stop] = card.events;
  assert.isDefined(asked);
  assert.isDefined(stop);
  const decided = { ...card, events: [asked, { ...asked, id: 'dce_x', type: 'transfer_rejected' as const }, stop] };
  expect(stopInfo(decided).voidedTransfer).toBe(false);
  expect(render(api, decided, vi.fn())).not.toContain('一併作廢');
});

test('首頁確認卡: only the asker sees why it waits and the 確認派工 button', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '確認待派出的工作');
  const html = render(api, card);
  expect(html).toContain('超過了你設的自動派工上限');
  expect(html).toContain('確認後才會派給小林');
  expect(html).toContain('>確認派工</button>');
  const other = render(api, { ...card, origin_user_id: 'usr_demo_other' });
  expect(other).not.toContain('超過了你設的自動派工上限');
  expect(other).not.toContain('>確認派工</button>');
});
