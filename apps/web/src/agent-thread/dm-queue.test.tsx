import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Channel } from '@brain-ripple/contracts/chat';
import { dmRefusalMessages } from '@brain-ripple/contracts/dm';
import type { Attachment, DmLimits, DmSend, DmThreadMessage } from '@brain-ripple/contracts/dm';
import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';

import type { Agent, AgentsApi, AgentTask, StaffMessage } from '../agents-api.ts';
import { ApiFailure, sentDifferentlyText } from '../api.ts';
import { draftStore } from '../mentions.tsx';
import { createMockS5a } from '../mock-s5a.ts';
import type { AgentsState } from '../use-agents.ts';
import { AgentDm } from './agent-dm.tsx';
import type { DmApi } from './dm-api.ts';
import { readQueue } from './dm-queue.ts';
import { button, installFakeDom, press } from './fake-dom.ts';
import type { FakeElement } from './fake-dom.ts';

// The message box is an editor that needs a real browser; its text is written where the editor keeps it.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
// A menu looks whether a press was on one of its buttons, to close itself. Here the menus just stay as they are.
Object.assign(globalThis, { Element: class { readonly never = true; } });
const { createRoot } = await import('react-dom/client');

const me = 'usr_me';
const agent = {
  id: 'agt_helper', name: '小幫手', kind: 'personal', my_use: 'approve', runtime: 'bridge', position: 'inner', owner_id: 'usr_other',
  capability: { summary: '本機測試', skills: [], examples: [] },
} as unknown as Agent;
const textKey = 'agent:' + agent.id;
const boxKey = 'agent-settings:' + agent.id;
const queueKey = 'agent-queue:' + agent.id;
const channel = (id: string, name: string) => ({ id, name, data_level: 'internal', my_role: 'member', archived: false }) as unknown as Channel;

// What the page says.
const held = '不會自動送出';
const automatic = '自動判斷權限';
const filesNote = '附檔沒有帶回來，請重新附上再送出。';
const skillNote = '技能沒有帶回來，請用 /skill 重新指定。';
const unknownNote = '讀不到原本的設定和附檔，請確認後再送出。';
const dataNote = '現在不能用原本的資料等級，請重新選再送出。';
const restartedNote = '之後開過新對話，這則會接到新的那段，請確認後再送出。';
const unsureNote = '之後可能開過新對話，這則會接到最新的那段，請確認後再送出。';
const unstartedNote = '這則原本要接著前面那則「新對話」問，但那則沒有先送出。直接送不會開新對話，請確認後再送出。';
const noChannel = '讀不到背景頻道，這則沒有送出。請移除背景或換一個頻道。';
const unavailable = '原本選的設定現在不能用，請重新選再送出。';

const offline = () => new TypeError('Failed to fetch');
/** The server has the number of this message with something else in it. */
const different = () => new ApiFailure(409, { 409: sentDifferentlyText }, 'SENT_DIFFERENTLY');
const refusedLevel = () => new ApiFailure(400, { 400: dmRefusalMessages.data_level_too_high });

/** A message as the server gets it. */
const request = (body: string, extra: Omit<Partial<DmSend>, 'body'> = {}) => ({ body, attachment_ids: [], conversation: 'continue', ...extra });
const background = (id: string) => ({ message_ids: [], source_ids: [], channel_id: id });

/** Does it, and lets everything it started run. */
const run = (action: () => void) => act(async () => {
  action();
  await new Promise(resolve => { setTimeout(resolve, 10); });
});

let unmount = () => { /* set by open */ };
beforeEach(() => { draftStore.clear(); });
afterEach(() => { act(() => { unmount(); }); });

interface Said { message: DmThreadMessage; task: AgentTask }
type Given = Partial<AgentTask> & { attachments?: Attachment[] };

