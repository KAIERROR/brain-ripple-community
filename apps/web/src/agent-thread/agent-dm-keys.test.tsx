import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';

import type { Agent, AgentTask, StaffMessage } from '../agents-api.ts';
import { draftStore } from '../mentions.tsx';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import { AgentDm } from './agent-dm.tsx';

/** What the message box of the conversation hands to its editor. */
interface Editor {
  extensions: { name: string; config: { addKeyboardShortcuts?: () => Record<string, () => boolean> } }[];
  editorProps: {
    handlePaste: (view: null, event: { clipboardData: Given }) => boolean;
    handleDrop: (view: null, event: { dataTransfer: Given }) => boolean;
  };
}
interface Given { getData: (type: string) => string }

// There is no browser here: the editor itself is left out, everything around it is the real conversation and the real box.
const box = vi.hoisted((): { editor: unknown } => ({ editor: undefined }));
vi.mock('@tiptap/react', () => ({ EditorContent: () => null, useEditor: (options: unknown) => { box.editor = options; } }));

// Made up here, in pieces, so that no scanner takes it for a real key.
const key = 'sk-' + 'ant-api03-' + 'a1B2'.repeat(6);
const agent = {
  id: 'agt_keys', name: '不收金鑰', kind: 'personal', my_use: 'approve', runtime: 'bridge', position: 'inner',
  capability: { summary: '本機測試', skills: [], examples: [] },
} as unknown as Agent;
const draft = 'agent:' + agent.id;
const queued = 'agent-queue:' + agent.id;
const at = '2026-12-17T01:00:00.000Z';

/** The conversation with `typed` in its box, while the Agent works when `working`; what Enter sends to the server goes to `send`. */
function open(typed: string, working = false) {
  draftStore.set(draft, typed);
  const staff = working ? [{
    id: 'stm_1', owner_id: 'usr_alice', agent_id: agent.id, role: 'user', body: '整理', task_id: 'tsk_1', approval_id: null, created_at: at,
  } as unknown as StaffMessage] : [];
  const tasks = new Map(working ? [['tsk_1', {
    id: 'tsk_1', agent_id: agent.id, origin_user_id: 'usr_alice', created_at: at, updated_at: at, request_id: 'req_1',
    status: 'running', progress: '', result: null, error: null, executor: { account: 'personal' },
    handoff: {
      data_level: 'internal', action_level: 'A1', context: { message_ids: [], source_ids: [] },
      task: { title: '整理', instructions: '整理', expected_output: '' },
    },
  } as unknown as AgentTask]] : []);
  const send = vi.fn((_agentId: string, input: { body: string }) => Promise.resolve({ message: { id: 'stm_2', body: input.body }, task: { id: 'tsk_2' } }));
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' });
  const agents = {
    agents: [agent], agentMap: new Map([[agent.id, agent]]), tasks, openTasks: [], staff, approvals: [], loaded: true, resync: 0,
    remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), settle: vi.fn(), reloadAgents: vi.fn(), api: { ...api, dm: { ...api.dm, send } },
  } as unknown as AgentsState;
  renderToStaticMarkup(<AgentDm agents={agents} agent={agent} channels={[]} me="usr_alice" subscribe={() => () => undefined} />);
  const { extensions, editorProps } = box.editor as Editor;
  const enter = extensions.find(item => item.name === 'sendOnEnter')?.config.addKeyboardShortcuts?.()['Enter'];
  if (!enter) throw new Error('the box has no Enter');
  return { send, enter, editorProps };
}
const holding = (text: string, type = 'text/plain'): Given => ({ getData: asked => asked === type ? text : '' });
/** Everything that pressing Enter started has run. */
const settled = () => new Promise(resolve => { setTimeout(resolve, 0); });

beforeEach(() => {
  draftStore.clear();
  box.editor = undefined;
});

test('a key typed for an Agent is not sent and stays in the box; ordinary text is sent', async () => {
  const typed = '用 ' + key + ' 連線';
  const refused = open(typed);
  refused.enter();
  await settled();
  expect(refused.send).not.toHaveBeenCalled();
  expect(draftStore.get(draft)).toBe(typed);

  const ordinary = open('幫我整理三點');
  ordinary.enter();
  await settled();
  expect(ordinary.send).toHaveBeenCalledTimes(1);
  expect(ordinary.send.mock.calls[0]).toMatchObject([agent.id, { body: '幫我整理三點' }]);
  expect(draftStore.get(draft)).toBe('');
});

