// While 記憶 covers the conversation, a reply is not on screen, so it stays unread on the server and in the Agent list
// until 對話 is back. The real App on the mock workspace (FAKE data); only the sign-in shell and the message editor,
// which needs a real browser, are replaced.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { acceptedNoticeApi } from '../join-notice.tsx';
import { createMockAgentConversations } from '../mock-agent-conversations.ts';
import { createMockChat } from '../mock-chat.ts';
import { createMockMembers } from '../mock-members.ts';
import { createMockOrgUnits } from '../mock-org-units.ts';
import { createMockWorkspace } from '../mock-workspace.ts';
import { createMockAgentFolders } from '../nav/agent-folders-api.ts';
import { createMockSidebar } from '../nav/sidebar-api.ts';
import { button, installFakeDom, press } from './fake-dom.ts';
import type { FakeElement } from './fake-dom.ts';

const me = { id: 'usr_alice', name: 'Alice' };
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
vi.mock('../auth-shell.tsx', () => ({
  AuthShell: ({ children }: { children: (user: typeof me, session: object) => ReactNode }) =>
    children(me, { onUnauthorized: vi.fn(), onSignedOut: vi.fn(), signOut: vi.fn() }),
}));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { App } = await import('../app.tsx');

let close = () => { /* set by openApp */ };
beforeEach(() => { window.location.hash = ''; });
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

/** Lets the mock workspace answer what the last render, press or message asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 30); }); });

/** What the mock sidebar keeps, in memory: not every Node that runs the unit tests has a localStorage. */
function memoryStore() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

/** The app with 研究助理's conversation open (the sample has one unread reply, and opening reads it). */
async function openApp() {
  const workspace = createMockWorkspace(me, { stepMs: 0 });
  const list = createMockAgentConversations(() => workspace.agents.agents(), workspace.dm);
  const read = vi.spyOn(list.api, 'read');
  const chat = list.live(createMockChat(me));
  const agents = await workspace.agents.agents();
  const idOf = (name: string) => {
    const found = agents.find(agent => agent.name === name);
    if (!found) throw new Error('預期假工作區有 ' + name);
    return found.id;
  };
  const members = createMockMembers(me);
  const store = memoryStore();
  const sidebar = createMockSidebar(me.id, store);
  const folders = createMockAgentFolders(me.id, () => workspace.agents.agents(), store);
  const units = createMockOrgUnits(me);
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  act(() => {
    root.render(<App chatApi={() => chat} agentsApi={() => workspace.agents} s5aApi={() => workspace.s5a} membersApi={() => members}
      noticeApi={acceptedNoticeApi} removalApi={null} sidebarApi={() => sidebar} agentFoldersApi={() => folders}
      agentConversationsApi={() => list.api} orgUnitsApi={() => units} />);
  });
  await answered();
  /** The Agent's row in the list, and the number on its picture ('' for none). */
  const row = (name: string): FakeElement => {
    const found = box.all(node => node.getAttribute('class') === 'agent-line' && node.getAttribute('title') === name)[0];
    if (!found) throw new Error(`清單沒有「${name}」：${box.textContent}`);
    return found;
  };
  const badge = (name: string) => row(name).all(node => node.getAttribute('class') === 'avatar-badge').map(node => node.textContent).join();
  const tabs = () => {
    const found = box.all(node => node.getAttribute('aria-label') === 'Agent 分頁')[0];
    if (!found) throw new Error('私訊沒有分頁：' + box.textContent);
    return found;
  };
  const open = async (target: FakeElement) => { act(() => { press(target); }); await answered(); };
  const agentList = box.all(node => node.tagName === 'BUTTON' && node.textContent.startsWith('Agent'))[0];
  if (!agentList) throw new Error('主導覽沒有「Agent」：' + box.textContent);
  await open(agentList);
  await open(row('研究助理'));
  return {
    read, row, badge, open,
    reads: (name: string) => read.mock.calls.filter(([id]) => id === idOf(name)).length,
    memory: () => open(button(tabs(), '記憶 2')),
    chat: () => open(button(tabs(), '對話')),
    heading: () => box.all(node => node.tagName === 'H1').map(node => node.textContent).join(),
    /** Work given to the Agent; its answer comes as the server's news. */
    reply: async (name: string) => {
      const before = (await list.api.list()).find(item => item.agent_id === idOf(name))?.last_message?.id;
      await act(async () => {
        await workspace.dm.send(idOf(name), { body: '再查一次（假資料）' });
        await vi.waitFor(async () => {
          const last = (await list.api.list()).find(item => item.agent_id === idOf(name))?.last_message;
          expect(last?.role === 'staff' && last.id !== before).toBe(true);
        });
      });
      await answered();
    },
  };
}

test('a reply while 記憶 is open is not marked read, and the list shows it as unread', async () => {
  const app = await openApp();
  // On 對話 a reply is read as it comes.
  expect(app.reads('研究助理')).toBe(1);
  await app.reply('研究助理');
  expect(app.reads('研究助理')).toBe(2);
  expect(app.badge('研究助理')).toBe('');
  await app.memory();
  expect(app.reads('研究助理')).toBe(2);
  await app.reply('研究助理');
  expect(app.reads('研究助理')).toBe(2);
  expect(app.badge('研究助理')).toBe('1');
  expect(app.row('研究助理').getAttribute('aria-current')).toBe('page');
});

test('back on 對話 the reply is marked read and its number goes', async () => {
  const app = await openApp();
  await app.memory();
  await app.reply('研究助理');
  expect(app.badge('研究助理')).toBe('1');
  const before = app.reads('研究助理');
  await app.chat();
  expect(app.reads('研究助理')).toBe(before + 1);
  expect(app.badge('研究助理')).toBe('');
  // Nothing is left over: the next reply is read as it comes again.
  await app.reply('研究助理');
  expect(app.reads('研究助理')).toBe(before + 2);
});

test('from 記憶 straight to another Agent: that conversation is read as always, and so is the first one again', async () => {
  const app = await openApp();
  await app.memory();
  expect(app.badge('週報助理')).toBe('2');
  await app.open(app.row('週報助理'));
  expect(app.heading()).toContain('私訊：週報助理');
  expect(app.reads('週報助理')).toBe(1);
  expect(app.badge('週報助理')).toBe('');
  await app.reply('週報助理');
  expect(app.reads('週報助理')).toBe(2);
  // 研究助理 answered meanwhile: unread, until its conversation is opened again (on 對話).
  const before = app.reads('研究助理');
  await app.reply('研究助理');
  expect(app.reads('研究助理')).toBe(before);
  expect(app.badge('研究助理')).toBe('1');
  await app.open(app.row('研究助理'));
  expect(app.reads('研究助理')).toBe(before + 1);
  expect(app.badge('研究助理')).toBe('');
});