/** One person's conversation with one Agent: the server (FAKE data, nothing leaves the test) and the page. */
function workspace() {
  act(() => { unmount(); });
  unmount = () => { /* set by open */ };
  draftStore.clear();
  let serial = 0;
  const next = () => String(serial += 1);
  const stamp = () => new Date(Date.UTC(2026, 11, 1, 0, 0, serial += 1)).toISOString();

  const limits: DmLimits = { mode: 'assign', my_use: 'approve', action_level: 'A1', max_data_level: 'confidential', data_level: 'internal', can_raise: false };
  const server = {
    limits, messages: [] as DmThreadMessage[], tasks: new Map<string, AgentTask>(),
    /** How many messages one read of the conversation gives. */
    page: 50,
    threadFails: undefined as Error | undefined,
    /** Tasks that cannot be read; undefined: the answer never comes. */
    taskFails: new Map<string, Error | undefined>(),
    upload: 'ready' as 'ready' | 'rejected' | 'pending',
  };
  const requests: DmSend[] = [];
  /** What each request was sent as: a message with its number, or another attempt at a task. */
  const numbers: { key: string | undefined; again: string | undefined }[] = [];
  const answers: (() => Promise<void>)[] = [];
  const skillReads: (() => Promise<void>)[] = [];
  // What the page knows stays when the conversation is closed, as in the app.
  let staff: StaffMessage[] = [];
  let tasks = new Map<string, AgentTask>();
  let channels = [channel('chn_plan', '企劃'), channel('chn_ops', '維運')];
  let resync = 0;
  let box: FakeElement = page.createElement('div');
  let render = () => { /* set by open */ };

  function accept(input: DmSend, { attachments = [], ...changes }: Given = {}): Said {
    const at = stamp();
    const taskId = 'tsk_' + next();
    const requestId = 'req_' + next();
    const action = input.advanced?.action_level ?? server.limits.action_level;
    const context = input.advanced?.context;
    const message: DmThreadMessage = {
      id: 'stm_' + next(), owner_id: me, agent_id: agent.id, role: 'user', body: input.body, task_id: taskId, approval_id: null,
      request_id: requestId, created_at: at, attachments, ...(input.conversation === 'new' && { context_start: true }),
    };
    const task: AgentTask = {
      id: taskId, tenant_id: 'tnt_demo', request_id: requestId, agent_id: agent.id, status: 'queued', summary: null, result: null,
      error_kind: null, error_message: null, run_record_id: null, created_at: at, updated_at: at,
      executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
      action_ceiling: action, message_id: message.id, progress: null,
      action_level_chosen: input.advanced?.action_level !== undefined, skill_id: input.skill_id ?? null,
      handoff: {
        version: 1, id: 'hnd_' + next(), tenant_id: 'tnt_demo', origin_user_id: me, hop: 1, to_agent_id: agent.id,
        chain: [{ kind: 'user', id: me }, { kind: 'agent', id: agent.id }], action_level: action,
        data_level: input.advanced?.data_level ?? 'internal',
        task: { title: input.body, instructions: input.body, expected_output: '' },
        context: { ...context, message_ids: context?.message_ids ?? [], source_ids: context?.source_ids ?? [] },
        entry: { kind: 'agent_dm', agent_id: agent.id }, parent_task_id: null, request_id: requestId, created_at: at,
      },
      ...changes,
    };
    server.messages.push(message);
    server.tasks.set(taskId, task);
    return { message, task };
  }

  const addStaff = (said: StaffMessage) => { staff = [...staff.filter(item => item.id !== said.id), said]; render(); };
  const remember = (task: AgentTask) => { tasks = new Map(tasks).set(task.id, task); render(); };
  function change(id: string, status: AgentTask['status']): AgentTask {
    const task = server.tasks.get(id);
    if (!task) throw new Error('no such task: ' + id);
    const changed: AgentTask = { ...task, status, updated_at: stamp() };
    server.tasks.set(id, changed);
    if (tasks.has(id)) remember(changed);
    return changed;
  }
  const dm = {
    limits: () => Promise.resolve(server.limits),
    thread: () => server.threadFails ? Promise.reject(server.threadFails)
      : Promise.resolve({ items: server.messages.slice(-server.page), has_more: server.messages.length > server.page }),
    send: async (_agentId: string, { client_key, retry_of, ...input }: DmSend) => {
      requests.push(input);
      numbers.push({ key: client_key, again: retry_of });
      await answers.shift()?.();
      return accept(input);
    },
    upload: (_agentId: string, file: File) => {
      if (server.upload === 'pending') return new Promise(() => { /* never */ });
      const ready = server.upload === 'ready';
      return Promise.resolve({
        id: 'att_' + next(), owner_id: me, agent_id: agent.id, name: file.name, mime_type: 'text/plain', size: 1, data_level: 'internal',
        status: ready ? 'ready' : 'rejected', rejection: ready ? null : 'type', task_id: null, created_at: stamp(),
      });
    },
    events: () => Promise.resolve({ items: [], has_more: false }),
    skills: async () => {
      await skillReads.shift()?.();
      return [{ id: 'skl_report', name: '週報' }];
    },
    listen: () => () => { /* nothing to stop */ },
  } as unknown as DmApi;
  const api = {
    dm,
    task: (id: string) => {
      if (server.taskFails.has(id)) {
        const problem = server.taskFails.get(id);
        return problem ? Promise.reject(problem) : new Promise(() => { /* never */ });
      }
      const task = server.tasks.get(id);
      return task ? Promise.resolve(task) : Promise.reject(new ApiFailure(404));
    },
    cancelTask: (id: string) => Promise.resolve(change(id, 'cancelled')),
  } as unknown as AgentsApi;
  const report = vi.fn();
  const settle = vi.fn();

  const find = (inside: FakeElement, pick: (node: FakeElement) => boolean): FakeElement => {
    const [found] = inside.all(pick);
    if (!found) throw new Error('not on the page: ' + inside.textContent);
    return found;
  };
  const form = () => find(box, node => node.getAttribute('aria-label') === '私訊 Agent');
  const field = (label: string) => find(find(form(), node => node.tagName === 'LABEL' && node.textContent.startsWith(label)), node => node.tagName === 'SELECT');
  const listed = () => box.all(node => node.getAttribute('aria-label') === '排入的指示').flatMap(list => list.all(node => node.tagName === 'LI'));
  const texts = (nodes: FakeElement[]) => nodes.map(node => node.textContent);
  const submitButton = () => find(form(), node => node.tagName === 'BUTTON' && node.type === 'submit');

  const gate = (calls: (() => Promise<void>)[]) => {
    let pass: () => void = () => { /* set below */ };
    let fail: (problem: Error) => void = () => { /* set below */ };
    const open = new Promise<void>((resolve, reject) => { pass = resolve; fail = reject; });
    calls.push(() => open);
    return { pass: () => run(() => { pass(); }), fail: (problem: Error) => run(() => { fail(problem); }) };
  };

  const w = {
    server, requests, numbers, accept,
    open: () => run(() => {
      box = page.createElement('div');
      page.body.appendChild(box);
      const here = box;
      const root = createRoot(here as unknown as Element);
      render = () => {
        const agents = {
          agents: [agent], agentMap: new Map([[agent.id, agent]]), tasks, openTasks: [], staff, approvals: [], loaded: true, resync,
          addStaff, remember, settle, report, reloadAgents: settle, api,
        } as unknown as AgentsState;
        root.render(<AgentDm agents={agents} agent={agent} channels={channels} me={me} subscribe={() => () => undefined} />);
      };
      unmount = () => {
        render = () => { /* closed */ };
        unmount = () => { /* closed */ };
        root.unmount();
        page.body.removeChild(here);
      };
      render();
    }),
    close: () => run(() => { unmount(); }),
    /** The connection was lost and is back: the page reads again. */
    reconnect: () => run(() => { resync += 1; render(); }),
    /** A live event with a message sent from another window. It does not say its attachments or whether it starts a conversation. */
    arrives: ({ message, task }: Said) => run(() => {
      addStaff(Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'attachments' && key !== 'context_start')) as unknown as StaffMessage);
      remember(task);
    }),
    /** The same, when the page cannot read the conversation then: what the event leaves out stays unknown. */
    arrivesUnread: async (said: Said) => {
      server.threadFails = offline();
      await w.arrives(said);
      server.threadFails = undefined;
    },
    /** The newest task, or this one, ends. */
    finish: (id = [...server.tasks.keys()].at(-1) ?? '', status: AgentTask['status'] = 'succeeded') => run(() => { change(id, status); }),
    /** The page does not know this task any more. */
    forget: (id: string) => run(() => { tasks = new Map([...tasks].filter(([key]) => key !== id)); render(); }),
    /** What this person may choose changed on the server. */
    allow: (change: Partial<DmLimits>) => run(() => { server.limits = { ...server.limits, ...change }; }),
    leaveChannel: (id: string) => run(() => { channels = channels.filter(item => item.id !== id); render(); }),
    /** The next message is refused. */
    refuse: (problem: Error) => { answers.push(() => Promise.reject(problem)); },
    /** The next message stays on its way until it passes or fails. */
    hold: () => gate(answers),
    /** The same for the next read of the skills. */
    holdSkills: () => gate(skillReads),

    write: (text: string) => run(() => { draftStore.set(textKey, text); }),
    choose: async (chosen: { action?: ActionLevel; data?: DataLevel; channel?: string; fresh?: true }) => {
      const pick = (label: string, value: string) => run(() => {
        const select = field(label);
        select.value = value;
        select.send('change');
      });
      if (chosen.action) await pick('動作上限', chosen.action);
      if (chosen.data) await pick('資料等級', chosen.data);
      if (chosen.channel) await pick('背景頻道', chosen.channel);
      if (chosen.fresh) await run(() => { press(button(form(), '＋ 新對話')); });
    },
    attach: (name: string) => run(() => {
      const input = find(form(), node => node.getAttribute('aria-label') === '選擇附檔');
      Object.assign(input, { files: [new File(['x'], name, { type: 'text/plain' })] });
      input.send('change');
    }),
    /** 送出, or 排入 while the Agent works. */
    press: () => run(() => { press(submitButton()); }),
    submit: async (text: string) => { await w.write(text); await w.press(); },
    stop: () => run(() => { press(button(form(), '停止')); }),
    removeBackground: () => run(() => { press(find(form(), node => node.getAttribute('aria-label') === '移除背景')); }),
    /** A button under one of the messages: 重試, 重新執行 or 複製原指示. */
    turn: ({ task }: Said, name: string) => run(() => { press(button(find(box, node => node.getAttribute('data-task') === task.id), name)); }),
    /** The same button twice, before the page could show the first press. */
    turnTwice: ({ task }: Said, name: string) => run(() => {
      const target = button(find(box, node => node.getAttribute('data-task') === task.id), name);
      target.send('click');
      target.send('click');
    }),

    /** The message box as the person sees it. */
    box: () => ({
      text: draftStore.get(textKey),
      levels: find(find(form(), node => node.tagName === 'BUTTON' && node.getAttribute('title') === automatic), node => node.tagName === 'SPAN').textContent,
      chips: form().querySelectorAll('.composer-chip').map(chip => find(chip, node => node.tagName === 'SPAN').textContent),
      files: form().all(node => node.getAttribute('aria-label') === '附檔').flatMap(list => texts(list.all(node => node.tagName === 'SPAN'))),
      notes: texts(form().all(node => node.tagName === 'P' && node.getAttribute('role') === 'status')),
    }),
    /** The list of what is queued: for each item its text, then the lines under it. */
    queued: () => listed().map(item => {
      const words = find(item, node => node.tagName === 'SPAN');
      return [words.firstChild?.textContent ?? '', ...texts(words.all(node => node.tagName === 'SMALL'))];
    }),
    queueButton: (text: string, name: string) => {
      const item = listed().find(row => row.textContent.startsWith(text));
      if (!item) throw new Error('not in the list: ' + text);
      return button(item, name);
    },
    edit: (text: string) => run(() => { press(w.queueButton(text, '編輯')); }),
    remove: (text: string) => run(() => { press(w.queueButton(text, '移除')); }),
    /** What the page says above the conversation. */
    said: () => box.querySelectorAll('.chat-notes').flatMap(notes => texts(notes.all(node => node.tagName === 'P'))),
    text: () => box.textContent,
    sent: () => requests.map(item => item.body),
    /** The numbers of what is in the list. */
    listedNumbers: () => readQueue(draftStore.get(queueKey)).map(item => item.number?.key),
  };
  return w;
}

const emptyBox = { text: '', levels: automatic, chips: [], files: [], notes: [] };

/** The conversation is open and the Agent works on one message. */
async function working() {
  const w = workspace();
  const first = w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  return { w, first };
}
/** The conversation is open; one message was sent like this, and its work ended like that. */
async function ended(input: DmSend, given: Given = {}) {
  const w = workspace();
  const said = w.accept(input, { status: 'failed', ...given });
  await w.open();
  return { w, said };
}

// ---- Queued and sent ----

test('an action limit chosen for a queued message goes out with it', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('只回答就好');
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['只回答就好', '動作上限 A0 只回答']]);
  await w.finish();
  expect(w.requests).toEqual([request('只回答就好', { advanced: { action_level: 'A0' } })]);
  expect(w.queued()).toEqual([]);
});

test('a data level chosen for a queued message goes out with it', async () => {
  const { w } = await working();
  await w.choose({ data: 'public' });
  await w.submit('只用公開資料');
  expect(w.queued()).toEqual([['只用公開資料', '資料等級 公開']]);
  await w.finish();
  expect(w.requests).toEqual([request('只用公開資料', { advanced: { data_level: 'public' } })]);
});

test('a queued message without a choice goes out without levels: the automatic ones are not written into it', async () => {
  const { w } = await working();
  await w.submit('照平常做');
  await w.finish();
  expect(w.requests).toStrictEqual([request('照平常做')]);
});

test('queued messages that differ only in the data level, or only in the background, go out one by one in their order', async () => {
  for (const [chosen, advanced] of [
    [{ data: 'public' }, { data_level: 'public' }],
    [{ channel: 'chn_plan' }, { context: background('chn_plan') }],
  ] as const) {
    const { w } = await working();
    await w.choose(chosen);
    await w.submit('第一則');
    await w.submit('第二則');
    await w.finish();
    expect(w.requests).toEqual([request('第一則', { advanced })]);
    await w.finish();
    expect(w.requests).toEqual([request('第一則', { advanced }), request('第二則')]);
  }
});

test('a message without a limit and one with the automatic limit chosen by hand are not joined', async () => {
  const { w } = await working();
  await w.submit('沒有選');
  await w.choose({ action: 'A1' });
  await w.submit('自己選的');
  await w.finish();
  await w.finish();
  expect(w.requests).toStrictEqual([request('沒有選'), request('自己選的', { advanced: { action_level: 'A1' } })]);
});

test('messages with the same settings that are not next to each other keep their place', async () => {
  const { w } = await working();
  for (const [text, action] of [['一', 'A0'], ['二', 'A1'], ['三', 'A0']] as const) {
    await w.choose({ action });
    await w.submit(text);
  }
  for (let ends = 0; ends < 3; ends += 1) await w.finish();
  expect(w.requests).toEqual([
    request('一', { advanced: { action_level: 'A0' } }), request('二', { advanced: { action_level: 'A1' } }),
    request('三', { advanced: { action_level: 'A0' } }),
  ]);
});

