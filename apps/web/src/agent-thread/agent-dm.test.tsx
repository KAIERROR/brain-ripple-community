import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import type { Approval } from '@brain-ripple/contracts/a2a';
import type { MemoryList } from '@brain-ripple/contracts/memory';

import type { Agent } from '../agents-api.ts';
import { ApiFailure } from '../api.ts';
import { createMockAgents } from '../mock-agents.ts';
import { createMockMemory } from '../mock-memory.ts';
import type { AgentsState } from '../use-agents.ts';
import { AgentDm, ApprovalInline } from './agent-dm.tsx';
import type { DmApi } from './dm-api.ts';
import { button, installFakeDom, press } from './fake-dom.ts';
import { deniedText } from './memory-tab.tsx';

// The message box is an editor that needs a real browser; these tests press the tabs only.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
let close = () => { /* set by openDm */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

const card: Approval = {
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice',
  action: '對外寄出郵件', detail: '寄給客戶', status: 'pending', decided_by: null, decided_at: null,
  created_at: '2026-12-07T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
};
// Rendering only: nothing is pressed, so the state and API are never called.
const agents = {} as AgentsState;
const dm = {} as DmApi;

test('in the Agent DM only the asker presses the A3 card; someone with approve on the Agent does not', () => {
  const forAlice = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()} />);
  expect(forAlice).not.toContain('disabled=""');
  expect(forAlice).not.toContain('只有原始提問人可以決定');
  const forBob = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_bob" dm={dm} onDecided={vi.fn()} />);
  expect(forBob).toContain('只有原始提問人可以決定');
  expect(forBob.match(/disabled=""/g)).toHaveLength(3);
  expect(forBob).not.toContain('表情回應');
  expect(forAlice).toContain('表情回應');
});

/** Lets the mock workspace answer what the last render or press asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });

/** My Agent's DM on the mock workspace (FAKE data: two notes wait), with a way to hand the Agent to someone else. */
async function openDm(owner: 'me' | 'other', onSettings?: () => void) {
  const api = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const found = (await api.agents()).find(item => item.kind !== 'staff' && item.owner_id === 'usr_me');
  if (!found) throw new Error('預期假工作區有我的 Agent');
  // The mock server's own record, so it answers 404 once the Agent is someone else's.
  const server = { id: found.id, name: found.name, kind: found.kind, owner_id: owner === 'me' ? 'usr_me' : 'usr_other' };
  const own = createMockMemory({ id: 'usr_me' }, () => server);
  const list = vi.spyOn(own, 'list');
  const state = {
    api: { ...api, memory: own }, staff: [], tasks: new Map(), approvals: [], agents: [found], agentMap: new Map(), openTasks: [],
    loaded: true, resync: 0, addStaff: vi.fn(), remember: vi.fn(), settle: vi.fn(), report: vi.fn(),
  } as unknown as AgentsState;
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); };
  const show = async (ownerId: string) => {
    server.owner_id = ownerId;
    const agent: Agent = { ...found, owner_id: ownerId };
    act(() => {
      root.render(<AgentDm agents={state} agent={agent} channels={[]} me="usr_me" subscribe={() => () => undefined}
        {...(onSettings && { onSettings })} />);
    });
    await answered();
  };
  await show(server.owner_id);
  const tabs = () => box.all(node => node.getAttribute('aria-label') === 'Agent 分頁')[0]?.childNodes.map(node => node.textContent);
  const go = async (name: string) => {
    act(() => { press(button(box, name)); });
    await answered();
  };
  const current = () => box.all(node => node.getAttribute('aria-current') === 'page').map(node => node.textContent);
  return { box, own, list, show, tabs, go, current };
}

test('my own Agent: the button counts the waiting notes, and 記憶 opens the list', async () => {
  const { box, list, tabs, go, current } = await openDm('me');
  expect(list).toHaveBeenCalledTimes(1);
  expect(tabs()).toEqual(['對話', '記憶 2', '技能', '設定']);
  await go('記憶 2');
  expect(current()).toEqual(['記憶 2']);
  expect(box.textContent).toContain('待你確認（2）');
  expect(box.textContent).toContain('週報用條列，結論放前面（假資料）');
  await go('對話');
  expect(box.textContent).not.toContain('待你確認');
  expect(tabs()).toContain('記憶 2');
});

test('not my Agent: the conversation never asks for its notes, and 記憶 is one sentence', async () => {
  const { box, list, tabs, go } = await openDm('other');
  expect(list).not.toHaveBeenCalled();
  expect(tabs()).toEqual(['對話', '記憶', '技能', '設定']);
  await go('記憶');
  const notes = box.all(node => node.getAttribute('role') === 'note').map(node => node.textContent);
  expect(notes).toEqual([deniedText]);
  expect(box.all(node => (node.getAttribute('class') ?? '').startsWith('memory-') && node.textContent !== deniedText)).toEqual([]);
  expect(tabs()).toEqual(['對話', '記憶', '技能', '設定']);
});

