import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { DispatchCard, dispatchActions } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };
const copies = `它開出的工作可能還有副本，需要時請${defaultTierLabels.core}到那件工作分別移除。`;

async function find(api: ReturnType<typeof createMockDispatch>, title: string, status: string) {
  const card = (await api.list()).find(row => row.title === title && row.status === status);
  assert.isDefined(card);
  return card;
}

function render(api: ReturnType<typeof createMockDispatch>, card: Awaited<ReturnType<typeof find>>) {
  return renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api}
    name={party => api.partyName?.(party) ?? '成員'} onChanged={vi.fn()} onReload={vi.fn()} />);
}

test('a card whose words were removed says so, that it is not cancelled and that its work may hold copies; it can still be done', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, taskRemovedLabel, 'in_progress');
  const html = render(api, card);
  expect(html).toContain('這張派工卡的文字已由管理員移除。卡片沒有取消。' + copies);
  expect(dispatchActions(card, me.id)).toMatchObject({ submit: true, return: true });
  expect(html).toContain('>完成，請驗收</button>');
  // A card with its words has no such line.
  expect(render(api, await find(api, '核對交付清單', 'in_progress'))).not.toContain('移除');
});

test('a finished card whose result was removed says so in place of the result', async () => {
  const api = createMockDispatch(me);
  const html = render(api, await find(api, taskRemovedLabel, 'done'));
  expect(html).toContain('成果的文字已由管理員移除。');
  expect(html).not.toContain('查看成果');
  expect(html).toContain(copies);
  expect(html).not.toContain('卡片沒有取消');
  const kept = render(api, await find(api, '檢查試用成果', 'done'));
  expect(kept).toContain('查看成果');
  expect(kept).not.toContain('移除');
});