test('neighbours with the same settings go out as one message, in their order', async () => {
  const { w } = await working();
  for (const text of ['先看這個', '再看那個']) {
    await w.choose({ action: 'A0' });
    await w.submit(text);
  }
  await w.finish();
  expect(w.requests).toEqual([request('先看這個\n再看那個', { advanced: { action_level: 'A0' } })]);
  expect(w.queued()).toEqual([]);
});

test('the second group waits until the work of the first one has ended', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('第一組');
  await w.submit('第二組');
  await w.finish();
  expect(w.sent()).toEqual(['第一組']);
  expect(w.queued()).toEqual([['第二組']]);
  await w.finish();
  expect(w.sent()).toEqual(['第一組', '第二組']);
});

test('after the first group went out the second waits for that work: it stays when that was stopped, whatever else is done', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('第一組');
  await w.submit('第二組');
  await w.finish();
  const group = [...w.server.tasks.keys()].at(-1);
  await w.write('打到一半');
  await w.close();
  await w.finish(group, 'stopped');
  await w.arrives(w.accept({ body: '別的事' }, { status: 'succeeded' }));
  await w.open();
  expect(w.sent()).toEqual(['第一組']);
  expect(w.queued()).toEqual([['第二組', held]]);
});

test('the queue also waits while other work of the conversation runs', async () => {
  const { w, first } = await working();
  await w.submit('等一下再做');
  const other = w.accept({ body: '另一個視窗問的' }, { status: 'running' });
  await w.arrives(other);
  await w.finish(first.task.id);
  expect(w.requests).toEqual([]);
  await w.finish(other.task.id);
  expect(w.sent()).toEqual(['等一下再做']);
});

test('the queue also waits while it is not known how the newest work goes', async () => {
  const { w, first } = await working();
  await w.submit('等一下再做');
  const other = w.accept({ body: '另一個視窗問的' }, { status: 'succeeded' });
  w.server.taskFails.set(other.task.id, undefined);
  await w.arrives(other);
  await w.forget(other.task.id);
  await w.finish(first.task.id);
  expect(w.requests).toEqual([]);
  w.server.taskFails.clear();
  await w.reconnect();
  expect(w.sent()).toEqual(['等一下再做']);
});

test('work that is not read yet, or cannot be read just now, keeps the queue waiting until it is read as done', async () => {
  for (const problem of [undefined, new ApiFailure(500), offline()]) {
    const { w, first } = await working();
    await w.submit('等它做完');
    await w.close();
    await w.forget(first.task.id);
    await w.finish(first.task.id);
    // Not the newest any more: only what the item waits for holds it back.
    await w.arrives(w.accept({ body: '別的事' }, { status: 'succeeded' }));
    w.server.taskFails.set(first.task.id, problem);
    await w.open();
    expect(w.requests).toEqual([]);
    expect(w.queued()).toEqual([['等它做完']]);
    w.server.taskFails.clear();
    await w.reconnect();
    expect(w.sent()).toEqual(['等它做完']);
  }
});

test('work the server says is not there, or not for this person, holds the queue', async () => {
  for (const status of [404, 403]) {
    const { w, first } = await working();
    await w.submit('等它做完');
    await w.close();
    await w.forget(first.task.id);
    await w.arrives(w.accept({ body: '別的事' }, { status: 'succeeded' }));
    w.server.taskFails.set(first.task.id, new ApiFailure(status));
    await w.open();
    expect(w.queued(), String(status)).toEqual([['等它做完', held]]);
    expect(w.requests).toEqual([]);
  }
});

test('messages that would be too long together go out one by one', async () => {
  const { w } = await working();
  const texts = ['甲'.repeat(4000), '乙'.repeat(4000)];
  for (const text of texts) await w.submit(text);
  await w.finish();
  await w.finish();
  expect(w.sent()).toEqual(texts);
});

test('a queued message on its way can be neither edited nor removed', async () => {
  const { w } = await working();
  await w.submit('正在送');
  const way = w.hold();
  await w.finish();
  expect(w.sent()).toEqual(['正在送']);
  expect([w.queueButton('正在送', '編輯').disabled, w.queueButton('正在送', '移除').disabled]).toEqual([true, true]);
  await way.pass();
  expect(w.queued()).toEqual([]);
});

test('what is chosen in the menu later does not change a queued message', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('只回答就好');
  await w.choose({ action: 'A1' });
  await w.finish();
  expect(w.requests).toEqual([request('只回答就好', { advanced: { action_level: 'A0' } })]);
});

test('queueing a message empties the box: levels, background, new conversation and attachments are not left for the next one', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0', data: 'public', channel: 'chn_plan', fresh: true });
  await w.attach('說明.txt');
  expect(w.box()).toMatchObject({
    levels: '資料最高到公開、動作最高到 A0 只回答', chips: ['下一則不帶前面的對話', '背景頻道：# 企劃'], files: ['說明.txt'],
  });
  await w.submit('全部都選了');
  expect(w.queued()).toEqual([['全部都選了', '動作上限 A0 只回答 · 資料等級 公開 · 背景頻道 # 企劃 · 新對話 · 附檔 1 個']]);
  expect(w.box()).toEqual(emptyBox);
});

test('a limit chosen by hand is sent even when it is the automatic one', async () => {
  const { w } = await working();
  await w.choose({ action: 'A1' });
  await w.submit('就用這個');
  await w.finish();
  expect(w.requests).toEqual([request('就用這個', { advanced: { action_level: 'A1' } })]);
});

test('a message is not queued while its attachment is still on its way', async () => {
  const { w } = await working();
  w.server.upload = 'pending';
  await w.attach('說明.txt');
  await w.submit('看附檔');
  expect(w.queued()).toEqual([]);
  expect(w.box()).toMatchObject({ text: '看附檔', files: ['說明.txt'] });
  expect(w.said()).toEqual(['附檔還在上傳，傳完再按「排入」。']);
});

test('a message is not queued with an attachment that was refused', async () => {
  const { w } = await working();
  w.server.upload = 'rejected';
  await w.attach('說明.txt');
  await w.submit('看附檔');
  expect(w.queued()).toEqual([]);
  expect(w.box()).toMatchObject({ text: '看附檔', files: ['說明.txt'] });
  expect(w.said()).toEqual(['有附檔不能附，請移除後再排入。']);
});

test('a queued message with an attachment goes out alone, with the attachment', async () => {
  const { w } = await working();
  await w.submit('一');
  await w.attach('說明.txt');
  await w.submit('二');
  await w.submit('三');
  for (let ends = 0; ends < 3; ends += 1) await w.finish();
  expect(w.sent()).toEqual(['一', '二', '三']);
  expect(w.requests.map(item => item.attachment_ids?.length)).toEqual([0, 1, 0]);
});

test('a queued message with a skill goes out alone, with the skill', async () => {
  const { w } = await working();
  await w.submit('一');
  const way = w.hold();
  await w.finish();
  await w.submit('/skill 週報 二');
  await w.submit('三');
  await way.pass();
  await w.finish();
  await w.finish();
  expect(w.requests).toStrictEqual([request('一'), request('二', { skill_id: 'skl_report' }), request('三')]);
});

test('a queued message that starts a new conversation goes out alone', async () => {
  const { w } = await working();
  await w.submit('一');
  await w.choose({ fresh: true });
  await w.submit('二');
  await w.submit('三');
  for (let ends = 0; ends < 3; ends += 1) await w.finish();
  expect(w.requests).toEqual([request('一'), request('二', { conversation: 'new' }), request('三')]);
});

test('a queued message whose background channel cannot be read any more is not sent, and says why', async () => {
  const { w } = await working();
  await w.choose({ channel: 'chn_plan' });
  await w.submit('照頻道說的做');
  await w.leaveChannel('chn_plan');
  await w.finish();
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['照頻道說的做', '背景頻道：看不到的頻道', held, noChannel]]);
});

test('what was queued after a message without its background stays too, also when that message is removed', async () => {
  const { w } = await working();
  await w.choose({ channel: 'chn_plan' });
  await w.submit('照頻道說的做');
  await w.submit('做完再整理');
  await w.leaveChannel('chn_plan');
  await w.finish();
  expect(w.requests).toEqual([]);
  expect(w.queued().map(lines => lines.includes(held))).toEqual([true, true]);
  await w.remove('照頻道說的做');
  expect(w.queued()).toEqual([['做完再整理', held]]);
  expect(w.requests).toEqual([]);
});

test('a message that stays in the list neither blocks a new one with the same settings nor joins it', async () => {
  const { w } = await working();
  await w.submit('停住的');
  await w.write('打到一半');
  await w.stop();
  expect(w.queued()).toEqual([['停住的', held]]);
  await w.submit('直接送的');
  await w.submit('新排的');
  await w.finish();
  await w.finish();
  expect(w.sent()).toEqual(['直接送的', '新排的']);
  expect(w.queued()).toEqual([['停住的', held]]);
});

test('a queued message goes on with its conversation only: when a new one was started meanwhile it stays, and says so', async () => {
  const { w, first } = await working();
  await w.submit('接著問');
  await w.arrives(w.accept({ body: '另一個視窗開的', conversation: 'new' }, { status: 'succeeded' }));
  await w.finish(first.task.id);
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['接著問', held, restartedNote]]);
});

