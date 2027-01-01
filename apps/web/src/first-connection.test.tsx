// Where a reader is when the live connection comes at nearly the same time as the first page of a channel. The page has
// no layout (test-page.ts), so the test says how high the list is. FAKE data only.
import { beforeEach, expect, test, vi } from 'vitest';
import type { Member, Message } from '@brain-ripple/contracts/chat';

import { createMockChat } from './mock-chat.ts';
import { openPage } from './test-page.ts';
import type { ChatState } from './use-chat.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const me: Member = { id: 'usr_me', name: '我', image: null };
const written: Message = {
  id: 'msg_1', channel_id: 'chn_1', topic: '一般', body: '第一次讀到的（假資料）', author_id: me.id, mentions: [],
  created_at: '2026-12-01T01:00:00.000Z', edited_at: null, kind: 'user', via_agent_id: null, deleted_at: null, deleted_by: null, files: [], refs: [],
};
const readAgain: Message = { ...written, body: '第二次讀到的（假資料）', edited_at: '2026-12-01T01:01:00.000Z' };

/** Everything that waits for its turn now has had it. */
async function settled() {
  for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => { setImmediate(resolve); });
}

/** A channel whose two reads answer when the test says so: the first page, and the one read when the connection is there. */
async function openChannel() {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { flushSync } = await import('react-dom');
  const { Conversation } = await import('./conversation.tsx');
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  const answers: ((message: Message) => void)[] = [];
  vi.spyOn(api, 'topics').mockResolvedValue([]);
  const reads = vi.spyOn(api, 'messages').mockImplementation(() => new Promise(resolve => {
    answers.push(message => { resolve({ items: [message], has_more: false }); });
  }));
  const chat: ChatState = {
    me: me.id, members: [me], memberMap: new Map([[me.id, me]]), channels: [channel], dms: [], listed: true,
    unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined,
    refresh: vi.fn(), markRead: vi.fn(() => Promise.resolve()), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const onTopic = vi.fn();
  const root = createRoot(page.root);
  /** `drawn` is called while this drawing is put on the page, before anything that waits for its turn. */
  const draw = (resync: number, drawn?: () => void) => {
    // Archived, so that there is no message box, which needs a real browser.
    root.render(
      <>
        <Conversation api={api} chat={{ ...chat, resync }} kind="channel" id={channel.id} title={channel.name} onTopic={onTopic} closed="這個頻道已封存。" />
        {drawn && <i ref={drawn} />}
      </>);
  };
  flushSync(() => { draw(0); });
  await settled();
  expect(reads).toHaveBeenCalledTimes(1);
  // 400 of its 1000 are on the screen once the message is there.
  const list = page.layOut('訊息', ({ textContent }) => textContent.includes('讀到的') ? 1000 : 400, 400);
  const answer = (read: number, message: Message) => {
    const give = answers[read];
    if (!give) throw new Error('not read yet');
    give(message);
  };
  return { page, list, reads, draw, answer, close: () => { root.unmount(); } };
}

test('a first page that comes right after the connection was drawn is not shown, only the one read then: the list is put at its end once', async () => {
  const { page, list, reads, draw, answer, close } = await openChannel();
  try {
    draw(1, () => { answer(0, written); });
    await settled();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(page.root.textContent).not.toContain(written.body);
    answer(1, readAgain);
    await settled();
    expect(page.root.textContent).toContain(readAgain.body);
    expect(list.scrollTop).toBe(600);
  } finally {
    close();
  }
});

test('a first page drawn together with the connection: someone who then goes further up stays there', async () => {
  const { page, list, reads, draw, answer, close } = await openChannel();
  try {
    draw(1);
    answer(0, written);
    await settled();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(page.root.textContent).toContain(written.body);
    expect(list.scrollTop).toBe(600);
    list.scrollTop = 100;
    answer(1, readAgain);
    await settled();
    expect(page.root.textContent).toContain(readAgain.body);
    expect(list.scrollTop).toBe(100);
  } finally {
    close();
  }
});
