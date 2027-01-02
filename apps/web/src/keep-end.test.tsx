// Where a reader is in a channel while the work of its Agents changes. The page has no layout (test-page.ts), so each
// test says how high the list is. FAKE data only.
import { beforeEach, expect, test, vi } from 'vitest';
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
// On the screen only when the message has the rows of its work.
const rowWord = '執行中';

/**
 * The channel with one message, drawn on a wide window: the list shows 400 of its 1000, 200 more with the rows. On a
 * narrow one the words take more lines, 600 more, which the browser does by itself: React draws nothing for it.
 */
async function openChannel() {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { flushSync } = await import('react-dom');
  const { Conversation } = await import('./conversation.tsx');
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  vi.spyOn(api, 'messages').mockResolvedValue({ items: [written], has_more: false });
  const chat: ChatState = {
    me: me.id, members: [me], memberMap: new Map([[me.id, me]]), channels: [channel], dms: [], listed: true,
    unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined,
    refresh: vi.fn(), markRead: vi.fn(() => Promise.resolve()), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const mock = createMockAgents(me);
  mock.called(written);
  const work = await mock.tasks();
  const agents = { api: mock, remember: vi.fn(), report: vi.fn(), agentMap: new Map((await mock.agents()).map(agent => [agent.id, agent])) };
  const onTopic = vi.fn();
  const root = createRoot(page.root);
  /** Draws the channel with these tasks, as each change of a task does: the map of tasks is another one every time. */
  const draw = (tasks: CalledAgentsState['tasks']) => {
    // Archived, so that there is no message box, which needs a real browser.
    flushSync(() => {
      root.render(<Conversation api={api} chat={chat} kind="channel" id={channel.id} title={channel.name} onTopic={onTopic}
        agents={{ ...agents, tasks }} closed="這個頻道已封存。" />);
    });
  };
  const withRows = () => { draw(new Map(work.map(task => [task.id, task]))); };
  const withoutRows = () => { draw(new Map()); };

  withoutRows();
  await vi.waitFor(() => { expect(page.root.textContent).toContain(written.body); });
  let narrow = false;
  const list = page.layOut('訊息', ({ textContent }) => 1000 + (textContent.includes(rowWord) ? 200 : 0) + (narrow ? 600 : 0), 400);
  withoutRows();
  return { page, list, withRows, withoutRows, narrowWindow: () => { narrow = true; }, close: () => { root.unmount(); } };
}

test('after the window became narrower, a change of the work leaves someone reading further up where they are', async () => {
  const { list, withoutRows, narrowWindow, close } = await openChannel();
  try {
    narrowWindow();
    list.scrollTop = 550; // 650 above the end now; it was 50 above it on the wide window
    withoutRows();
    expect(list.scrollTop).toBe(550);
  } finally {
    close();
  }
});

test('someone at the end sees the rows that come under the newest message, also after the window became narrower', async () => {
  const { page, list, withRows, narrowWindow, close } = await openChannel();
  try {
    narrowWindow();
    list.scrollTop = 1200;
    withRows();
    expect(page.root.textContent).toContain(rowWord);
    expect(list.scrollTop).toBe(1400);
  } finally {
    close();
  }
});

test('someone reading further up stays there when rows come', async () => {
  const { page, list, withRows, close } = await openChannel();
  try {
    list.scrollTop = 100;
    withRows();
    expect(page.root.textContent).toContain(rowWord);
    expect(list.scrollTop).toBe(100);
  } finally {
    close();
  }
});

test('a change of the work that adds no line moves nobody, also not someone a few lines above the end', async () => {
  const { list, withoutRows, close } = await openChannel();
  try {
    list.scrollTop = 550;
    withoutRows();
    expect(list.scrollTop).toBe(550);
  } finally {
    close();
  }
});
