// The steps of each turn of an Agent DM: how every one stands, when they are read from the server and what is said when
// they cannot be. A fake DOM (fake-dom.ts) and a server of FAKE data; only `resync`, a task's status or a press reads again.
import type * as TauriCore from '@tauri-apps/api/core';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Approval } from '@brain-ripple/contracts/a2a';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { TaskStreamEvent } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { AgentTask, StaffMessage } from '../agents-api.ts';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import type { DmApi } from './dm-api.ts';
import type { FakeElement } from './fake-dom.ts';
import { button, installFakeDom, press } from './fake-dom.ts';

// A plain browser, except where a test says that this is the desktop app on the Mac `brg_1`.
const desktop = vi.hoisted(() => ({ here: false }));
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof TauriCore>(),
  isTauri: () => desktop.here,
  invoke: (command: string) => command === 'desktop_protocol' ? Promise.resolve(DESKTOP_PROTOCOL)
    : command === 'this_bridge' ? Promise.resolve({ bridge_id: 'brg_1', repair_needed: false })
    : command === 'desktop_confirm' ? Promise.resolve({ proof: 'P'.repeat(86), bridge_id: 'brg_1' })
    : Promise.reject(new Error('not in this test: ' + command)),
}));
// The message box is an editor that needs a real browser; nothing is typed here.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentDm } = await import('./agent-dm.tsx');
const { DESKTOP_PROTOCOL, resetDesktopReady } = await import('../desktop-ipc.tsx');
const { setSigner } = await import('../human-press.ts');

