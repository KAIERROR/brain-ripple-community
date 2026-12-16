import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { expect, test, vi } from 'vitest';

import type { ChatApi } from './chat-api.ts';
import { createMockAgentConversations } from './mock-agent-conversations.ts';
import { createMockS5a } from './mock-s5a.ts';
import { homeSeeds } from './mock-workspace.ts';

const agent = { id: 'agt_s5a_research', name: '新助理', kind: 'personal' };

function preview() {
  const dm = createMockS5a({ id: 'usr_alice', name: 'Alice' }, { stepMs: 0 });
  const store = createMockAgentConversations(() => Promise.resolve([agent]), dm);
  const events: ServerEvent[] = [];
  const chat = { connect: () => () => undefined } as unknown as ChatApi;
  store.live(chat).connect({ onEvent: event => { events.push(event); }, onStatus: () => undefined,
    onResync: () => undefined, onUnauthorized: () => undefined });
  const shown = () => events.flatMap(event => event.type === 'agent_conversation.changed'
    ? [[event.conversation.last_message?.preview, event.conversation.unread]] : []);
  return { dm, store, shown, entry: async () => (await store.api.list())[0] };
}

test('預覽版清單：送出後是自己的話、沒有數字；Agent 回了才換、才亮 1；打開就讀過', async () => {
  const { dm, store, shown, entry } = preview();
  expect(await entry()).toMatchObject({ last_message: null, unread: 0 });
  await dm.send(agent.id, { body: '整理這三件事' });
  await vi.waitFor(() => { expect(shown().at(-1)?.[1]).toBe(1); });
  expect(shown()[0]).toEqual(['整理這三件事', 0]);
  expect(shown().some(([text]) => text === '已收到一項 Agent 私訊工作。')).toBe(false);
  expect(await entry()).toMatchObject({ last_message: { role: 'staff' }, unread: 1 });
  expect(await store.api.read(agent.id, (await entry())?.last_message?.id ?? '')).toMatchObject({ unread: 0 });
});

test('預覽版清單：首頁一開始就有的假工作不換掉清單的範例', async () => {
  const { dm, shown, entry } = preview();
  await dm.send(agent.id, { body: homeSeeds[2] ?? '' });
  await new Promise(resolve => { setTimeout(resolve, 50); });
  expect(shown()).toEqual([]);
  expect(await entry()).toMatchObject({ last_message: null, unread: 0 });
});
