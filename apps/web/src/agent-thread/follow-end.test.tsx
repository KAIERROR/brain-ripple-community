// A conversation follows what arrives only while its reader is at the end, on a fake DOM (fake-dom.ts) that
// has no layout: each test says how high the list and its content are. FAKE data only.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import type { DmSend, TaskStreamEvent } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { Agent, AgentTask, StaffMessage } from '../agents-api.ts';
import type { ChangeDraftList, ChangeDraftsApi, ChangeDraftView } from '../change-drafts-api.ts';
import { draftStore } from '../mentions.tsx';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import type { DmApi } from './dm-api.ts';
import { button, installFakeDom, press } from './fake-dom.ts';
import type { FakeElement } from './fake-dom.ts';

// The message box is an editor that needs a real browser; these tests put the text in its draft.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentDm } = await import('./agent-dm.tsx');
const { StaffChat } = await import('../agents-views.tsx');
const { followEnd } = await import('../follow-end.ts');

let close = () => { /* set by open */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; draftStore.clear(); vi.unstubAllGlobals(); });

/** Lets the mock workspace answer what the last render or press asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });

/** Gives the list a height of 400 and 1000 of content, and moves as a browser does: never past the end. */
function layOut(list: FakeElement) {
  const size = { content: 1000, height: 400 };
  let top = 0;
  const end = () => Math.max(0, size.content - size.height);
  Object.defineProperties(list, {
    scrollHeight: { get: () => size.content },
    clientHeight: { get: () => size.height },
    scrollTop: { get: () => Math.min(top, end()), set: (to: number) => { top = Math.max(0, Math.min(to, end())); } },
    scrollTo: { value: (to: { top: number }) => { list.scrollTop = to.top; list.send('scroll'); } },
  });
  return { size, end, read: (to: number) => { list.scrollTop = to; list.send('scroll'); } };
}

const message = (at: number, more: Partial<StaffMessage>): StaffMessage => ({
  id: 'msg_' + String(at), role: 'staff', body: '第 ' + String(at) + ' 則（假資料）', agent_id: null, task_id: null, request_id: null,
  approval_id: null, created_at: `2026-12-24T01:00:0${String(at)}.000Z`, ...more,
} as unknown as StaffMessage);