let close = () => { /* set by open */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

const at = '2026-12-24T01:00:00.000Z';
type Step = Extract<TaskStreamEvent, { type: 'step' }>;
const stepId = (seq: number) => 'stp_' + String(seq).padStart(16, '0');
/** A step as the server lists it. Its number is odd: the one after it belongs to its latest state. */
const step = (seq: number, label: string, state: NonNullable<Step['state']> = 'done', more: Partial<Step> = {}): Step => ({
  type: 'step', seq, label, at, step_id: stepId(seq), state, state_at: at, state_seq: state === 'running' ? seq : seq + 1, ...more,
});
const piece = (seq: number, text: string): TaskStreamEvent => ({ type: 'text_delta', seq, text, at });
const card = (task: string, status: Approval['status'] = 'pending'): Approval => ({
  id: 'apr_1', tenant_id: 'tnt_x', task_id: task, agent_id: 'agt_x', origin_user_id: 'usr_me', action: '對外寄出郵件（假資料）',
  detail: '寄給客戶（假資料）', status, decided_by: null, decided_at: null, created_at: at, expires_at: '2099-01-01T00:00:00.000Z',
});
const waiting = (seq: number, label: string, more: Partial<Step> = {}) =>
  step(seq, label, 'waiting', { waiting_for: 'approval', approval_id: 'apr_1', ...more });

interface Page { items: TaskStreamEvent[]; has_more: boolean }
interface Server {
  /** The work of the conversation, oldest first. */
  works: { id: string; status: AgentTask['status']; removed?: boolean }[];
  events: Record<string, TaskStreamEvent[]>;
  approvals?: Approval[];
  /** Answers in place of the events above. */
  answer?: (task: string, after: number) => Promise<Page>;
}

/** My conversation with an Agent on this server. `show` draws it as the server is by now; `reconnect` also reads again. */
async function open(server: Server) {
  const mock = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const agent = (await mock.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  if (!agent) throw new Error('預期假工作區有我的 Agent');
  const asked: [string, number][] = [];
  const decideApproval = vi.fn(() => new Promise<never>(() => { /* nobody presses it here */ }));
  let tell: (event: ServerEvent) => void = () => { throw new Error('nobody listens yet'); };
  const never = () => new Promise<never>(() => { /* still on its way */ });
  const dm = {
    limits: never, thread: () => Promise.resolve({ items: [], has_more: false }), send: never, levelRaises: () => Promise.resolve([]), decideApproval,
    events: (task: string, after: number): Promise<Page> => {
      asked.push([task, after]);
      if (server.answer) return server.answer(task, after);
      return Promise.resolve({ items: (server.events[task] ?? []).filter(event => event.seq > after), has_more: false });
    },
    listen: (onEvent: (event: ServerEvent) => void) => { tell = onEvent; return () => undefined; },
  } as unknown as DmApi;
  const api = { ...mock, dm };
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });
  let resync = 0;
  const show = async () => {
    const staff = server.works.map((work, index) => ({
      id: 'msg_' + work.id, role: 'user', body: `第 ${String(index + 1)} 則（假資料）`, agent_id: agent.id, task_id: work.id, request_id: null,
      approval_id: null, created_at: `2026-12-24T01:00:0${String(index)}.000Z`,
    }) as unknown as StaffMessage);
    const tasks = new Map(server.works.map(({ id, status, removed }) => [id, {
      id, status, summary: null, error_message: null, error_kind: null, result: null, ...(removed && { output_removed: true }),
      executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
      handoff: { task: { title: '整理訪談（假資料）', instructions: '整理訪談' }, action_level: 'A1', data_level: 'internal' },
    } as unknown as AgentTask]));
    const state = {
      api, staff, tasks, approvals: server.approvals ?? [], agents: [agent], agentMap: new Map([[agent.id, agent]]), openTasks: [], loaded: true,
      resync, addStaff: () => undefined, remember: () => undefined, settle: () => undefined, report: () => undefined,
    } as unknown as AgentsState;
    act(() => { root.render(<AgentDm agents={state} agent={agent} channels={[]} me="usr_me" subscribe={() => () => undefined} />); });
    await answered();
  };
  await show();

  const turn = (task: string) => {
    const found = box.all(node => node.getAttribute('data-task') === task)[0];
    if (!found) throw new Error(`沒有這一輪 ${task}：${box.textContent}`);
    return found;
  };
  const group = (task: string) => turn(task).querySelector('.steps');
  const named = (node: FakeElement | null, name: string) => node?.all(item => item.getAttribute('class')?.split(' ')[0] === name) ?? [];
  return {
    asked, decideApproval, show, answered, turn, group,
    reconnect: () => { resync += 1; return show(); },
    tell: (event: ServerEvent) => { act(() => { tell(event); }); },
    /** What the steps of a turn are called while they are closed; undefined: there is no way in. */
    summary: (task: string) => group(task)?.querySelector('summary')?.textContent,
    isOpen: (task: string) => group(task)?.hasAttribute('open') === true,
    /** Each step as a person reads it. The mark before its name stands for its state. */
    rows: (task: string) => named(group(task), 'tool-step').map(row => row.querySelector('summary')?.textContent ?? ''),
    /** Opens or closes the steps of a turn, as a browser does on a press. */
    toggle: async (task: string, opened = true) => {
      const details = group(task);
      if (!details) throw new Error('這一輪沒有步驟');
      act(() => { Object.assign(details, { open: opened }).send('toggle'); });
      await answered();
    },
    leave: () => { act(() => { root.render(null); }); return answered(); },
    press: async (task: string, text: string) => { act(() => { press(button(turn(task), text)); }); await answered(); },
  };
}

test('a step that failed while the connection was down, with its work over too, is shown as failed after reconnecting', async () => {
  const server: Server = { works: [{ id: 'tsk_1', status: 'running' }], events: { tsk_1: [step(1, '讀取檔案', 'running')] } };
  const dm = await open(server);
  expect(dm.rows('tsk_1')).toEqual(['◌讀取檔案進行中']);
  server.works = [{ id: 'tsk_1', status: 'failed' }];
  server.events = { tsk_1: [step(1, '讀取檔案', 'failed')] };
  await dm.reconnect();
  expect(dm.rows('tsk_1')).toEqual(['✕讀取檔案失敗']);
});

test('steps of a turn that come after the next turn began still belong to it', async () => {
  let give: (found: Page) => void = () => { throw new Error('nobody reads yet'); };
  const server: Server = { works: [{ id: 'tsk_1', status: 'running' }], events: {}, answer: () => new Promise(resolve => { give = resolve; }) };
  const dm = await open(server);
  expect(dm.asked).toEqual([['tsk_1', 0]]);
  server.works = [{ id: 'tsk_1', status: 'running' }, { id: 'tsk_2', status: 'running' }];
  await dm.show();
  // One reading at a time: the new turn waits for the one that goes on.
  expect(dm.asked).toEqual([['tsk_1', 0]]);
  give({ items: [step(1, '讀取檔案', 'failed'), step(3, '整理摘要')], has_more: false });
  await dm.answered();
  expect(dm.asked).toEqual([['tsk_1', 0], ['tsk_2', 0]]);
  expect(dm.rows('tsk_1')).toEqual(['✕讀取檔案失敗', '✓整理摘要結束']);
});

