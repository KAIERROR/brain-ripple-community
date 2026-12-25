import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { DispatchCard } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };

test('each dispatch card says who can see its title and where the details go, also while it waits for a confirmation', async () => {
  const api = createMockDispatch(me);
  const cards = await api.list();
  const waiting = cards.find(card => card.status === 'needs_confirm');
  const ongoing = cards.find(card => card.status === 'in_progress');
  assert.isDefined(waiting);
  assert.isDefined(ongoing);
  for (const card of [waiting, ongoing]) {
    const html = renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api}
      name={() => '示範用戶'} onChanged={vi.fn()} onReload={vi.fn()} />);
    expect(html.split('標題只有讀得到這個等級的人看得到，細節寫在派工卡。')).toHaveLength(2);
  }
});
