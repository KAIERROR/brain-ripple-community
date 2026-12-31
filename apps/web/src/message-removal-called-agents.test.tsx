import { beforeEach, expect, test, vi } from 'vitest';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { Member, Message } from '@brain-ripple/contracts/chat';

import type { CalledAgentsState } from './called-agents.tsx';
import { createMockAgents } from './mock-agents.ts';
import { createMockChat } from './mock-chat.ts';
import { openPage } from './test-page.ts';
import type { ChatState } from './use-chat.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const me: Member = { id: 'usr_me', name: '我', image: null };
const written: Message = {
  id: 'msg_1', channel_id: 'chn_1', topic: '一般', body: '請幫忙整理', author_id: me.id, mentions: [], created_at: '2026-12-01T01:00:00.000Z',
  edited_at: null, kind: 'user', via_agent_id: null, deleted_at: null, deleted_by: null, files: [], refs: [],
};
// The four of the preview's five that have not ended; the list of tasks has only those.
const rows = /寫作助理執行中停止研究助理等額度停止一位你看不到的 Agent排隊停止一位你看不到的 Agent等你核准停止/;

/** The channel with these messages, after `called` started the work of five Agents. */
async function openChannel(called: Message, items: Message[]) {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { flushSync } = await import('react-dom');
  const { Conversation } = await import('./conversation.tsx');
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  vi.spyOn(api, 'messages').mockResolvedValue({ items, has_more: false });
  const chat: ChatState = {
    me: me.id, members: [me], memberMap: new Map([[me.id, me]]), channels: [channel], dms: [], listed: true,
    unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined,
    refresh: vi.fn(), markRead: vi.fn(() => Promise.resolve()), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const mock = createMockAgents(me);
  mock.called(called);
  const agents: CalledAgentsState = {
    api: mock, remember: vi.fn(), report: vi.fn(),
    agentMap: new Map((await mock.agents()).map(agent => [agent.id, agent])),
    tasks: new Map((await mock.tasks()).map(task => [task.id, task])),
  };
  const root = createRoot(page.root);
  const onTopic = vi.fn();
  /** Draws the channel; again after a change of a task, which makes another map of the tasks. */
  const draw = () => {
    // Archived, so that there is no message box, which needs a real browser.
    flushSync(() => {
      root.render(<Conversation api={api} chat={chat} kind="channel" id={channel.id} title={channel.name} onTopic={onTopic}
        agents={{ ...agents, tasks: new Map(agents.tasks) }} closed="這個頻道已封存。" />);
    });
  };
  draw();
  return { page, root, draw };
}

test("a channel has the rows under one's own message, and none under what an Agent wrote", async () => {
  const byAgent: Message = { ...written, id: 'msg_2', body: '整理好了', kind: 'agent_message' };
  const own = await openChannel(written, [written, byAgent]);
  try {
    await vi.waitFor(() => { expect(own.page.root.textContent).toContain('整理好了'); });
    expect(own.page.root.textContent).toMatch(new RegExp('請幫忙整理\\s*' + rows.source));
  } finally {
    own.root.unmount();
  }
  const other = await openChannel(byAgent, [written, byAgent]);
  try {
    await vi.waitFor(() => { expect(other.page.root.textContent).toContain('整理好了'); });
    expect(other.page.root.textContent).not.toContain('執行中');
  } finally {
    other.root.unmount();
  }
});

test('a removed message keeps the rows of its work, without the words it had', async () => {
  const { page, root } = await openChannel(written, [{ ...written, body: '', deleted_at: '2026-12-01T01:05:00.000Z', deleted_by: 'admin' }]);
  try {
    await vi.waitFor(() => { expect(page.root.textContent).toContain(messageRemovedLabel); });
    expect(page.root.textContent).toMatch(rows);
    expect(page.shown()).not.toContain(written.body);
  } finally {
    root.unmount();
  }
});

test('a change of the work of a removed message brings back none of its words and leaves the reader where they are', async () => {
  const { page, root, draw } = await openChannel(written, [{ ...written, body: '', deleted_at: '2026-12-01T01:05:00.000Z', deleted_by: 'admin' }]);
  try {
    await vi.waitFor(() => { expect(page.root.textContent).toContain(messageRemovedLabel); });
    let content = 1000;
    const list = page.layOut('訊息', () => content, 400);
    draw();
    content = 1600; // the window became narrower
    list.scrollTop = 550;
    draw();
    expect(list.scrollTop).toBe(550);
    expect(page.root.textContent).toContain(messageRemovedLabel);
    expect(page.root.textContent).toMatch(rows);
    expect(page.shown()).not.toContain(written.body);
  } finally {
    root.unmount();
  }
});