test('a new conversation from the queue itself does not hold what was queued after it', async () => {
  const { w } = await working();
  await w.choose({ fresh: true });
  await w.submit('換個話題');
  await w.submit('接著這個話題');
  await w.finish();
  await w.finish();
  expect(w.requests).toEqual([request('換個話題', { conversation: 'new' }), request('接著這個話題')]);
  expect(w.queued()).toEqual([]);
});

test('taking a message that starts a new conversation out of the list keeps everything that goes on with it there, and says why', async () => {
  const { w } = await working();
  await w.choose({ fresh: true });
  await w.submit('換個話題');
  await w.choose({ action: 'A0' });
  await w.submit('接著問一');
  await w.submit('接著問二');
  await w.remove('換個話題');
  expect(w.queued()).toEqual([['接著問一', '動作上限 A0 只回答', held, unstartedNote], ['接著問二', held, unstartedNote]]);
  await w.finish();
  expect(w.requests).toEqual([]);
});

test('editing a message that starts a new conversation keeps everything that goes on with it in the list, and says why', async () => {
  const { w } = await working();
  await w.choose({ fresh: true });
  await w.submit('換個話題');
  await w.choose({ action: 'A0' });
  await w.submit('接著問一');
  await w.submit('接著問二');
  await w.edit('換個話題');
  expect(w.box().text).toBe('換個話題');
  expect(w.queued()).toEqual([['接著問一', '動作上限 A0 只回答', held, unstartedNote], ['接著問二', held, unstartedNote]]);
  await w.finish();
  expect(w.requests).toEqual([]);
});

test('taking out a message that starts a new conversation does not keep the next new conversation, nor what goes on with that one', async () => {
  const { w } = await working();
  await w.choose({ fresh: true });
  await w.submit('第一個話題');
  await w.submit('接著第一個');
  await w.choose({ fresh: true });
  await w.submit('第二個話題');
  await w.submit('接著第二個');
  await w.remove('第一個話題');
  await w.finish();
  await w.finish();
  expect(w.requests).toEqual([request('第二個話題', { conversation: 'new' }), request('接著第二個')]);
  expect(w.queued()).toEqual([['接著第一個', held, unstartedNote]]);
});

test('a message that goes on with a new conversation that could not be sent says so when it is edited, until a new one is chosen', async () => {
  const { w } = await working();
  await w.choose({ fresh: true });
  await w.submit('換個話題');
  await w.submit('接著這個話題');
  w.refuse(new ApiFailure(500));
  await w.finish();
  expect(w.queued()).toEqual([['換個話題', '新對話', held], ['接著這個話題', held]]);
  await w.edit('接著這個話題');
  expect(w.box()).toEqual({ ...emptyBox, text: '接著這個話題', notes: [unstartedNote] });
  await w.choose({ fresh: true });
  expect(w.box().notes).toEqual([]);
});

test('once the new conversation was sent, what goes on with it is sent or edited without a reminder', async () => {
  const { w } = await working();
  await w.choose({ fresh: true });
  await w.submit('換個話題');
  await w.choose({ action: 'A0' });
  await w.submit('接著問一');
  await w.submit('接著問二');
  await w.finish();
  expect(w.queued()).toEqual([['接著問一', '動作上限 A0 只回答'], ['接著問二']]);
  await w.edit('接著問二');
  expect(w.box()).toEqual({ ...emptyBox, text: '接著問二' });
  await w.finish();
  expect(w.requests).toEqual([request('換個話題', { conversation: 'new' }), request('接著問一', { advanced: { action_level: 'A0' } })]);
  expect(w.queued()).toEqual([]);
});

test('a queued message stays when not all messages after it could be read', async () => {
  const { w, first } = await working();
  await w.submit('接著問');
  await w.arrivesUnread(w.accept({ body: '另一個視窗開的', conversation: 'new' }, { status: 'succeeded' }));
  await w.arrivesUnread(w.accept({ body: '另一個視窗接著問' }, { status: 'succeeded' }));
  w.server.page = 1;
  await w.finish(first.task.id);
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['接著問', held, unsureNote]]);
});

// ---- Stopped, failed, or away from the page ----

test('when the first of two groups cannot be sent both stay, and work that ends later sends neither', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('第一組');
  await w.submit('第二組');
  w.refuse(new ApiFailure(500));
  await w.finish();
  expect(w.sent()).toEqual(['第一組']);
  expect(w.queued()).toEqual([['第一組', '動作上限 A0 只回答', held], ['第二組', held]]);
  expect(w.said().join('')).toContain('排入的指示沒有送出，留在清單裡。');
  const other = w.accept({ body: '另一個視窗問的' }, { status: 'running' });
  await w.arrives(other);
  await w.finish(other.task.id);
  expect(w.sent()).toEqual(['第一組']);
});

test('stopping the work keeps queued messages with different settings in the list, and sends none', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('第一組');
  await w.submit('第二組');
  await w.stop();
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['第一組', '動作上限 A0 只回答', held], ['第二組', held]]);
  expect(w.said()).toEqual(['停止前排入的 2 則指示留在清單裡，不會自動送出。已做完的動作不會復原。']);
});

test('work that was stopped while the page was closed sends nothing, also when newer work is done', async () => {
  const { w, first } = await working();
  await w.submit('做完再說');
  await w.close();
  await w.finish(first.task.id, 'stopped');
  await w.arrives(w.accept({ body: '別的事' }, { status: 'succeeded' }));
  await w.open();
  expect(w.requests).toEqual([]);
  expect(w.box()).toMatchObject({ text: '做完再說' });
});

test('one queued message comes back into the free box with its limit when the work is stopped or it cannot be sent', async () => {
  for (const how of ['stopped', 'refused']) {
    const { w } = await working();
    await w.choose({ action: 'A0' });
    await w.submit('只回答就好');
    if (how === 'stopped') await w.stop();
    else {
      w.refuse(new ApiFailure(500));
      await w.finish();
    }
    expect(w.queued(), how).toEqual([]);
    expect(w.box(), how).toEqual({ ...emptyBox, text: '只回答就好', levels: '動作最高到 A0 只回答' });
    await w.press();
    expect(w.requests.at(-1), how).toEqual(request('只回答就好', { advanced: { action_level: 'A0' } }));
  }
});

test('text in the box stays as it is when the work is stopped', async () => {
  const { w } = await working();
  await w.submit('排好的');
  await w.write('打到一半');
  await w.stop();
  expect(w.box().text).toBe('打到一半');
  expect(w.queued()).toEqual([['排好的', held]]);
});

test('a limit chosen in a box without text is not replaced when the work is stopped', async () => {
  const { w } = await working();
  await w.submit('排好的');
  await w.choose({ action: 'A0' });
  await w.stop();
  expect(w.box()).toEqual({ ...emptyBox, levels: '動作最高到 A0 只回答' });
  expect(w.queued()).toEqual([['排好的', held]]);
});

test('an attachment in a box without text is not replaced when the work is stopped', async () => {
  const { w } = await working();
  await w.submit('排好的');
  await w.attach('說明.txt');
  await w.stop();
  expect(w.box()).toEqual({ ...emptyBox, files: ['說明.txt'] });
  expect(w.queued()).toEqual([['排好的', held]]);
});

test('editing a message in the list brings its limit into the menu, and it is sent with it', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('第一組');
  await w.submit('第二組');
  await w.stop();
  await w.edit('第一組');
  expect(w.box()).toEqual({ ...emptyBox, text: '第一組', levels: '動作最高到 A0 只回答' });
  expect(w.queued()).toEqual([['第二組', held]]);
  await w.press();
  expect(w.requests).toEqual([request('第一組', { advanced: { action_level: 'A0' } })]);
});

test('a message in the list cannot be edited while the box has something, and the page says why', async () => {
  const { w } = await working();
  await w.submit('排好的');
  await w.write('打到一半');
  expect(w.queueButton('排好的', '編輯').disabled).toBe(true);
  expect(w.text()).toContain('輸入框還有字、附檔或選好的設定，先送出或清掉。');
  await w.write('');
  expect(w.queueButton('排好的', '編輯').disabled).toBe(false);
  expect(w.text()).not.toContain('先送出或清掉');
});

test('a message sent at once that fails after the page was left and opened again comes back with its limit', async () => {
  const w = workspace();
  await w.open();
  await w.choose({ action: 'A0' });
  const way = w.hold();
  await w.submit('只回答就好');
  expect(w.requests).toHaveLength(1);
  expect(w.box()).toEqual(emptyBox);
  await w.close();
  await w.open();
  await way.fail(new ApiFailure(500));
  expect(w.box()).toEqual({ ...emptyBox, text: '只回答就好', levels: '動作最高到 A0 只回答' });
  await w.press();
  expect(w.requests).toEqual([1, 2].map(() => request('只回答就好', { advanced: { action_level: 'A0' } })));
});

test('a message sent at once that fails does not touch what was typed and chosen since; it stays in the list with its limit', async () => {
  const w = workspace();
  await w.open();
  await w.choose({ action: 'A0' });
  const way = w.hold();
  await w.submit('第一則');
  await w.write('新打的字');
  await w.choose({ data: 'public' });
  await way.fail(new ApiFailure(500));
  expect(w.box()).toEqual({ ...emptyBox, text: '新打的字', levels: '資料最高到公開' });
  expect(w.queued()).toEqual([['第一則', '動作上限 A0 只回答', held]]);
  expect(w.said()).toEqual(['剛才那則沒有送出，已放到排入清單。服務暫時無法處理請求，請稍後再試。']);
});