test('技能 and 設定 still say they are not open here, back on the conversation', async () => {
  const { box, go, current } = await openDm('me');
  for (const name of ['技能', '設定']) {
    await go('記憶 2');
    await go(name);
    expect(box.textContent).toContain(`「${name}」在這裡還沒開放。`);
    expect(current()).toEqual(['對話']);
  }
  act(() => { close(); });
  const onSettings = vi.fn();
  const settings = await openDm('me', onSettings);
  await settings.go('設定');
  expect(onSettings).toHaveBeenCalledTimes(1);
  expect(settings.box.textContent).not.toContain('在這裡還沒開放。');
});

test('the Agent goes to someone else while 記憶 is open: no list, no number; back to me: read again', async () => {
  const { box, list, show, tabs, go } = await openDm('me');
  await go('記憶 2');
  const before = list.mock.calls.length;
  await show('usr_other');
  expect(box.textContent).toContain(deniedText);
  expect(box.textContent).not.toContain('（假資料）');
  expect(tabs()).toEqual(['對話', '記憶', '技能', '設定']);
  const denied = list.mock.calls.length;
  expect(denied).toBeGreaterThan(before);
  await show('usr_me');
  expect(list.mock.calls.length).toBeGreaterThan(denied);
  expect(box.textContent).toContain('待你確認（2）');
  expect(tabs()).toContain('記憶 2');
});

test('the same with 對話 open: the number goes at once', async () => {
  const { list, show, tabs } = await openDm('me');
  await show('usr_other');
  expect(tabs()).toContain('記憶');
  expect(list).toHaveBeenCalledTimes(1);
  await show('usr_me');
  expect(tabs()).toContain('記憶 2');
});

/** An answer that waits until the test lets it go. */
function held() {
  let go = () => { /* set below */ };
  const gate = new Promise<void>(resolve => { go = resolve; });
  return { gate, go: async () => { go(); await answered(); } };
}

test('my list answers after the Agent went to someone else: back to me with a failed read, no old number', async () => {
  const { box, list, show, tabs, go } = await openDm('me');
  const mine = await list.mock.results[0]?.value as MemoryList;
  const late = held();
  list.mockImplementationOnce(async () => { await late.gate; return mine; });
  await go('記憶 2');
  await show('usr_other');
  await late.go();
  expect(box.textContent).toContain(deniedText);
  expect(tabs()).toEqual(['對話', '記憶', '技能', '設定']);
  await go('對話');
  list.mockRejectedValue(new ApiFailure(503));
  await show('usr_me');
  expect(tabs()).toEqual(['對話', '記憶', '技能', '設定']);
});

test('the 404 from before comes after the Agent is mine again: the number stays with the list', async () => {
  const { box, list, show, tabs, go } = await openDm('other');
  const late = held();
  list.mockImplementationOnce(async () => { await late.gate; throw new ApiFailure(404); });
  await go('記憶');
  await show('usr_me');
  expect(tabs()).toContain('記憶 2');
  await late.go();
  expect(box.textContent).toContain('待你確認（2）');
  expect(tabs()).toContain('記憶 2');
});

/** 存下來 on the first waiting note; the server saves it at once, but its answer waits until the test lets it go. */
async function saveSlowly(dmOpen: Awaited<ReturnType<typeof openDm>>) {
  const { box, own, go } = dmOpen;
  await go('記憶 2');
  const late = held();
  const save = own.confirm.bind(own);
  const confirm = vi.spyOn(own, 'confirm').mockImplementationOnce(async (id, updatedAt) => {
    const saved = await save(id, updatedAt);
    await late.gate;
    return saved;
  });
  act(() => { press(button(box, '存下來')); });
  await answered();
  expect(confirm).toHaveBeenCalledTimes(1);
  return late;
}

test('存下來 is still being sent when I go back to 對話: the number follows the read after it', async () => {
  const opened = await openDm('me');
  const late = await saveSlowly(opened);
  await opened.go('對話');
  expect(opened.tabs()).toContain('記憶 2');
  await late.go();
  expect(opened.tabs()).toEqual(['對話', '記憶 1', '技能', '設定']);
});

test('存下來 is still being sent when the Agent changes hands: the read after it changes no number', async () => {
  const opened = await openDm('me');
  const { list, show, tabs } = opened;
  const late = await saveSlowly(opened);
  await show('usr_other');
  const before = list.mock.calls.length;
  // The read after the choice goes out while the Agent is someone else's; its 404 comes once the Agent is mine again.
  const denied = held();
  list.mockImplementationOnce(async () => { await denied.gate; throw new ApiFailure(404); });
  await late.go();
  expect(list).toHaveBeenCalledTimes(before + 1);
  await show('usr_me');
  expect(tabs()).toContain('記憶 1');
  await denied.go();
  expect(tabs()).toContain('記憶 1');
});

test('drawing the conversation again does not read the notes again', async () => {
  const { list, show, go } = await openDm('me');
  await go('記憶 2');
  const before = list.mock.calls.length;
  await show('usr_me');
  // Longer than the search's 300 ms pause, after which a changed reader would ask again.
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 400); }); });
  expect(list).toHaveBeenCalledTimes(before);
});