/** The first turn has one step that ended and is over; the next turn goes on. All of it was read. */
async function openWithOneStep() {
  const server: Server = { works: [{ id: 'tsk_1', status: 'running' }], events: { tsk_1: [step(1, '讀取檔案')] } };
  const dm = await open(server);
  server.works = [{ id: 'tsk_1', status: 'succeeded' }, { id: 'tsk_2', status: 'running' }];
  await dm.show();
  // The change of its status read it once more, and that is over: from here only reconnecting reads it again.
  expect(dm.summary('tsk_1')).toBe('1 個步驟');
  expect(dm.asked.filter(([task]) => task === 'tsk_1')).toHaveLength(2);
  return { server, dm };
}

test('reconnecting reads an older turn again, and finds the step that failed after its last one', async () => {
  const { server, dm } = await openWithOneStep();
  server.events['tsk_1'] = [step(1, '讀取檔案'), step(3, '搜尋網路', 'failed')];
  await dm.reconnect();
  expect(dm.summary('tsk_1')).toBe('2 個步驟，1 個失敗');
});

test('reconnecting reads an older turn again although none of its steps was going on', async () => {
  const { server, dm } = await openWithOneStep();
  server.events['tsk_1'] = [step(1, '讀取檔案'), step(3, '寄出郵件', 'denied', { reason: 'rejected' })];
  await dm.reconnect();
  expect(dm.rows('tsk_1')).toEqual(['✓讀取檔案結束', '⊘寄出郵件被拒絕']);
});

test('reconnecting reads an older turn of which only a piece of the reply had come: the rest of it, and its steps', async () => {
  const server: Server = { works: [{ id: 'tsk_1', status: 'running' }], events: {} };
  const dm = await open(server);
  dm.tell({ type: 'task.text_delta', task_id: 'tsk_1', seq: 1, text: '先寫的' });
  server.works = [{ id: 'tsk_1', status: 'stopped' }, { id: 'tsk_2', status: 'running' }];
  await dm.show();
  expect(dm.turn('tsk_1').textContent).toContain('先寫的');
  expect(dm.rows('tsk_1')).toEqual([]);
  server.events['tsk_1'] = [piece(1, '先寫的'), piece(2, '和後寫的'), step(3, '搜尋網路', 'failed')];
  await dm.reconnect();
  expect(dm.turn('tsk_1').textContent).toContain('先寫的和後寫的');
  expect(dm.rows('tsk_1')).toEqual(['✕搜尋網路失敗']);
});

test('reconnecting reads an older turn that came already over and of which something had arrived', async () => {
  const server: Server = {
    works: [{ id: 'tsk_1', status: 'succeeded' }, { id: 'tsk_2', status: 'running' }],
    events: { tsk_1: [step(1, '讀取檔案'), step(3, '搜尋網路', 'failed')] },
  };
  const dm = await open(server);
  dm.tell({ type: 'task.step', task_id: 'tsk_1', seq: 1, label: '讀取檔案', step_id: stepId(1) });
  expect(dm.asked).toEqual([['tsk_2', 0]]);
  await dm.reconnect();
  expect(dm.summary('tsk_1')).toBe('2 個步驟，1 個失敗');
});

/** One running turn whose events come in these pages; after the last one, an empty page that ends it. */
async function openPaged(...pages: Page[]) {
  const dm = await open({
    works: [{ id: 'tsk_1', status: 'running' }], events: {},
    answer: () => Promise.resolve(pages.shift() ?? { items: [], has_more: false }),
  });
  return dm;
}

test('the steps are read to the last page: a failure on the second one is shown', async () => {
  const dm = await openPaged({ items: [step(1, '讀取檔案')], has_more: true }, { items: [step(3, '搜尋網路', 'failed')], has_more: false });
  expect(dm.rows('tsk_1')).toEqual(['✓讀取檔案結束', '✕搜尋網路失敗']);
});

