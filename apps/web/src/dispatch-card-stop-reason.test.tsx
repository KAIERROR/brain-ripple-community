import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { dispatchStopNotes } from '@brain-ripple/contracts/dispatch';
import type { DispatchCardDetail } from '@brain-ripple/contracts/dispatch';

import { DispatchCard } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };

async function find(api: ReturnType<typeof createMockDispatch>, title: string) {
  const card = (await api.list()).find(row => row.title === title);
  assert.isDefined(card);
  return card;
}

/** The card as `reader` sees it; every party but the reader is called 小林. */
function render(card: DispatchCardDetail, reader = me.id) {
  return renderToStaticMarkup(<DispatchCard card={card} me={reader} now={Date.now()} api={createMockDispatch(me)}
    name={() => '小林'} onChanged={vi.fn()} onReload={vi.fn()} />);
}

test('a card ended by 「停止」 says who pressed it, not that someone cancelled the card', async () => {
  const api = createMockDispatch(me);
  const title = '示範：確認前已被停止';
  await expect(api.act(await find(api, title), { type: 'confirm' })).rejects.toMatchObject({ status: 409 });
  const card = await find(api, title);
  expect(card).toMatchObject({ status: 'stopped' });
  expect(card.events.at(-1)).toMatchObject({ type: 'stopped', actor: { kind: 'user', id: me.id }, note: dispatchStopNotes.waiting });
  const html = render(card);
  expect(html).toContain('你按了「停止」。原因：停止 Agent 時，這張卡還沒開工，已一起停止。');
  expect(html).not.toContain('取消了這一項');
  // Someone else reads who it was.
  const other = render(card, 'usr_demo_other');
  expect(other).toContain('小林按了「停止」。');
  expect(other).not.toContain('取消了這一項');
});

test('a card that stopped with the work above it does not say that its asker cancelled it', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '確認待派出的工作');
  // The server writes this event as the asker, whoever stopped the work above.
  const html = render({ ...card, status: 'stopped', events: [...card.events, { id: 'dce_demo_upstream', type: 'stopped',
    actor: { kind: 'user', id: me.id }, return_code: null, note: dispatchStopNotes.upstream, occurred_at: card.updated_at }] });
  expect(html).toContain('上層工作已取消或停止，這項工作也停了。原因：派出這張卡的工作已停止。');
  expect(html).not.toContain('取消了這一項');
});
