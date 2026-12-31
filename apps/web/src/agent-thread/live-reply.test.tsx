// A reply on screen while it is being written, on a fake DOM (fake-dom.ts) that has no layout and no animation frames.
// The clock of the steady speed is moved by hand. FAKE data only.
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { AgentTask, StaffMessage } from '../agents-api.ts';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import type { DmApi } from './dm-api.ts';
import { installFakeDom } from './fake-dom.ts';
import type { FakeElement } from './fake-dom.ts';

// The message box is an editor that needs a real browser; nothing is typed here.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentDm } = await import('./agent-dm.tsx');
const { LiveReply } = await import('./live-reply.tsx');

/** The system's「減少動態」. */
const motion = { reduced: false, listeners: new Set<() => void>() };
const reduceMotion = (reduced: boolean) => { act(() => { motion.reduced = reduced; for (const changed of motion.listeners) changed(); }); };

let box: FakeElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  motion.reduced = false;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return motion.reduced; },
    addEventListener: (_type: string, changed: () => void) => { motion.listeners.add(changed); },
    removeEventListener: (_type: string, changed: () => void) => { motion.listeners.delete(changed); },
  }));
  box = page.createElement('div');
  page.body.appendChild(box);
  root = createRoot(box as unknown as Element);
});
afterEach(() => {
  act(() => { root.unmount(); });
  page.body.removeChild(box);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => { act(() => { vi.advanceTimersByTime(ms); }); };
const draw = (text: string, stopped = false) => {
  act(() => { root.render(<LiveReply text={text} stopped={stopped} onGrow={() => undefined} />); });
};
const reply = () => {
  const found = box.all(node => node.attributes.get('class')?.startsWith('stream') === true)[0];
  if (!found) throw new Error('沒有寫到一半的回覆：' + box.textContent);
  return found;
};
const words = () => reply().textContent;
const busy = () => reply().getAttribute('aria-busy');

test('a reply comes out little by little, and is marked as busy until all of it is there', () => {
  const text = '一二三四五六七八九十'.repeat(3);
  draw(text);
  expect(words()).toBe('');
  pass(100);
  expect(words()).toBe('一二三四五六七八');
  expect(busy()).toBe('true');
  pass(100);
  expect(words()).toBe('一二三四五六七八九十一二三四五六七');
  pass(300);
  expect(words()).toBe(text);
  expect(busy()).toBe('false');
});

test('what arrives meanwhile goes on from where it was, and so does what arrives after a pause', () => {
  draw('一二三四五六七八九十');
  pass(50);
  expect(words()).toBe('一二');
  draw('一二三四五六七八九十甲乙丙丁');
  expect(words()).toBe('一二');
  pass(300);
  expect(words()).toBe('一二三四五六七八九十甲乙丙丁');
  draw('一二三四五六七八九十甲乙丙丁戊己庚辛');
  expect(words()).toBe('一二三四五六七八九十甲乙丙丁');
  pass(40);
  expect(words()).toBe('一二三四五六七八九十甲乙丙丁戊己');
});

test('with「減少動態」the text is there as soon as it arrives, also when that is turned on halfway', () => {
  draw('一二三四五六七八九十');
  pass(50);
  expect(words()).toBe('一二');
  reduceMotion(true);
  expect(words()).toBe('一二三四五六七八九十');
  expect(busy()).toBe('false');
  draw('一二三四五六七八九十甲乙丙丁');
  expect(words()).toBe('一二三四五六七八九十甲乙丙丁');
  // Turned off again: what was there stays.
  reduceMotion(false);
  expect(words()).toBe('一二三四五六七八九十甲乙丙丁');
});

test('a stopped reply shows all there is at once', () => {
  draw('一二三四五六七八九十');
  pass(50);
  draw('一二三四五六七八九十', true);
  expect(words()).toBe('停止前的內容，可能不完整：一二三四五六七八九十');
  expect(busy()).toBe('false');
});

test('what is there is laid out, and half a table is text until an empty line ends it or the reply was stopped', () => {
  const table = '| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |';
  const tables = () => reply().all(node => node.tagName === 'TABLE').length;
  reduceMotion(true);
  draw('**好**\n\n' + table);
  expect(reply().all(node => node.tagName === 'STRONG').map(node => node.textContent)).toEqual(['好']);
  expect(tables()).toBe(0);
  expect(words()).toContain('| 1 | 2 |');
  draw('**好**\n\n' + table + '\n\n後面');
  expect(tables()).toBe(1);
  draw('**好**\n\n' + table, true);
  expect(tables()).toBe(1);
});

test('opened in the middle of a long reply, what was already written is there at once', () => {
  const long = '字'.repeat(300);
  draw(long);
  expect(words()).toBe(long);
  draw(long + '一二三四五六七八九十');
  expect(words()).toBe(long);
  pass(50);
  expect(words()).toBe(long + '一二');
});

const running = {
  id: 'tsk_1', status: 'running', summary: null, error_message: null, result: null,
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
  handoff: { task: { title: '整理訪談（假資料）', instructions: '整理訪談' }, action_level: 'A1', data_level: 'internal' },
} as unknown as AgentTask;

/** A conversation with one piece of work in it, in a list that is 400 high and at the end of its content. */
async function openConversation() {
  const mock = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const agent = (await mock.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  if (!agent) throw new Error('預期假工作區有我的 Agent');
  let tell: (event: ServerEvent) => void = () => { throw new Error('nobody listens yet'); };
  const never = () => new Promise<never>(() => { /* still on its way */ });
  const dm = {
    limits: never, thread: () => Promise.resolve({ items: [], has_more: false }), send: never, levelRaises: () => Promise.resolve([]),
    events: () => Promise.resolve({ items: [], has_more: false }),
    listen: (onEvent: (event: ServerEvent) => void) => { tell = onEvent; return () => undefined; },
  } as unknown as DmApi;
  const asked = {
    id: 'msg_1', role: 'user', body: '整理訪談（假資料）', agent_id: agent.id, task_id: 'tsk_1', request_id: null, approval_id: null,
    created_at: '2026-12-24T01:00:01.000Z',
  } as unknown as StaffMessage;
  const state = {
    api: { ...mock, dm, staffRequest: never }, staff: [asked], approvals: [], agents: [agent],
    agentMap: new Map([[agent.id, agent]]), openTasks: [], loaded: true, resync: 0,
    addStaff: () => undefined, remember: () => undefined, settle: () => undefined, report: () => undefined, reloadAgents: () => Promise.resolve(),
  };
  const subscribe = () => () => undefined;
  const show = (task: AgentTask) => {
    const agents = { ...state, tasks: new Map([[task.id, task]]) } as unknown as AgentsState;
    act(() => { root.render(<AgentDm agents={agents} agent={agent} channels={[]} me="usr_me" subscribe={subscribe} />); });
  };
  show(running);
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });

  const list = box.all(node => node.tagName === 'OL' && node.attributes.get('class')?.startsWith('messages') === true)[0];
  if (!list) throw new Error('沒有對話清單：' + box.textContent);
  // As in a browser, the list never goes past the end of its content.
  const size = { content: 1000 };
  let top = 600;
  Object.defineProperties(list, {
    scrollHeight: { get: () => size.content },
    clientHeight: { get: () => 400 },
    scrollTop: { get: () => top, set: (to: number) => { top = Math.max(0, Math.min(to, size.content - 400)); } },
    scrollTo: { value: (to: { top: number }) => { list.scrollTop = to.top; } },
  });
  let seq = 0;
  const write = (text: string) => { seq += 1; act(() => { tell({ type: 'task.text_delta', task_id: 'tsk_1', seq, text }); }); };
  return { list, size, show, write };
}

test('while a reply comes out, a list at its end stays there, and one that was scrolled up stays where it is', async () => {
  const { list, size, write } = await openConversation();
  write('一二三四五六七八九十'.repeat(3));
  expect(words()).toBe('');
  expect(list.scrollTop).toBe(600);
  size.content = 1024;
  pass(100);
  expect(words()).toBe('一二三四五六七八');
  expect(list.scrollTop).toBe(624);
  // The reader goes up.
  list.scrollTop = 250;
  size.content = 1048;
  pass(100);
  expect(words()).toBe('一二三四五六七八九十一二三四五六七');
  expect(list.scrollTop).toBe(250);
});

test('one who went up only a little is not taken to the end, neither by the first words of a reply nor by more', async () => {
  const { list, size, write } = await openConversation();
  list.send('scroll');
  list.scrollTop = 560;
  list.send('scroll');
  write('一二三四五六七八九十'.repeat(3));
  expect(list.scrollTop).toBe(560);
  size.content = 1024;
  pass(100);
  expect(words()).toBe('一二三四五六七八');
  expect(list.scrollTop).toBe(560);
});

test('a list at its end stays there when many lines come in one step', async () => {
  const { list, size, write } = await openConversation();
  write('一二三四五六七八九十');
  pass(300);
  expect(words()).toBe('一二三四五六七八九十');
  write('字'.repeat(4000));
  expect(list.scrollTop).toBe(600);
  size.content = 1300;
  pass(40);
  expect(words().length).toBeGreaterThan(300);
  expect(words().length).toBeLessThan(1000);
  expect(list.scrollTop).toBe(900);
});

test('when the work is stopped, the rest of its reply is there at once and said to be possibly incomplete', async () => {
  const { list, size, show, write } = await openConversation();
  const text = '一二三四五六七八九十'.repeat(15);
  write(text);
  pass(50);
  expect(words().length).toBeLessThan(100);
  size.content = 1400;
  show({ ...running, status: 'stopped' });
  expect(words()).toBe('停止前的內容，可能不完整：' + text);
  expect(busy()).toBe('false');
  expect(list.scrollTop).toBe(1000);
});