test('the next page starts after the number of the last event, not after that of a later state', async () => {
  const dm = await openPaged({ items: [step(1, '讀取檔案', 'done', { state_seq: 9 })], has_more: true }, { items: [step(3, '搜尋網路')], has_more: false });
  expect(dm.asked).toEqual([['tsk_1', 0], ['tsk_1', 1]]);
});

test('an empty page ends the reading, also when it says that more comes', async () => {
  const dm = await openPaged({ items: [step(1, '讀取檔案')], has_more: true }, { items: [], has_more: true }, { items: [step(3, '搜尋網路')], has_more: false });
  expect(dm.asked).toEqual([['tsk_1', 0], ['tsk_1', 1]]);
});

/** Opened again: an older turn that was stopped in the middle of its reply, and the newest one. */
const reopened = (): Server => ({
  works: [{ id: 'tsk_1', status: 'stopped' }, { id: 'tsk_2', status: 'succeeded' }],
  events: { tsk_1: [step(1, '讀取檔案'), piece(3, '寫到一半的回覆')], tsk_2: [step(1, '查行事曆')] },
});

test('opened again, only the newest turn is read; an older one says no number until it is opened', async () => {
  const dm = await open(reopened());
  expect(dm.asked).toEqual([['tsk_2', 0]]);
  expect(dm.summary('tsk_2')).toBe('1 個步驟');
  expect(dm.summary('tsk_1')).toBe('步驟');
  expect(dm.isOpen('tsk_1')).toBe(false);
});

test('opening the steps of an older turn reads them once', async () => {
  const dm = await open(reopened());
  await dm.toggle('tsk_1');
  expect(dm.rows('tsk_1')).toEqual(['✓讀取檔案結束']);
  expect(dm.summary('tsk_1')).toBe('1 個步驟');
  await dm.toggle('tsk_1', false);
  await dm.toggle('tsk_1');
  expect(dm.asked).toEqual([['tsk_2', 0], ['tsk_1', 0]]);
});

test('opening the steps of a stopped turn does not bring back the reply it was writing', async () => {
  const dm = await open(reopened());
  await dm.toggle('tsk_1');
  expect(dm.rows('tsk_1')).toEqual(['✓讀取檔案結束']);
  expect(dm.turn('tsk_1').textContent).not.toContain('寫到一半的回覆');
  expect(dm.turn('tsk_1').textContent).not.toContain('停止前的內容');
});

test('reconnecting after the steps of a stopped turn were opened does not bring back its reply either', async () => {
  const dm = await open(reopened());
  await dm.toggle('tsk_1');
  await dm.reconnect();
  expect(dm.asked.filter(([task]) => task === 'tsk_1')).toHaveLength(2);
  expect(dm.turn('tsk_1').textContent).not.toContain('寫到一半的回覆');
});

test('an older turn without any step says so once it was opened', async () => {
  const server = reopened();
  server.events['tsk_1'] = [];
  const dm = await open(server);
  await dm.toggle('tsk_1');
  expect(dm.group('tsk_1')?.textContent).toBe('步驟這次沒有步驟紀錄。');
});

test('an older turn that was opened while it waited to be read says so too when it has no step', async () => {
  let give: (found: Page) => void = () => { throw new Error('nobody reads yet'); };
  const none: Page = { items: [], has_more: false };
  const dm = await open({
    works: [{ id: 'tsk_1', status: 'on_hold' }, { id: 'tsk_2', status: 'running' }], events: {},
    answer: task => task === 'tsk_2' ? new Promise(resolve => { give = resolve; }) : Promise.resolve(none),
  });
  await dm.toggle('tsk_1');
  expect(dm.asked).toEqual([['tsk_2', 0]]);
  give(none);
  await dm.answered();
  expect(dm.asked).toEqual([['tsk_2', 0], ['tsk_1', 0]]);
  expect(dm.group('tsk_1')?.textContent).toBe('步驟這次沒有步驟紀錄。');
});