test('a limit chosen while a message is on its way is for the next one', async () => {
  const w = workspace();
  await w.open();
  const way = w.hold();
  await w.submit('第一則');
  await w.choose({ action: 'A0' });
  await way.pass();
  expect(w.box().levels).toBe('動作最高到 A0 只回答');
  await w.finish();
  await w.submit('第二則');
  expect(w.requests).toStrictEqual([request('第一則'), request('第二則', { advanced: { action_level: 'A0' } })]);
});

test('a message that fails after signing out does not come back', async () => {
  const w = workspace();
  await w.open();
  await w.choose({ action: 'A0' });
  const way = w.hold();
  await w.submit('第一則');
  await run(() => { draftStore.clear(); });
  await way.fail(new ApiFailure(500));
  expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['', '', '']);
});

test('a message that fails after signing out does not reach the next person, who is typing', async () => {
  const w = workspace();
  await w.open();
  await w.choose({ action: 'A0' });
  const way = w.hold();
  await w.submit('第一則');
  await run(() => { draftStore.clear(); });
  await w.write('下一個人打的字');
  await way.fail(new ApiFailure(500));
  expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['下一個人打的字', '', '']);
});

test('a queued message that fails after signing out does not come back', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('排好的');
  const way = w.hold();
  await w.finish();
  expect(w.requests).toHaveLength(1);
  await run(() => { draftStore.clear(); });
  await way.fail(new ApiFailure(500));
  expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['', '', '']);
});

test('a queued message that goes out after signing out leaves the list of the next person as it is', async () => {
  const { w } = await working();
  await w.submit('排好的');
  const way = w.hold();
  await w.finish();
  expect(w.sent()).toEqual(['排好的']);
  await run(() => { draftStore.clear(); });
  const own = w.accept({ body: '下一個人的工作' }, { status: 'running' });
  await w.arrives(own);
  await w.submit('下一個人排的');
  await way.pass();
  expect(readQueue(draftStore.get(queueKey)).map(item => [item.typed, item.waits])).toEqual([['下一個人排的', own.task.id]]);
});

test('a skill that is found after signing out is not queued for the next person', async () => {
  const { w } = await working();
  await w.submit('一');
  w.hold();
  await w.finish();
  const read = w.holdSkills();
  await w.submit('/skill 週報 二');
  await run(() => { draftStore.clear(); });
  await w.write('下一個人打的字');
  await read.pass();
  expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['下一個人打的字', '', '']);
  expect(w.sent()).toEqual(['一']);
});

test('a skill that is found, or cannot be read, after signing out sends nothing and says nothing to the next person', async () => {
  for (const problem of [undefined, new ApiFailure(500)]) {
    const w = workspace();
    await w.open();
    const read = w.holdSkills();
    await w.submit('/skill 週報 寫這週的');
    await run(() => { draftStore.clear(); });
    await w.write('下一個人打的字');
    await (problem ? read.fail(problem) : read.pass());
    expect(w.requests).toEqual([]);
    expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['下一個人打的字', '', '']);
    expect(w.said()).toEqual([]);
  }
});

test('a limit that came back into the box is still there after leaving the page', async () => {
  const { w } = await working();
  await w.choose({ action: 'A0' });
  await w.submit('只回答就好');
  await w.stop();
  await w.close();
  await w.open();
  expect(w.box()).toEqual({ ...emptyBox, text: '只回答就好', levels: '動作最高到 A0 只回答' });
  await w.press();
  expect(w.requests).toEqual([request('只回答就好', { advanced: { action_level: 'A0' } })]);
});

test('attachments do not outlive the page, and the box says so when it is opened again', async () => {
  const w = workspace();
  await w.open();
  await w.write('看附檔');
  await w.attach('說明.txt');
  await w.close();
  await w.open();
  expect(w.box()).toEqual({ ...emptyBox, text: '看附檔', notes: [filesNote] });
});

type Workspace = ReturnType<typeof workspace>;
/** A choice that came back into the box and cannot be made any more. */
const lostChoices: {
  name: string; chosen: Parameters<Workspace['choose']>[0]; lose: (w: Workspace) => Promise<void>;
  shown: { levels?: string; chips?: string[] }; again: (w: Workspace) => Promise<void>; advanced?: DmSend['advanced'];
}[] = [
  {
    name: 'action', chosen: { action: 'A1' }, lose: w => w.allow({ action_level: 'A0' }),
    shown: { levels: '動作最高到 A1 讀與草稿（現在不能選）' }, again: w => w.choose({ action: 'A0' }), advanced: { action_level: 'A0' },
  },
  {
    name: 'data', chosen: { data: 'internal' }, lose: w => w.allow({ max_data_level: 'public', data_level: 'public' }),
    shown: { levels: '資料最高到內部（現在不能選）' }, again: w => w.choose({ data: 'public' }), advanced: { data_level: 'public' },
  },
  {
    name: 'channel', chosen: { channel: 'chn_plan' }, lose: w => w.leaveChannel('chn_plan'),
    shown: { chips: ['背景頻道：看不到的頻道'] }, again: w => w.removeBackground(),
  },
];
async function lost({ chosen, lose }: typeof lostChoices[number]) {
  const { w } = await working();
  await w.choose(chosen);
  await w.submit('原本的設定');
  await lose(w);
  await w.stop();
  return w;
}

test('a choice that came back and cannot be made now is shown as it is, not as the automatic one', async () => {
  for (const choice of lostChoices) {
    const w = await lost(choice);
    expect(w.box(), choice.name).toEqual({ ...emptyBox, text: '原本的設定', ...choice.shown, notes: [unavailable] });
  }
});

test('an action limit that cannot be used now has no line that says what it allows', async () => {
  const { w } = await working();
  await w.choose({ action: 'A1' });
  expect(w.text()).toContain('這一則只會讀和寫草稿');
  await w.submit('原本的設定');
  await w.allow({ action_level: 'A0' });
  await w.stop();
  expect(w.box().levels).toBe('動作最高到 A1 讀與草稿（現在不能選）');
  expect(w.text()).not.toContain('這一則只會');
  await w.choose({ action: 'A0' });
  expect(w.text()).toContain('這一則只會讀和回答');
});

test('a choice that cannot be made now has to be made again before the message is sent', async () => {
  for (const choice of lostChoices) {
    const w = await lost(choice);
    await w.press();
    expect(w.requests, choice.name).toEqual([]);
    expect(w.box().text, choice.name).toBe('原本的設定');
    await choice.again(w);
    expect(w.box().notes, choice.name).toEqual([]);
    await w.press();
    expect(w.requests, choice.name).toStrictEqual([request('原本的設定', choice.advanced ? { advanced: choice.advanced } : {})]);
  }
});

test('a message sent at once with a background channel that was left is not sent, and says why', async () => {
  const w = workspace();
  await w.open();
  await w.choose({ channel: 'chn_plan' });
  await w.leaveChannel('chn_plan');
  await w.submit('照頻道說的做');
  expect(w.requests).toEqual([]);
  expect(w.said()).toEqual([noChannel]);
  expect(w.box()).toEqual({ ...emptyBox, text: '照頻道說的做', chips: ['背景頻道：看不到的頻道'] });
});

test('a queued message with a skill comes back as the command that names the skill, and is sent with it', async () => {
  const { w } = await working();
  await w.submit('一');
  const way = w.hold();
  await w.finish();
  await w.submit('/skill 週報 寫這週的');
  await way.fail(new ApiFailure(500));
  await w.edit('/skill');
  expect(w.box()).toEqual({ ...emptyBox, text: '/skill 週報 寫這週的' });
  await w.press();
  expect(w.requests).toStrictEqual([request('一'), request('寫這週的', { skill_id: 'skl_report' })]);
});

test('text that was queued without its settings is not sent, and the reminder to check it goes along into the box', async () => {
  const w = workspace();
  w.accept({ body: '先做這件' }, { status: 'running' });
  draftStore.set(queueKey, JSON.stringify(['以前排的']));
  await w.open();
  await w.finish();
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['以前排的', held, unknownNote]]);
  await w.edit('以前排的');
  expect(w.box()).toEqual({ ...emptyBox, text: '以前排的', notes: [unknownNote] });
});

test('a queue that cannot be read stays in sight as it is, and is not sent', async () => {
  const w = workspace();
  w.accept({ body: '先做這件' }, { status: 'running' });
  draftStore.set(queueKey, '["讀不懂');
  await w.open();
  await w.finish();
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['["讀不懂', held, unknownNote]]);
});

// ---- Sent again ----

test('retry and run again send a message with the limit that was chosen for it', async () => {
  for (const [status, name] of [['failed', '重試'], ['stopped', '重新執行']] as const) {
    const { w, said } = await ended({ body: '只回答就好', advanced: { action_level: 'A0' } }, { status });
    await w.turn(said, name);
    expect(w.requests, name).toEqual([request('只回答就好', { advanced: { action_level: 'A0', data_level: 'internal' } })]);
  }
});

test('a retry has the limit that was chosen, not the one it was raised to while the work ran', async () => {
  const { w, said } = await ended({ body: '只回答就好', advanced: { action_level: 'A0' } }, { action_ceiling: 'A2' });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('只回答就好', { advanced: { action_level: 'A0', data_level: 'internal' } })]);
});

test('a retry of a message whose limit was not chosen leaves the limit to the server', async () => {
  const { w, said } = await ended({ body: '照平常做' });
  await w.turn(said, '重試');
  expect(w.requests).toStrictEqual([request('照平常做', { advanced: { data_level: 'internal' } })]);
});

