import { beforeEach, expect, test, vi } from 'vitest';
import type { Member, Message } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import type { MessageRemovalApi } from './message-removal.tsx';
import { createMockChat } from './mock-chat.ts';
import { openPage } from './test-page.ts';
import type { ChatState } from './use-chat.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const me: Member = { id: 'usr_me', name: '我', image: null };
const bob: Member = { id: 'usr_bob', name: 'Bob', image: null };
const remove = `以${defaultTierLabels.core}身分移除`;

test("the removal form names the Agent for an Agent's message and the person for a person's", async () => {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { Conversation } = await import('./conversation.tsx');
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  // Both messages carry Bob as their author: he wrote the first, and his Agent wrote the second.
  const written: Message = {
    id: 'msg_1', channel_id: channel.id, topic: '一般', body: '早安', author_id: bob.id, mentions: [], created_at: '2026-12-01T01:00:00.000Z',
    edited_at: null, kind: 'user', via_agent_id: null, deleted_at: null, deleted_by: null, files: [], refs: [],
  };
  const byAgent: Message = {
    ...written, id: 'msg_2', body: '整理好了', created_at: '2026-12-01T01:01:00.000Z', kind: 'agent_message',
    agent_id: 'agt_1', agent_owner_id: bob.id, agent_name: '小研', agent_kind: 'personal', depth: 1,
  };
  vi.spyOn(api, 'messages').mockResolvedValue({ items: [written, byAgent], has_more: false });
  const chat: ChatState = {
    me: me.id, members: [me, bob], memberMap: new Map([[me.id, me], [bob.id, bob]]), channels: [channel], dms: [], listed: true,
    unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined,
    refresh: vi.fn(), markRead: vi.fn(() => Promise.resolve()), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const removal: MessageRemovalApi = { pending: () => Promise.resolve([]), request: vi.fn(), decide: vi.fn() };
  const root = createRoot(page.root);
  try {
    // An archived channel: its messages can be removed, and it has no message box, which needs a real browser.
    root.render(<Conversation api={api} chat={chat} kind="channel" id={channel.id} title={channel.name} onTopic={vi.fn()}
      removal={removal} closed="這個頻道已封存。" />);
    for (const [author, other] of [['小研', 'Bob'], ['Bob', '小研']] as const) {
      await vi.waitFor(() => { page.press(`更多：${author} 的訊息`); });
      await vi.waitFor(() => { page.press(remove); });
      await vi.waitFor(() => { expect(page.root.textContent).toContain(`移除 ${author} 的這則訊息？`); });
      expect(page.root.textContent).not.toContain(`移除 ${other} 的這則訊息？`);
    }
  } finally {
    root.unmount();
  }
});