test('opened again, an older turn that still waits for an approval is read, and leads to its card', async () => {
  const dm = await open({
    works: [{ id: 'tsk_1', status: 'awaiting_approval' }, { id: 'tsk_2', status: 'succeeded' }],
    events: { tsk_1: [waiting(1, '寄出郵件')] }, approvals: [card('tsk_1')],
  });
  expect(dm.rows('tsk_1')).toEqual(['⏸寄出郵件等你核准']);
  expect(button(dm.turn('tsk_1'), '看核准卡')).toBeDefined();
});

/** A turn that is over, or as far as `status`, whose middle step ended like this. */
const withMiddle = (middle: Step, status: AgentTask['status'] = 'succeeded'): Server => ({
  works: [{ id: 'tsk_1', status }], events: { tsk_1: [step(1, '讀取檔案'), middle, step(5, '整理摘要')] },
});

test('a step that failed keeps the steps open and is counted, although the work itself ended well', async () => {
  const dm = await open(withMiddle(step(3, '搜尋網路', 'failed')));
  expect(dm.summary('tsk_1')).toBe('3 個步驟，1 個失敗');
  expect(dm.isOpen('tsk_1')).toBe(true);
});

test('a step that was refused keeps the steps open and is counted, although the work itself ended well', async () => {
  const dm = await open(withMiddle(step(3, '寄出郵件', 'denied')));
  expect(dm.summary('tsk_1')).toBe('3 個步驟，1 個被拒絕');
  expect(dm.isOpen('tsk_1')).toBe(true);
});

test('a step that was interrupted keeps the steps open and is counted, although the work itself ended well', async () => {
  const dm = await open(withMiddle(step(3, '操作瀏覽器', 'interrupted')));
  expect(dm.summary('tsk_1')).toBe('3 個步驟，1 個被中斷');
  expect(dm.isOpen('tsk_1')).toBe(true);
});

test('a step that waits is counted while the work waits for an approval', async () => {
  const dm = await open(withMiddle(waiting(3, '寄出郵件'), 'awaiting_approval'));
  expect(dm.summary('tsk_1')).toBe('3 個步驟，1 個等待中');
});

test('steps that all ended stay closed when the work is over', async () => {
  const dm = await open(withMiddle(step(3, '搜尋網路')));
  expect(dm.summary('tsk_1')).toBe('3 個步驟');
  expect(dm.isOpen('tsk_1')).toBe(false);
});

const offline = () => Promise.reject(new Error('FAKE: offline'));

test('when the newest turn cannot be read, the turns before it still are', async () => {
  const server: Server = { works: [{ id: 'tsk_1', status: 'waiting_quota' }, { id: 'tsk_2', status: 'running' }], events: {} };
  server.answer = task => task === 'tsk_2' ? offline() : Promise.resolve({ items: [step(1, '讀取檔案')], has_more: false });
  const dm = await open(server);
  expect(dm.asked).toEqual([['tsk_2', 0], ['tsk_1', 0]]);
  expect(dm.group('tsk_2')?.textContent).toContain('步驟暫時讀不到。');
  expect(dm.rows('tsk_1')).toEqual(['✓讀取檔案結束']);
});

/** The newest turn had one step, and the reading after its next change failed. */
async function openThenOffline() {
  const server: Server = { works: [{ id: 'tsk_1', status: 'running' }], events: { tsk_1: [step(1, '讀取檔案', 'running')] } };
  const dm = await open(server);
  server.answer = offline;
  server.works = [{ id: 'tsk_1', status: 'awaiting_approval' }];
  await dm.show();
  expect(dm.group('tsk_1')?.textContent).toContain('步驟暫時讀不到。');
  return { server, dm };
}

test('the steps that were there stay when they cannot be read again', async () => {
  const { dm } = await openThenOffline();
  expect(dm.rows('tsk_1')).toEqual(['◌讀取檔案進行中']);
});