test('a retry of a message that could only answer stays that way when the automatic limit is higher now', async () => {
  const w = workspace();
  const { limits } = w.server;
  w.server.limits = { ...limits, action_level: 'A0' };
  const said = w.accept({ body: '那時只能回答' }, { status: 'failed' });
  w.server.limits = limits;
  await w.open();
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('那時只能回答', { advanced: { action_level: 'A0', data_level: 'internal' } })]);
});

test('a retry of a message that could only answer says so also when the page still has that as the automatic limit', async () => {
  const w = workspace();
  w.server.limits = { ...w.server.limits, action_level: 'A0' };
  const said = w.accept({ body: '那時只能回答' }, { status: 'failed' });
  await w.open();
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('那時只能回答', { advanced: { action_level: 'A0', data_level: 'internal' } })]);
});

test('a retry has the data level the message was sent with, not the one the work rose to', async () => {
  const { w, said } = await ended({ body: '只用公開資料', advanced: { data_level: 'public' } }, { data_level: 'confidential' });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('只用公開資料', { advanced: { data_level: 'public' } })]);
});

test('a retry does not look at the box: its data level is sent, and it goes on with the conversation', async () => {
  const { w, said } = await ended({ body: '接著做' });
  await w.choose({ fresh: true });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('接著做', { advanced: { data_level: 'internal' } })]);
  expect(w.box().chips).toEqual(['下一則不帶前面的對話']);
});

test('a copied message keeps its data level also when that is the automatic one', async () => {
  const { w, said } = await ended({ body: '整理會議' });
  await w.turn(said, '複製原指示');
  expect(w.box()).toEqual({ ...emptyBox, text: '整理會議', levels: '資料最高到內部' });
  await w.press();
  expect(w.requests).toEqual([request('整理會議', { advanced: { data_level: 'internal' } })]);
});

test('a retry of a message that started a new conversation starts one again', async () => {
  const { w, said } = await ended({ body: '換個話題', conversation: 'new' });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('換個話題', { conversation: 'new', advanced: { data_level: 'internal' } })]);
});

test('a retry comes into the box when a new conversation was started since', async () => {
  const w = workspace();
  const said = w.accept({ body: '接著做' }, { status: 'failed' });
  w.accept({ body: '換個話題', conversation: 'new' }, { status: 'succeeded' });
  await w.open();
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '接著做', levels: '資料最高到內部', notes: [restartedNote] });
});

test('a retry comes into the box when not all messages after it could be read', async () => {
  const { w, said } = await ended({ body: '接著做' });
  await w.arrivesUnread(w.accept({ body: '另一個視窗開的', conversation: 'new' }, { status: 'succeeded' }));
  await w.arrivesUnread(w.accept({ body: '另一個視窗接著問' }, { status: 'succeeded' }));
  w.server.page = 1;
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '接著做', levels: '資料最高到內部', notes: [unsureNote] });
});

test('a retry of a message whose attachments are not known comes into the box and says so', async () => {
  const w = workspace();
  await w.open();
  const said = w.accept({ body: '另一個視窗問的' }, { status: 'failed' });
  await w.arrivesUnread(said);
  w.server.threadFails = new ApiFailure(500);
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '另一個視窗問的', levels: '資料最高到內部', notes: [unknownNote, unsureNote] });
});

test('a retry of a message with attachments comes into the box with its settings and its skill', async () => {
  const file = {
    id: 'att_sent', owner_id: me, agent_id: agent.id, name: '說明.txt', mime_type: 'text/plain', size: 1, data_level: 'public',
    status: 'ready', rejection: null, task_id: 'tsk_sent', created_at: '2026-12-01T00:00:00.000Z',
  } as Attachment;
  const { w, said } = await ended(
    { body: '寫這週的', skill_id: 'skl_report', advanced: { action_level: 'A0', data_level: 'public' } }, { attachments: [file] });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '/skill 週報 寫這週的', levels: '資料最高到公開、動作最高到 A0 只回答', notes: [filesNote] });
});

test('a retry of a message with a skill is sent with the skill', async () => {
  const { w, said } = await ended({ body: '寫這週的', skill_id: 'skl_report' });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([request('寫這週的', { skill_id: 'skl_report', advanced: { data_level: 'internal' } })]);
});

test('a retry whose data level is refused is not sent a second time with another one', async () => {
  const { w, said } = await ended({ body: '接著做' });
  w.refuse(refusedLevel());
  await w.turn(said, '重試');
  expect(w.requests).toHaveLength(1);
  expect(w.box()).toEqual({ ...emptyBox, text: '接著做', levels: '資料最高到內部', notes: [dataNote] });
});

test('a retry points to the data level only if the original action level is still offered', async () => {
  const reason = dmRefusalMessages.override_raises;
  const cases = [
    { action: 'A1', notes: [dataNote], errors: [] },
    { action: 'A2', notes: [unavailable], errors: ['重試沒有送出。' + reason] },
  ] as const;

  for (const { action, notes, errors } of cases) {
    const advanced = { action_level: action, data_level: 'internal' } as const;
    const { w, said } = await ended({ body: '接著做', advanced });
    w.refuse(new ApiFailure(400, { 400: reason }));

    await w.turn(said, '重試');

    expect(w.requests, action).toEqual([request('接著做', { advanced })]);
    expect(w.box().text, action).toBe('接著做');
    expect(w.box().notes, action).toEqual(notes);
    expect(w.said(), action).toEqual(errors);
  }
});

test('a retry whose background channel cannot be read any more comes into the box and says why', async () => {
  const { w, said } = await ended({ body: '照頻道說的做', advanced: { context: background('chn_left') } });
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.box()).toEqual({
    ...emptyBox, text: '照頻道說的做', levels: '資料最高到內部', chips: ['背景頻道：看不到的頻道'], notes: [noChannel],
  });
});

test('when the server does not say whether a limit was chosen, a retry comes into the box with the limit it had', async () => {
  for (const [action, words] of [['A0', 'A0 只回答'], ['A1', 'A1 讀與草稿']] as const) {
    const { w, said } = await ended({ body: '舊的伺服器', advanced: { action_level: action } }, { action_level_chosen: undefined, skill_id: undefined });
    await w.turn(said, '重試');
    expect(w.requests, action).toEqual([]);
    expect(w.box(), action).toEqual({ ...emptyBox, text: '舊的伺服器', levels: `資料最高到內部、動作最高到 ${words}`, notes: [unknownNote] });
  }
});

test('what is in the box is not replaced by a retry that has to come back, nor by a copy', async () => {
  for (const name of ['重試', '複製原指示']) {
    const { w, said } = await ended({ body: '舊的伺服器' }, { action_level_chosen: undefined, skill_id: undefined });
    await w.write('打到一半');
    await w.turn(said, name);
    expect(w.requests, name).toEqual([]);
    expect(w.box(), name).toEqual({ ...emptyBox, text: '打到一半' });
    expect(w.said(), name).toEqual(['輸入框還有字、附檔或選好的設定，先送出或清掉，再按一次。']);
  }
});

test('copying a message brings its text and all its settings into the box, and sends nothing', async () => {
  const { w, said } = await ended({
    body: '全部都選了', conversation: 'new', advanced: { action_level: 'A0', data_level: 'public', context: background('chn_plan') },
  });
  await w.turn(said, '複製原指示');
  expect(w.requests).toEqual([]);
  expect(w.box()).toEqual({
    ...emptyBox, text: '全部都選了', levels: '資料最高到公開、動作最高到 A0 只回答', chips: ['下一則不帶前面的對話', '背景頻道：# 企劃'],
  });
});

test('whatever brings a message back into the box, it also says that a new conversation was started since', async () => {
  const { w, said } = await ended({ body: '接著做' });
  const way = w.hold();
  await w.turn(said, '重試');
  await w.arrives(w.accept({ body: '換個話題', conversation: 'new' }, { status: 'succeeded' }));
  await way.fail(refusedLevel());
  expect(w.requests).toHaveLength(1);
  expect(w.box()).toEqual({ ...emptyBox, text: '接著做', levels: '資料最高到內部', notes: [dataNote, restartedNote] });

  const copied = workspace();
  const earlier = copied.accept({ body: '接著做' }, { status: 'failed' });
  copied.accept({ body: '換個話題', conversation: 'new' }, { status: 'succeeded' });
  await copied.open();
  await copied.turn(earlier, '複製原指示');
  expect(copied.box()).toEqual({ ...emptyBox, text: '接著做', levels: '資料最高到內部', notes: [restartedNote] });

  const { w: kept } = await working();
  await kept.submit('排好的');
  await kept.write('打到一半');
  await kept.stop();
  await kept.write('');
  await kept.arrivesUnread(kept.accept({ body: '另一個視窗開的', conversation: 'new' }, { status: 'succeeded' }));
  await kept.edit('排好的');
  expect(kept.box()).toEqual({ ...emptyBox, text: '排好的', notes: [unsureNote] });
});

test('a retry that is refused after signing out does not come into the box of the next person', async () => {
  const { w, said } = await ended({ body: '接著做' });
  const way = w.hold();
  await w.turn(said, '重試');
  expect(w.requests).toHaveLength(1);
  await run(() => { draftStore.clear(); });
  await way.fail(refusedLevel());
  expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['', '', '']);
});

test('two quick presses on a retry send the message once, also while the conversation is read first', async () => {
  for (const [status, name] of [['failed', '重試'], ['stopped', '重新執行']] as const) {
    const { w, said } = await ended({ body: '接著做' }, { status });
    const way = w.hold();
    await w.turnTwice(said, name);
    expect(w.requests, name).toEqual([request('接著做', { advanced: { data_level: 'internal' } })]);
    await way.pass();
    expect(w.sent(), name).toEqual(['接著做']);
    expect(w.queued(), name).toEqual([]);
  }

  const w = workspace();
  await w.open();
  const said = w.accept({ body: '另一個視窗問的' }, { status: 'failed' });
  await w.arrivesUnread(said);
  await w.turnTwice(said, '重試');
  expect(w.sent()).toEqual(['另一個視窗問的']);
  expect(w.queued()).toEqual([]);
});

