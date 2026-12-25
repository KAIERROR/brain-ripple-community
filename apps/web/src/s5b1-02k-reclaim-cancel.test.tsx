import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { ApiFailure } from './api.ts';
import { maxCancelReason } from './dispatch-api.ts';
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

test('收回並改派 shows only to the asker of a card the server marked reclaimable, and the 改派 that follows skips 小林', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '小林讀不到的報價整理');
  expect(dispatchActions(card, me.id)).toMatchObject({ reclaim: true, redispatch: false, return: false });
  const html = render(api, card);
  expect(html).toContain('小林現在的權限看不到這項工作');
  expect(html).toContain('>收回並改派</button>');

  const back = await api.act(card, { type: 'reclaim' });
  expect(back).toMatchObject({ status: 'returned', reclaimable: false, assignee: card.assignee });
  expect(back.events.at(-1)).toMatchObject({ type: 'returned', return_code: 'no_access', actor: { kind: 'user', id: me.id } });
  // The asker also dispatched it, so 改派 comes next; the server's reclaimable is false once it is back.
  expect(dispatchActions(back, me.id)).toMatchObject({ reclaim: false, redispatch: true });
  const after = render(api, back);
  expect(after).toContain('你收回了這項工作。');
  expect(after).not.toContain('>收回並改派</button>');
  const offered = await api.candidates(back.id);
  expect(offered.map(choice => choice.name)).toEqual(['小陳']);
  const [chen] = offered;
  assert.isDefined(chen);
  const next = await api.act(back, { type: 'redispatch', to: chen.party });
  expect(next).toMatchObject({ status: 'pending', assignee: chen.party });
});

test('收回 while a transfer waits withdraws the request; with an Agent dispatcher the Agent redispatches', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '轉交中也讀不到的合約摘要');
  expect(dispatchActions(card, me.id)).toMatchObject({ reclaim: true, decide: true });
  const back = await api.act(card, { type: 'reclaim' });
  expect(back).toMatchObject({ status: 'returned', pending_transfer: null });
  expect(back.events.map(event => event.type)).toEqual(['transfer_withdrawn', 'returned']);
  expect(dispatchActions(back, me.id).redispatch).toBe(false);
  expect(render(api, back)).toContain('已退回給交付助理（專案主管），由它改派。');
});

test('nobody but the asker gets 收回, and the preview refuses it like the server does', async () => {
  const api = createMockDispatch(me);
  // Still readable: no button, and 409 NOT_ALLOWED_NOW if sent anyway.
  const readable = await find(api, '確認待派出的工作');
  expect(dispatchActions(readable, me.id).reclaim).toBe(false);
  // The asker's own ongoing card that the assignee can still read: only the server's flag decides.
  const ours = await find(api, '小林讀不到的報價整理');
  expect(dispatchActions({ ...ours, reclaimable: false }, me.id).reclaim).toBe(false);
  expect(render(api, { ...ours, reclaimable: false })).not.toContain('>收回並改派</button>');  const pending = await find(api, '核准變更接手人');
  await expect(api.act(pending, { type: 'reclaim' })).rejects.toMatchObject({ status: 409, code: 'NOT_ALLOWED_NOW' });
  // The executor and a bystander are not the asker: 403, even on a card marked reclaimable.
  const executing = await find(api, '核對交付清單');
  expect(dispatchActions({ ...executing, reclaimable: true }, me.id).reclaim).toBe(false);
  await expect(api.act(executing, { type: 'reclaim' })).rejects.toMatchObject({ status: 403 });
  const bystander = await find(api, '同事之間的派工');
  expect(dispatchActions({ ...bystander, reclaimable: true }, me.id).reclaim).toBe(false);
  // Ended cards never show it.
  const done = await find(api, '檢查試用成果');
  expect(dispatchActions({ ...done, origin_user_id: me.id, reclaimable: true }, me.id).reclaim).toBe(false);
});

test('取消這一項: the asker or the person who dispatched, on any card not ended; never the executor', async () => {
  const api = createMockDispatch(me);
  const cards = await api.list();
  const cancel = (title: string) => {
    const card = cards.find(row => row.title === title);
    assert.isDefined(card);
    return dispatchActions(card, me.id).cancel;
  };
  // Asker with an Agent dispatcher, at 待確認, 轉交待同意, 待驗收.
  expect(cancel('確認待派出的工作')).toBe(true);
  expect(cancel('核准變更接手人')).toBe(true);
  expect(cancel('交付助理還在驗收的問卷')).toBe(true);
  expect(cancel('小林退回的資料核對')).toBe(true);
  expect(cancel('核對交付清單')).toBe(false);
  expect(cancel('自己交給自己的筆記')).toBe(false);
  expect(cancel('自己提問也自己接手的工作')).toBe(false);
  expect(cancel('同事之間的派工')).toBe(false);
  expect(cancel('撤回已取消的工作')).toBe(false);
  const executing = cards.find(row => row.title === '核對交付清單');
  assert.isDefined(executing);
  await expect(api.act(executing, { type: 'cancel', reason: '不用做了' })).rejects.toMatchObject({ status: 403 });
});

test('取消這一項 needs a reason of at most 500 characters; the stopped card says who cancelled it and why', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '核准變更接手人');
  expect(render(api, card)).toContain('>取消這一項</button>');
  await expect(api.act(card, { type: 'cancel', reason: '  ' })).rejects.toThrow();
  await expect(api.act(card, { type: 'cancel', reason: '字'.repeat(maxCancelReason + 1) })).rejects.toThrow();
  const stopped = await api.act(card, { type: 'cancel', reason: '客戶取消了這次改版。' });
  expect(stopped).toMatchObject({ status: 'stopped', pending_transfer: null });
  expect(stopInfo(stopped)).toMatchObject({ reason: '客戶取消了這次改版。', by: { kind: 'user', id: me.id } });
  const html = render(api, stopped, vi.fn());
  expect(html).toContain('你取消了這一項。');
  expect(html).toContain('原因：客戶取消了這次改版。');
  expect(html).not.toContain('上層工作已取消或停止');
  expect(html).not.toContain('>取消這一項</button>');
  // Ended: the server answers 409, and so does the preview.
  await expect(api.act(stopped, { type: 'cancel', reason: '再取消一次' })).rejects.toBeInstanceOf(ApiFailure);
});