test('「重試」 reads the steps again, keeps the focus meanwhile, and goes once they are there', async () => {
  const { server, dm } = await openThenOffline();
  let give: (found: Page) => void = () => { throw new Error('nobody reads yet'); };
  server.answer = () => new Promise(resolve => { give = resolve; });
  const before = dm.asked.length;
  await dm.press('tsk_1', '重試');
  expect(dm.asked).toHaveLength(before + 1);
  expect(page.activeElement.textContent).toBe('重試');
  expect(page.activeElement.getAttribute('aria-disabled')).toBe('true');
  // A second press while it reads asks for nothing more.
  await dm.press('tsk_1', '重試');
  expect(dm.asked).toHaveLength(before + 1);
  give({ items: [step(1, '讀取檔案', 'failed')], has_more: false });
  await dm.answered();
  expect(dm.rows('tsk_1')).toEqual(['✕讀取檔案失敗']);
  expect(dm.group('tsk_1')?.textContent).not.toContain('重試');
});

test('a conversation that was left reads no further', async () => {
  let give: (found: Page) => void = () => { throw new Error('nobody reads yet'); };
  const dm = await open({
    works: [{ id: 'tsk_1', status: 'waiting_quota' }, { id: 'tsk_2', status: 'running' }], events: {},
    answer: () => new Promise(resolve => { give = resolve; }),
  });
  await dm.leave();
  give({ items: [step(1, '讀取檔案')], has_more: true });
  await dm.answered();
  expect(dm.asked).toEqual([['tsk_2', 0]]);
});

/** A turn that waits for an approval, with this card of it. */
const waits = (item: Step, approvals: Approval[]): Server => ({
  works: [{ id: 'tsk_1', status: 'awaiting_approval' }], events: { tsk_1: [item] }, approvals,
});
/** The names of the buttons among the steps. */
const among = (group: FakeElement | null) => group?.all(node => node.tagName === 'BUTTON').map(node => node.textContent);

test('「看核准卡」 puts the focus on the card and decides nothing; the steps have no other button', async () => {
  const dm = await open(waits(waiting(1, '寄出郵件'), [card('tsk_1')]));
  expect(among(dm.group('tsk_1'))).toEqual(['看核准卡']);
  await dm.press('tsk_1', '看核准卡');
  expect(page.activeElement.getAttribute('data-card')).toBe('apr_1');
  expect(dm.decideApproval).not.toHaveBeenCalled();
});

test('a press on the card right after 「看核准卡」 answers nothing; half a second later it does', async () => {
  const dm = await open(waits(waiting(1, '寄出郵件'), [card('tsk_1')]));
  const pressAt = async (text: string, timeStamp: number) => {
    act(() => { button(dm.turn('tsk_1'), text).send('click', { timeStamp }); });
    await dm.answered();
  };
  const before = performance.now();
  await dm.press('tsk_1', '看核准卡');
  const after = performance.now();
  for (const text of ['核准這一次', '保留草稿', '拒絕']) await pressAt(text, before + 499);
  expect(dm.decideApproval).not.toHaveBeenCalled();
  await pressAt('核准這一次', after + 500);
  expect(dm.decideApproval).toHaveBeenCalledTimes(1);
});

test('a press on 「這次對話、這個工具都允許」 right after 「看核准卡」 allows nothing; half a second later it does', async () => {
  desktop.here = true;
  resetDesktopReady();
  setSigner({ tenant_id: 'tnt_x', user_id: 'usr_me' });
  try {
    const dm = await open(waits(waiting(1, '寄出郵件'), [{ ...card('tsk_1'), allow_tool_bridge_id: 'brg_1' }]));
    const pressAt = async (timeStamp: number) => {
      const allow = button(dm.turn('tsk_1'), '這次對話、這個工具都允許');
      Object.assign(allow, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) });
      act(() => { allow.send('click', { timeStamp, detail: 1, clientX: 5, clientY: 5 } as never); });
      await dm.answered();
    };
    const before = performance.now();
    await dm.press('tsk_1', '看核准卡');
    const after = performance.now();
    await pressAt(before + 499);
    expect(dm.decideApproval).not.toHaveBeenCalled();
    await pressAt(after + 500);
    expect(dm.decideApproval).toHaveBeenCalledExactlyOnceWith('apr_1', 'approve', 'P'.repeat(86), 'conversation_tool');
  } finally {
    setSigner(undefined);
    resetDesktopReady();
    desktop.here = false;
  }
});