test('a retry that waits in the list is not added once more, and neither while the Agent works on it', async () => {
  const w = workspace();
  const said = w.accept({ body: '舊的那件' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['舊的那件', '資料等級 內部']]);
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件']);
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([]);
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件']);
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['舊的那件', '舊的那件']);
});

test('a retry that already went out does nothing until the Agent is done with it', async () => {
  const { w, said } = await ended({ body: '接著做' });
  await w.turn(said, '重試');
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['接著做']);
  expect(w.queued()).toEqual([]);
  await w.finish(undefined, 'failed');
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['接著做', '接著做']);
});

test('the same words with a skill are other work: a retry without it waits behind them', async () => {
  const w = workspace();
  const said = w.accept({ body: '寫這週的' }, { status: 'failed' });
  w.accept({ body: '寫這週的', skill_id: 'skl_report' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['寫這週的', '資料等級 內部']]);
});

test('the same words with another limit, data level or background are other work: a retry of them waits behind it', async () => {
  for (const [name, advanced] of [
    ['limit', { action_level: 'A0', data_level: 'internal' }], ['data level', { data_level: 'public' }],
    ['background', { data_level: 'internal', context: background('chn_plan') }],
  ] as const) {
    const w = workspace();
    const said = w.accept({ body: '寫這週的' }, { status: 'failed' });
    w.accept({ body: '寫這週的', advanced }, { status: 'running' });
    await w.open();
    await w.turn(said, '重試');
    expect(w.queued(), name).toEqual([['寫這週的', '資料等級 內部']]);
  }
});

test('a retry with a skill that waits in the list is not added once more', async () => {
  const w = workspace();
  const said = w.accept({ body: '寫這週的', skill_id: 'skl_report' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['/skill 週報 寫這週的', '資料等級 內部']]);
});

test('a retry goes out although the same words stay in the list and are not sent on their own', async () => {
  const w = workspace();
  const said = w.accept({ body: '舊的那件' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  await w.write('打到一半');
  await w.stop();
  expect(w.queued()).toEqual([['舊的那件', '資料等級 內部', held]]);
  expect(w.sent()).toEqual([]);
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['舊的那件']);
  expect(w.queued()).toEqual([['舊的那件', '資料等級 內部', held]]);
});

const nameList: Attachment = {
  id: 'att_old', owner_id: me, agent_id: agent.id, name: '名單.txt', mime_type: 'text/plain', size: 1, data_level: 'internal',
  status: 'ready', rejection: null, task_id: null, created_at: '2026-12-01T00:00:00.000Z',
};

test('a retry waits behind the same words with an attachment that the Agent works on', async () => {
  const w = workspace();
  const said = w.accept({ body: '整理名單' }, { status: 'failed' });
  w.accept({ body: '整理名單' }, { status: 'running', attachments: [nameList] });
  await w.open();
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['整理名單', '資料等級 內部']]);
});

test('a retry waits behind the same words with an attachment in the list', async () => {
  const w = workspace();
  const said = w.accept({ body: '整理名單' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.choose({ data: 'internal' });
  await w.attach('名單.txt');
  await w.submit('整理名單');
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['整理名單', '資料等級 內部 · 附檔 1 個'], ['整理名單', '資料等級 內部']]);
});

test('a retry that has to be looked at comes into the box, also while the Agent works on the same words', async () => {
  const w = workspace();
  const said = w.accept({ body: '整理名單' }, { status: 'failed', attachments: [nameList] });
  w.accept({ body: '整理名單' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '整理名單', levels: '資料最高到內部', notes: [filesNote] });
});

test('while a retry is on its way the box keeps its text, and it can be sent after that', async () => {
  const { w, said } = await ended({ body: '接著做' });
  const way = w.hold();
  await w.turn(said, '重試');
  await w.submit('下一件');
  expect(w.sent()).toEqual(['接著做']);
  expect(w.box().text).toBe('下一件');
  await way.pass();
  await w.press();
  expect(w.queued()).toEqual([['下一件']]);
  await w.finish();
  expect(w.sent()).toEqual(['接著做', '下一件']);
});

test('a retry that did not go out can be pressed again', async () => {
  const { w, said } = await ended({ body: '接著做' });
  w.refuse(offline());
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['接著做']);
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['接著做', '接著做']);
});

test('a retry rests while the skills are read for a message that then goes out', async () => {
  const { w, said } = await ended({ body: '接著做' });
  const skills = w.holdSkills();
  await w.submit('/skill 週報 寫這週的');
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  await skills.pass();
  expect(w.requests).toEqual([request('寫這週的', { skill_id: 'skl_report' })]);
  expect(w.queued()).toEqual([]);
});

test('a retry rests while a message is on its way, and goes behind it after that', async () => {
  const { w, said } = await ended({ body: '接著做' });
  const way = w.hold();
  await w.submit('先做這件');
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['先做這件']);
  await way.pass();
  expect(w.queued()).toEqual([]);
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['接著做', '資料等級 內部']]);
  await w.finish();
  expect(w.sent()).toEqual(['先做這件', '接著做']);
});

test('a retry waits in the list while other work runs, and goes out as it was sent', async () => {
  const w = workspace();
  const said = w.accept({ body: '寫這週的', skill_id: 'skl_report', advanced: { action_level: 'A0', data_level: 'public' } }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['/skill 週報 寫這週的', '動作上限 A0 只回答 · 資料等級 公開']]);
  await w.finish();
  expect(w.requests).toEqual([request('寫這週的', { skill_id: 'skl_report', advanced: { action_level: 'A0', data_level: 'public' } })]);
  expect(w.queued()).toEqual([]);
});

/** The Agent works on something else, and a message with a skill, whose work failed, is retried while the skills are read. */
async function retriedWithSkill() {
  const w = workspace();
  const said = w.accept({ body: '寫這週的', skill_id: 'skl_report' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  const skills = w.holdSkills();
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([]);
  return { w, skills };
}

test('a retry goes out once when the work before it ends while its skill is read', async () => {
  const { w, skills } = await retriedWithSkill();
  await w.finish();
  expect(w.requests).toEqual([]);
  await skills.pass();
  expect(w.requests).toEqual([request('寫這週的', { skill_id: 'skl_report', advanced: { data_level: 'internal' } })]);
  expect(w.queued()).toEqual([]);
});

test('a retry comes into the box when the work before it is stopped while its skill is read', async () => {
  const { w, skills } = await retriedWithSkill();
  await w.stop();
  await skills.pass();
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '/skill 週報 寫這週的', levels: '資料最高到內部' });
});

test('a retry that has to wait comes into the box without its skill when that cannot be read', async () => {
  const { w, skills } = await retriedWithSkill();
  await skills.fail(offline());
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([]);
  expect(w.box()).toEqual({ ...emptyBox, text: '寫這週的', levels: '資料最高到內部', notes: [skillNote] });
});

test('a retry whose skill is read after signing out does not come into the list of the next person', async () => {
  const { w, skills } = await retriedWithSkill();
  await run(() => { draftStore.clear(); });
  await skills.pass();
  expect([textKey, boxKey, queueKey].map(draftStore.get)).toEqual(['', '', '']);
  expect(w.requests).toEqual([]);
});

test('a retry whose skill is still read when the conversation is opened again comes into the list once', async () => {
  const w = workspace();
  const said = w.accept({ body: '寫這週的', skill_id: 'skl_report' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  const skills = w.holdSkills();
  await w.turn(said, '重試');
  await w.close();
  await w.open();
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['/skill 週報 寫這週的', '資料等級 內部']]);
  await skills.pass();
  expect(w.queued()).toEqual([['/skill 週報 寫這週的', '資料等級 內部']]);
});