test('a key right after a line break or a character written as an escape is not sent to the Agent', async () => {
  const token = 'hf_' + 'a1B2'.repeat(9);
  for (const escape of ['\\n', '\\t', '\\r', '\\x0a', '\\u000a']) {
    const typed = '設定是 "first' + escape + token + '"';
    const refused = open(typed);
    refused.enter();
    await settled();
    expect(refused.send, escape).not.toHaveBeenCalled();
    expect(draftStore.get(draft)).toBe(typed);
  }
  // A short word after the same letters is no key.
  const sentence = '第一行\\nhf_hub 怎麼裝';
  const sent = open(sentence);
  sent.enter();
  await settled();
  expect(sent.send.mock.calls[0]).toMatchObject([agent.id, { body: sentence }]);
});

test('a key typed while the Agent works is not queued either; ordinary text is queued', async () => {
  const typed = '改用 ' + key;
  const refused = open(typed, true);
  refused.enter();
  await settled();
  expect(draftStore.get(queued)).toBe('');
  expect(draftStore.get(draft)).toBe(typed);

  const ordinary = open('再短一點', true);
  ordinary.enter();
  await settled();
  const items = JSON.parse(draftStore.get(queued)) as unknown[];
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    typed: '再短一點', body: '再短一點', action: '', data: '', channel: '', fresh: false, files: [], waits: 'tsk_1', state: 'waiting',
  });
  expect(draftStore.get(draft)).toBe('');
  expect(refused.send).not.toHaveBeenCalled();
  expect(ordinary.send).not.toHaveBeenCalled();
});

test('the box of an Agent conversation keeps out a key that is pasted or dropped, as text or as HTML, and takes ordinary text', () => {
  const { editorProps: { handlePaste, handleDrop } } = open('');
  for (const type of ['text/plain', 'text/html']) {
    // True: the event ends here, and nothing reaches the text.
    expect(handlePaste(null, { clipboardData: holding('我的金鑰是 ' + key, type) }), 'pasted ' + type).toBe(true);
    expect(handleDrop(null, { dataTransfer: holding('我的金鑰是 ' + key, type) }), 'dropped ' + type).toBe(true);
  }
  expect(handlePaste(null, { clipboardData: holding('幫我整理三點') })).toBe(false);
  expect(handleDrop(null, { dataTransfer: holding('幫我整理三點') })).toBe(false);
});

test('a sentence with 「Basic」 in it is sent to the Agent; a 「Basic」 user and password after such a sentence is not', async () => {
  const sentence = open('請幫我看 basic HTML/CSS');
  sentence.enter();
  await settled();
  expect(sentence.send.mock.calls[0]).toMatchObject([agent.id, { body: '請幫我看 basic HTML/CSS' }]);

  // Made up here: a token that decodes to user:password.
  const typed = '請幫我看 basic HTML/CSS，登入用 Basic ' + btoa('demo' + ':' + 'not-a-real-one');
  const refused = open(typed);
  refused.enter();
  await settled();
  expect(refused.send).not.toHaveBeenCalled();
  expect(draftStore.get(draft)).toBe(typed);
});

test('a 「Basic」 user and password that ends in a line break, or has a tab, is not sent to the Agent', async () => {
  // Made up here: `echo user:password | base64` adds a line break before encoding (\n, or \r\n on Windows).
  for (const plain of ['demo' + ':' + 'not-a-real-one' + '\n', 'demo' + ':' + 'not-a-real-one' + '\r\n', 'demo' + ':' + 'not-a\treal-one']) {
    const typed = '登入用 Basic ' + btoa(plain);
    const refused = open(typed);
    refused.enter();
    await settled();
    expect(refused.send, JSON.stringify(plain)).not.toHaveBeenCalled();
    expect(draftStore.get(draft)).toBe(typed);
  }
  // A line break in the middle still reads as ordinary words.
  const sentence = '登入用 Basic ' + btoa('demo' + ':' + 'not-a\nreal-one');
  const sent = open(sentence);
  sent.enter();
  await settled();
  expect(sent.send.mock.calls[0]).toMatchObject([agent.id, { body: sentence }]);
});