test('no way to a card that is not in the turn, and none when the step names no card', async () => {
  const away = await open(waits(waiting(1, '寄出郵件'), []));
  expect(away.rows('tsk_1')).toEqual(['⏸寄出郵件等你核准']);
  expect(among(away.group('tsk_1'))).toEqual([]);
  act(() => { close(); });
  const dm = await open(waits(step(1, '寄出郵件', 'waiting', { waiting_for: 'approval' }), [card('tsk_1')]));
  expect(dm.rows('tsk_1')).toEqual(['⏸寄出郵件等你核准']);
  expect(among(dm.group('tsk_1'))).toEqual([]);
});

test('no way to a card that no longer waits', async () => {
  const dm = await open(waits(waiting(1, '寄出郵件'), [card('tsk_1', 'kept')]));
  expect(dm.rows('tsk_1')).toEqual(['⏸寄出郵件等你核准']);
  expect(among(dm.group('tsk_1'))).toEqual([]);
});

test('work whose output was removed is not read, neither the newest nor an older one', async () => {
  const dm = await open({
    works: [{ id: 'tsk_1', status: 'waiting_quota', removed: true }, { id: 'tsk_2', status: 'succeeded', removed: true }],
    events: { tsk_1: [step(1, '讀取檔案')], tsk_2: [step(1, '讀取檔案')] },
  });
  await dm.reconnect();
  expect(dm.asked).toEqual([]);
});

test('work whose output was removed has no way to its steps', async () => {
  const dm = await open({ works: [{ id: 'tsk_1', status: 'succeeded', removed: true }, { id: 'tsk_2', status: 'succeeded' }], events: {} });
  expect(dm.turn('tsk_1').textContent).toContain(messageRemovedLabel);
  expect(dm.group('tsk_1')).toBeNull();
});

test('work whose output is removed while it waits to be read is not read any more', async () => {
  let give: (found: Page) => void = () => { throw new Error('nobody reads yet'); };
  const server: Server = {
    works: [{ id: 'tsk_1', status: 'waiting_quota' }, { id: 'tsk_2', status: 'running' }], events: {},
    answer: () => new Promise(resolve => { give = resolve; }),
  };
  const dm = await open(server);
  expect(dm.asked).toEqual([['tsk_2', 0]]);
  server.works = [{ id: 'tsk_1', status: 'waiting_quota', removed: true }, { id: 'tsk_2', status: 'running' }];
  await dm.show();
  give({ items: [], has_more: false });
  await dm.answered();
  expect(dm.asked).toEqual([['tsk_2', 0]]);
});

test('no further page is read of work whose output was removed meanwhile', async () => {
  let give: (found: Page) => void = () => { throw new Error('nobody reads yet'); };
  const server: Server = { works: [{ id: 'tsk_1', status: 'running' }], events: {}, answer: () => new Promise(resolve => { give = resolve; }) };
  const dm = await open(server);
  server.works = [{ id: 'tsk_1', status: 'running', removed: true }];
  await dm.show();
  give({ items: [step(1, '讀取檔案')], has_more: true });
  await dm.answered();
  expect(dm.asked).toEqual([['tsk_1', 0]]);
});

test('a step that never said how it ended is no longer going on once the work is over', async () => {
  const server: Server = { works: [{ id: 'tsk_1', status: 'succeeded' }], events: { tsk_1: [step(1, '讀取檔案', 'running')] } };
  const dm = await open(server);
  expect(dm.rows('tsk_1')).toEqual(['·讀取檔案']);
  server.works = [{ id: 'tsk_1', status: 'failed' }];
  await dm.show();
  expect(dm.rows('tsk_1')).toEqual(['■讀取檔案被中斷']);
});

test('failed work with steps says that their record is still above', async () => {
  const dm = await open({ works: [{ id: 'tsk_1', status: 'failed' }], events: { tsk_1: [step(1, '讀取檔案', 'failed')] } });
  expect(dm.turn('tsk_1').textContent).toContain('沒有完成：執行失敗。上面的步驟紀錄還在。');
});

test('failed work without steps promises no record', async () => {
  const dm = await open({ works: [{ id: 'tsk_1', status: 'failed' }], events: {} });
  expect(dm.turn('tsk_1').textContent).toContain('沒有完成：執行失敗。');
  expect(dm.turn('tsk_1').textContent).not.toContain('步驟紀錄');
});