test('a retry is not added when the same one leaves the list while its skill is read', async () => {
  const w = workspace();
  const said = w.accept({ body: '寫這週的', skill_id: 'skl_report' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  const skills = w.holdSkills();
  await w.turn(said, '重試');
  await w.finish();
  expect(w.sent()).toEqual(['寫這週的']);
  await skills.pass();
  expect(w.sent()).toEqual(['寫這週的']);
  expect(w.queued()).toEqual([]);
});

test('a retry goes behind what is already in the list', async () => {
  const w = workspace();
  const said = w.accept({ body: '舊的那件' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.submit('排好的');
  const way = w.hold();
  await w.finish();
  expect(w.sent()).toEqual(['排好的']);
  await w.turn(said, '重試');
  expect(w.sent()).toEqual(['排好的']);
  await way.pass();
  expect(w.sent()).toEqual(['排好的']);
  await w.finish();
  expect(w.sent()).toEqual(['排好的', '舊的那件']);
});

test('a retry comes into the box when a new conversation waits in the list before it', async () => {
  const w = workspace();
  const said = w.accept({ body: '接著做' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.choose({ fresh: true });
  await w.submit('換個話題');
  await w.turn(said, '重試');
  expect(w.requests).toEqual([]);
  expect(w.queued()).toEqual([['換個話題', '新對話']]);
  expect(w.box()).toEqual({ ...emptyBox, text: '接著做', levels: '資料最高到內部', notes: [restartedNote] });
});

test('the made-up server keeps every message as it was sent, and its tasks say what was chosen', async () => {
  const mock = createMockS5a({ id: me, name: '小美' }, { stepMs: 0 });
  const [helper] = await mock.agents();
  const id = helper?.id ?? '';
  const lowered: DmSend = { body: '只回答', attachment_ids: [], conversation: 'continue', advanced: { action_level: 'A0' } };
  const refused: DmSend = { body: '[送出失敗] 再試', attachment_ids: [], conversation: 'continue' };
  const plain: DmSend = { body: '照平常做', attachment_ids: [], conversation: 'continue', skill_id: 'skl_mock_weekly' };
  const first = await mock.send(id, lowered);
  await expect(mock.send(id, refused)).rejects.toBeInstanceOf(ApiFailure);
  const second = await mock.send(id, plain);
  expect(mock.requests).toEqual([lowered, refused, plain]);
  expect([first, second].map(({ task }) => [task.action_level_chosen, task.skill_id])).toEqual([[true, null], [false, 'skl_mock_weekly']]);
});

// ---- The number of a message: received once, however often it is sent ----

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('a message without an answer that is sent once more has the same number; the next one with the same words has its own', async () => {
  const w = workspace();
  await w.open();
  w.refuse(offline());
  await w.submit('查一下');
  expect(w.box().text).toBe('查一下');
  await w.press();
  expect(w.sent()).toEqual(['查一下', '查一下']);
  const [first, second] = w.numbers;
  expect(first?.key).toMatch(uuid);
  expect(second).toEqual(first);
  await w.finish();
  await w.submit('查一下');
  expect(w.sent()).toHaveLength(3);
  expect(w.numbers[2]?.key).toMatch(uuid);
  expect(w.numbers[2]?.key).not.toBe(first?.key);
});

test('a message without files that comes back after the page was left and opened again has the same number', async () => {
  const w = workspace();
  await w.open();
  const way = w.hold();
  await w.submit('查一下');
  await w.close();
  await w.open();
  await way.fail(offline());
  await w.press();
  expect(w.sent()).toEqual(['查一下', '查一下']);
  expect(w.numbers[0]?.key).toMatch(uuid);
  expect(w.numbers[1]).toEqual(w.numbers[0]);
});

test('a message that came back and is changed in any way has another number', async () => {
  const changes: [string, (w: ReturnType<typeof workspace>) => Promise<void>][] = [
    ['text', w => w.write('查別的')],
    ['action limit', w => w.choose({ action: 'A0' })],
    ['data level', w => w.choose({ data: 'public' })],
    ['background', w => w.choose({ channel: 'chn_plan' })],
    ['new conversation', w => w.choose({ fresh: true })],
    ['attachment', w => w.attach('說明.txt')],
  ];
  for (const [what, change] of changes) {
    const w = workspace();
    await w.open();
    w.refuse(offline());
    await w.submit('查一下');
    await change(w);
    await w.press();
    expect(w.requests, what).toHaveLength(2);
    expect(w.requests[1], what).not.toEqual(w.requests[0]);
    expect(w.numbers[1]?.key, what).toMatch(uuid);
    expect(w.numbers[1]?.key, what).not.toBe(w.numbers[0]?.key);
  }
});

test('a queued message that goes out by itself has the number it has in the list, and keeps it when it comes back', async () => {
  const { w } = await working();
  await w.submit('接著做');
  const [listed] = w.listedNumbers();
  expect(listed).toMatch(uuid);
  w.refuse(offline());
  await w.finish();
  expect(w.box().text).toBe('接著做');
  await w.press();
  expect(w.sent()).toEqual(['接著做', '接著做']);
  expect(w.numbers.map(item => item.key)).toEqual([listed, listed]);
});

test('a message without an answer that then has to wait in the list goes out with the number it had', async () => {
  const w = workspace();
  await w.open();
  w.refuse(offline());
  await w.submit('查一下');
  await w.arrives(w.accept({ body: '另一個視窗送的' }, { status: 'running' }));
  await w.press();
  expect(w.queued()).toEqual([['查一下']]);
  await w.finish();
  expect(w.sent()).toEqual(['查一下', '查一下']);
  expect(w.numbers[0]?.key).toMatch(uuid);
  expect(w.numbers[1]).toEqual(w.numbers[0]);
});

test('the list has a number for every message that waits in it', async () => {
  const { w } = await working();
  await w.submit('先看這個');
  await w.submit('再看那個');
  const listed = w.listedNumbers();
  expect(listed).toEqual([expect.stringMatching(uuid), expect.stringMatching(uuid)]);
  expect(listed[0]).not.toBe(listed[1]);
});

test('queued messages that go out as one have a number of their own, and keep it when they come back', async () => {
  const { w } = await working();
  await w.submit('先看這個');
  await w.submit('再看那個');
  const listed = w.listedNumbers();
  expect(new Set(listed).size).toBe(2);
  w.refuse(offline());
  await w.finish();
  expect(w.box().text).toBe('先看這個\n再看那個');
  await w.press();
  expect(w.sent()).toEqual(['先看這個\n再看那個', '先看這個\n再看那個']);
  expect(w.numbers[0]?.key).toMatch(uuid);
  expect(listed).not.toContain(w.numbers[0]?.key);
  expect(w.numbers[1]).toEqual(w.numbers[0]);
});

test('a message that failed and waits in the list keeps its number when it is put into the box and sent as it was', async () => {
  const w = workspace();
  await w.open();
  const way = w.hold();
  await w.submit('查一下');
  await w.write('打到一半');
  await way.fail(offline());
  expect(w.queued()).toEqual([['查一下', held]]);
  await w.write('');
  await w.edit('查一下');
  await w.press();
  expect(w.sent()).toEqual(['查一下', '查一下']);
  expect(w.numbers[0]?.key).toMatch(uuid);
  expect(w.numbers[1]).toEqual(w.numbers[0]);
});

test('a message the server has with something else in it stays in the box, says so, and goes out as a new one', async () => {
  for (const how of ['at once', 'queued']) {
    const w = how === 'queued' ? (await working()).w : workspace();
    if (how === 'at once') await w.open();
    w.refuse(different());
    await w.submit('查一下');
    if (how === 'queued') await w.finish();
    expect(w.sent(), how).toEqual(['查一下']);
    expect(w.box().text, how).toBe('查一下');
    expect(w.said().join(), how).toContain(sentDifferentlyText);
    await w.press();
    expect(w.sent(), how).toEqual(['查一下', '查一下']);
    expect(w.numbers[1]?.key, how).toMatch(uuid);
    expect(w.numbers[1]?.key, how).not.toBe(w.numbers[0]?.key);
  }
});

test('a retry that is sent right away says which message it is another attempt at, every time it is pressed', async () => {
  const { w, said } = await ended({ body: '接著做' });
  w.refuse(offline());
  await w.turn(said, '重試');
  await w.turn(said, '重試');
  expect(w.numbers).toEqual([1, 2].map(() => ({ key: undefined, again: said.task.id })));
});

test('a retry the server has with something else in it comes into the box, and goes out as a new message', async () => {
  const { w, said } = await ended({ body: '接著做' });
  w.refuse(different());
  await w.turn(said, '重試');
  expect(w.box().text).toBe('接著做');
  expect(w.said()).toEqual(['重試沒有送出。' + sentDifferentlyText]);
  await w.press();
  expect(w.sent()).toEqual(['接著做', '接著做']);
  expect(w.numbers[1]?.key).toMatch(uuid);
  expect(w.numbers.map(item => item.again)).toEqual([said.task.id, undefined]);
});

/** The Agent works on one message, and a retry of an older one waits in the list. */
async function retryWaits() {
  const w = workspace();
  const said = w.accept({ body: '舊的那件' }, { status: 'failed' });
  w.accept({ body: '先做這件' }, { status: 'running' });
  await w.open();
  await w.turn(said, '重試');
  expect(w.queued()).toEqual([['舊的那件', '資料等級 內部']]);
  return { w, again: said.task.id };
}

test('a retry that waited in the list still says which message it is for', async () => {
  const { w, again } = await retryWaits();
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件']);
  expect(w.numbers).toEqual([{ key: undefined, again }]);
});

test('a retry that was taken out of the list and put back as it was still says which message it is for', async () => {
  const { w, again } = await retryWaits();
  await w.edit('舊的那件');
  expect(w.queued()).toEqual([]);
  await w.press();
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件']);
  expect(w.numbers).toEqual([{ key: undefined, again }]);
});

test('a retry in the list that the server has with something else in it comes into the box, and goes out as a new message', async () => {
  const { w, again } = await retryWaits();
  w.refuse(different());
  await w.finish();
  expect(w.box().text).toBe('舊的那件');
  await w.press();
  expect(w.sent()).toEqual(['舊的那件', '舊的那件']);
  expect(w.numbers.map(item => item.again)).toEqual([again, undefined]);
  expect(w.numbers[1]?.key).toMatch(uuid);
});

test('a retry that is changed in the box is a new message', async () => {
  const { w } = await retryWaits();
  await w.edit('舊的那件');
  await w.submit('舊的那件，改一下');
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件，改一下']);
  expect(w.numbers[0]?.key).toMatch(uuid);
  expect(w.numbers[0]?.again).toBeUndefined();
});

test('a retry in the list goes out alone, also next to a message with the same settings', async () => {
  const { w, again } = await retryWaits();
  await w.choose({ data: 'internal' });
  await w.submit('另一件');
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件']);
  await w.finish();
  expect(w.sent()).toEqual(['舊的那件', '另一件']);
  expect(w.numbers.map(item => item.again)).toEqual([again, undefined]);
});