/** Opens a conversation and lays out its list. `show` draws it with these messages; `server` answers in place of the one that says nothing. */
async function open(
  draw: (state: AgentsState, agent: Agent) => ReactNode, task?: AgentTask, more?: (agent: Agent) => Partial<AgentsState>, server?: Partial<DmApi>,
) {
  const mock = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const agent = (await mock.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  if (!agent) throw new Error('預期假工作區有我的 Agent');
  let tell: (event: ServerEvent) => void = () => { throw new Error('nobody listens yet'); };
  const never = () => new Promise<never>(() => { /* still on its way */ });
  const dm = {
    limits: never, thread: () => Promise.resolve({ items: [], has_more: false }), send: never, levelRaises: () => Promise.resolve([]),
    events: () => Promise.resolve({ items: [], has_more: false }),
    listen: (onEvent: (event: ServerEvent) => void) => { tell = onEvent; return () => undefined; },
    ...server,
  } as unknown as DmApi;
  const api = { ...mock, dm, staffRequest: never };
  const tasks = new Map(task ? [[task.id, task]] : []);
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  const show = async (staff: StaffMessage[]) => {
    const state = {
      api, staff, tasks, approvals: [], agents: [agent], agentMap: new Map([[agent.id, agent]]), openTasks: [], loaded: true, resync: 0,
      addStaff: () => undefined, remember: () => undefined, settle: () => undefined, report: () => undefined, reloadAgents: () => Promise.resolve(),
      ...more?.(agent),
    } as unknown as AgentsState;
    act(() => { root.render(draw(state, agent)); });
    await answered();
  };
  return {
    agent, show,
    list: () => {
      const found = box.all(node => node.tagName === 'OL' && node.attributes.get('class')?.startsWith('messages') === true)[0];
      if (!found) throw new Error('沒有對話清單：' + box.textContent);
      return found;
    },
    /** The messages that wait until the Agent is done, as the page lists them. */
    queued: () => box.all(node => node.attributes.get('aria-label') === '排入的指示')
      .flatMap(queue => queue.all(node => node.tagName === 'LI')).map(item => item.childNodes[0]?.textContent),
    /** Something arrives from the Agent at work. */
    tell: (event: ServerEvent) => { act(() => { tell(event); }); },
    send: async (key: string, text: string) => {
      act(() => { draftStore.set(key, text); });
      const form = box.all(node => node.tagName === 'FORM')[0];
      if (!form) throw new Error('沒有輸入框');
      act(() => { form.send('submit'); });
      await answered();
      act(() => { draftStore.set(key, ''); });
    },
  };
}

const running = {
  id: 'tsk_1', status: 'running', summary: null, error_message: null, result: null,
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
  handoff: { task: { title: '整理訪談（假資料）', instructions: '整理訪談' }, action_level: 'A1', data_level: 'internal' },
} as unknown as AgentTask;

const drawAgent = (state: AgentsState, agent: Agent) => (
  <AgentDm agents={state} agent={agent} channels={[]} me="usr_me" subscribe={() => () => undefined} />
);

/** My Agent's conversation, with its work under way. */
async function openAgent(task?: AgentTask) {
  const opened = await open(drawAgent, task);
  const asked = message(1, { role: 'user', agent_id: opened.agent.id, task_id: task?.id ?? null });
  await opened.show([asked]);
  return { ...opened, asked, ...layOut(opened.list()) };
}

/** My Agent's conversation with one message, whose work is this far, on a server that takes messages. */
async function openWithServer(status: AgentTask['status']) {
  const task: AgentTask = {
    ...running, status, action_level_chosen: false, skill_id: null,
    handoff: { ...running.handoff, context: { message_ids: [], source_ids: [] } },
  };
  const tasks = new Map([[task.id, task]]);
  const said: StaffMessage[] = [];
  const sent: string[] = [];
  const opened = await open(drawAgent, undefined, () => ({ tasks: new Map(tasks) }), {
    thread: () => Promise.resolve({ items: [...said], has_more: false }),
    send: (agentId: string, input: DmSend) => {
      sent.push(input.body);
      const at = said.length + 1;
      const next: AgentTask = { ...task, id: 'tsk_' + String(at), status: 'queued' };
      const taken = message(at, { role: 'user', agent_id: agentId, body: input.body, task_id: next.id });
      said.push(taken);
      tasks.set(next.id, next);
      return Promise.resolve({ message: taken, task: next });
    },
  });
  said.push(message(1, { role: 'user', agent_id: opened.agent.id, task_id: task.id }));
  /** Draws what the server has by now. */
  const update = () => opened.show([...said]);
  await update();
  return {
    ...opened, ...layOut(opened.list()), sent, update,
    queue: (text: string) => opened.send('agent:' + opened.agent.id, text),
    succeed: () => { tasks.set(task.id, { ...task, status: 'succeeded' }); return update(); },
  };
}

const drawStaff = (state: AgentsState) => <StaffChat agents={state} channels={[]} context={{}} subscribe={() => () => undefined} />;

/** A conversation with two questions, of which the first one's work is read later: `earlier` brings it. */
async function openBeforeWork(draw: typeof drawAgent) {
  const work = (at: number): AgentTask => ({
    ...running, id: 'tsk_' + String(at), request_id: 'req_' + String(at), status: 'waiting_bridge',
    created_at: `2026-12-24T01:00:0${String(at)}.000Z`, updated_at: `2026-12-24T01:00:0${String(at)}.000Z`,
    handoff: { ...running.handoff, hop: 1, parent_task_id: null, chain: [{ kind: 'user', id: 'usr_me' }] },
  });
  const tasks = new Map([['tsk_2', work(2)]]);
  const opened = await open(draw, undefined, () => ({ tasks: new Map(tasks) }));
  const agentId = draw === drawAgent ? opened.agent.id : null;
  const said = [1, 2].map(at => message(at, { role: 'user', agent_id: agentId, task_id: 'tsk_' + String(at), request_id: 'req_' + String(at) }));
  await opened.show(said);
  /** How many pieces of work the conversation shows. */
  const works = () => opened.list().all(node => node.attributes.has('data-task')).length;
  return { ...opened, ...layOut(opened.list()), works, earlier: () => { tasks.set('tsk_1', work(1)); return opened.show(said); } };
}

/** The 幕僚 conversation with one message. */
async function openStaff() {
  const opened = await open(drawStaff);
  await opened.show([message(1, {})]);
  return { ...opened, ...layOut(opened.list()) };
}

const prepared: ChangeDraftView = {
  id: 'chd_' + 'a'.repeat(32), agent_id: 'agt_staff', status: 'open', kind: 'tier', version: '1'.repeat(64),
  created_at: '2026-12-24T01:00:05.000Z', expires_at: '2099-12-25T01:00:05.000Z',
  subject: { id: 'usr_pei', name: '佩君（假資料）', departments: ['客服部'], email: 'pei@example.test' },
  from_tier: 'outer', to_tier: 'inner', max_level_before: 'internal', max_level_after: 'confidential', channels_left: 0,
};

/** The 幕僚 conversation with one message, for someone who gets cards of prepared changes. `card` brings the first one. */
async function openStaffWithCards() {
  let bring: (cards: ChangeDraftList) => void = () => { throw new Error('nobody asked for the cards yet'); };
  const pressed = () => Promise.reject(new Error('nobody presses the card here'));
  const cards: ChangeDraftsApi = {
    list: () => new Promise(resolve => { bring = resolve; }), apply: pressed, cancel: pressed,
  };
  const opened = await open(
    state => <StaffChat agents={state} channels={[]} context={{}} subscribe={() => () => undefined} changeDraftsApi={cards} />,
    undefined,
    agent => ({ agents: [agent, { ...agent, id: 'agt_staff', kind: 'staff' }], tier: 'inner' }),
  );
  await opened.show([message(1, {})]);
  return { ...opened, ...layOut(opened.list()), card: async () => { bring({ items: [prepared], ended: [] }); await answered(); } };
}

const step = (seq: number): ServerEvent => ({ type: 'task.step', task_id: 'tsk_1', seq, label: '步驟 ' + String(seq) });

test("at the end of an Agent's conversation, the list goes along with its progress", async () => {
  const { list, size, read, end, tell } = await openAgent(running);
  read(end());
  size.content = 1200;
  tell(step(1));
  expect(list().textContent).toContain('步驟 1');
  expect(list().scrollTop).toBe(800);
  size.content = 1500;
  tell(step(2));
  expect(list().scrollTop).toBe(1100);
});

test("at the end of an Agent's conversation, the steps of earlier work that are read above do not push the last words away", async () => {
  let give: (found: { items: TaskStreamEvent[]; has_more: boolean }) => void = () => { throw new Error('nobody reads yet'); };
  const earlier = { ...running, id: 'tsk_0', status: 'waiting_quota' } as unknown as AgentTask;
  const opened = await open(drawAgent, undefined, () => ({ tasks: new Map([[earlier.id, earlier], [running.id, running]]) }), {
    events: taskId => taskId === earlier.id ? new Promise(resolve => { give = resolve; }) : Promise.resolve({ items: [], has_more: false }),
  });
  await opened.show([earlier, running].map((task, index) => message(index + 1, { role: 'user', agent_id: opened.agent.id, task_id: task.id })));
  const { size, read, end } = layOut(opened.list());
  read(end());
  size.content = 1200;
  give({ items: [{ type: 'step', seq: 1, label: '讀取檔案（假資料）', at: '2026-12-24T01:00:00.000Z' }], has_more: false });
  await answered();
  expect(opened.list().textContent).toContain('讀取檔案（假資料）');
  expect(opened.list().scrollTop).toBe(800);
});

test("scrolled up in an Agent's conversation, its progress does not move the list", async () => {
  const { list, size, read, end, tell } = await openAgent(running);
  read(end());
  read(250);
  size.content = 1200;
  tell(step(1));
  expect(list().textContent).toContain('步驟 1');
  expect(list().scrollTop).toBe(250);
  // Back at the end: along with it again.
  read(end());
  size.content = 1500;
  tell(step(2));
  expect(list().scrollTop).toBe(1100);
});

test("scrolled up in an Agent's conversation, a new message does not move the list", async () => {
  const { agent, asked, list, size, read, end, show } = await openAgent(running);
  read(end());
  read(250);
  size.content = 1200;
  await show([asked, message(2, { agent_id: agent.id })]);
  expect(list().textContent).toContain('第 2 則');
  expect(list().scrollTop).toBe(250);
  // Back at the end: along with new messages again.
  read(end());
  size.content = 1500;
  await show([asked, message(2, { agent_id: agent.id }), message(3, { agent_id: agent.id })]);
  expect(list().textContent).toContain('第 3 則');
  expect(list().scrollTop).toBe(1100);
});

test("scrolled up in an Agent's conversation, a message that has to wait does not move the list", async () => {
  const { list, read, end, queue, queued, sent } = await openWithServer('running');
  read(end());
  read(250);
  await queue('再列三個重點');
  expect(queued()).toEqual(['再列三個重點']);
  expect(sent).toEqual([]);
  expect(list().scrollTop).toBe(250);
});

test("scrolled up in an Agent's conversation, a message that waited does not move the list when it goes out", async () => {
  const { list, size, read, end, queue, queued, sent, succeed, update } = await openWithServer('running');
  read(end());
  read(250);
  await queue('再列三個重點');
  expect(queued()).toEqual(['再列三個重點']);
  await succeed();
  expect(sent).toEqual(['再列三個重點']);
  expect(queued()).toEqual([]);
  expect(list().scrollTop).toBe(250);
  size.content = 1200;
  await update();
  expect(list().textContent).toContain('再列三個重點');
  expect(list().scrollTop).toBe(250);
});

test("at the end of an Agent's conversation, the last words stay in view when earlier work is read late", async () => {
  const { list, size, read, end, works, earlier } = await openBeforeWork(drawAgent);
  expect(works()).toBe(1);
  read(end());
  size.content = 1300;
  await earlier();
  expect(works()).toBe(2);
  expect(list().scrollTop).toBe(900);
});

test("scrolled up in an Agent's conversation, earlier work that is read late does not move the list", async () => {
  const { list, size, read, end, works, earlier } = await openBeforeWork(drawAgent);
  read(end());
  read(250);
  size.content = 1300;
  await earlier();
  expect(works()).toBe(2);
  expect(list().scrollTop).toBe(250);
});

test('at the end of the 幕僚 conversation, the list goes to a new message', async () => {
  const { list, size, read, end, show } = await openStaff();
  read(end());
  size.content = 1300;
  await show([message(1, {}), message(2, {})]);
  expect(list().scrollTop).toBe(900);
});

test('scrolled up in the 幕僚 conversation, a new message does not move the list', async () => {
  const { list, size, read, end, show } = await openStaff();
  read(end());
  read(250);
  size.content = 1300;
  await show([message(1, {}), message(2, {})]);
  expect(list().textContent).toContain('第 2 則');
  expect(list().scrollTop).toBe(250);
});

test('at the end of the 幕僚 conversation, the last words stay in view when the card of earlier work is read late', async () => {
  const { list, size, read, end, works, earlier } = await openBeforeWork(drawStaff);
  expect(works()).toBe(1);
  read(end());
  size.content = 1300;
  await earlier();
  expect(works()).toBe(2);
  expect(list().scrollTop).toBe(900);
});

test('scrolled up in the 幕僚 conversation, the card of earlier work that is read late does not move the list', async () => {
  const { list, size, read, end, works, earlier } = await openBeforeWork(drawStaff);
  read(end());
  read(250);
  size.content = 1300;
  await earlier();
  expect(works()).toBe(2);
  expect(list().scrollTop).toBe(250);
});

test('at the end of the 幕僚 conversation, the list goes to a card that appears', async () => {
  const { list, size, read, end, card } = await openStaffWithCards();
  read(end());
  size.content = 1300;
  await card();
  expect(list().textContent).toContain('佩君（假資料）');
  expect(list().scrollTop).toBe(900);
});

test('scrolled up in the 幕僚 conversation, a card that appears does not move the list', async () => {
  const { list, size, read, end, card } = await openStaffWithCards();
  read(end());
  read(250);
  size.content = 1300;
  await card();
  expect(list().textContent).toContain('佩君（假資料）');
  expect(list().scrollTop).toBe(250);
});

test('sending to an Agent from further up goes to the end of its conversation', async () => {
  const { agent, list, read, end, send } = await openAgent();
  read(end());
  read(250);
  await send('agent:' + agent.id, '幫我整理三點');
  expect(list().scrollTop).toBe(600);
});

test("trying again from further up goes to the end of the Agent's conversation", async () => {
  const { list, size, read, end, sent, update } = await openWithServer('failed');
  read(end());
  read(250);
  act(() => { press(button(list(), '重試')); });
  await answered();
  expect(sent).toEqual(['第 1 則（假資料）']);
  expect(list().scrollTop).toBe(600);
  size.content = 1200;
  await update();
  expect(list().scrollTop).toBe(800);
});

test('sending to the 幕僚 from further up goes to the end of its conversation', async () => {
  const { list, read, end, send } = await openStaff();
  read(end());
  read(250);
  await send('staff', '幫我整理三點');
  expect(list().scrollTop).toBe(600);
});

/** The rule alone, on a list with nothing in it. */
function alone() {
  const list = page.createElement('ol');
  // As in a browser, a watcher hears only about the elements it watches at that moment.
  const watchers: { run: () => void; elements: Set<unknown> }[] = [];
  vi.stubGlobal('ResizeObserver', class {
    readonly elements = new Set<unknown>();
    constructor(run: () => void) { watchers.push({ run, elements: this.elements }); }
    observe(element: unknown) { this.elements.add(element); }
    unobserve(element: unknown) { this.elements.delete(element); }
    disconnect() { this.elements.clear(); }
  });
  const laid = layOut(list);
  const follower = followEnd(list as unknown as HTMLElement);
  follower.follow();
  const resize = (height: number) => {
    laid.size.height = height;
    for (const { run, elements } of watchers) if (elements.has(list)) run();
  };
  return { list, ...laid, ...follower, resize };
}

test('the list follows again only when the reader is back at the very end', () => {
  const { list, size, read, follow } = alone();
  expect(list.scrollTop).toBe(600);
  read(300);
  // Further down, but the end is not reached.
  read(590);
  size.content = 1200;
  follow();
  expect(list.scrollTop).toBe(590);
  read(800);
  size.content = 1300;
  follow();
  expect(list.scrollTop).toBe(900);
});

test('content that grows under a reader at the end does not count as scrolling up', () => {
  const { list, size, follow } = alone();
  // A picture has loaded, and the browser tells about the scroll before it only now.
  size.content = 1100;
  list.send('scroll');
  size.content = 1400;
  follow();
  expect(list.scrollTop).toBe(1000);
});

test('a scroll that the browser has not told about yet counts when words arrive', () => {
  const { list, size, follow } = alone();
  list.scrollTop = 580;
  size.content = 1200;
  follow();
  expect(list.scrollTop).toBe(580);
});

test('when the list gets lower or higher, the last line in view stays in view', () => {
  const { list, read, end, resize } = alone();
  resize(300);
  expect(list.scrollTop).toBe(end());
  read(200);
  resize(250);
  expect(list.scrollTop).toBe(250);
  resize(300);
  expect(list.scrollTop).toBe(200);
});
