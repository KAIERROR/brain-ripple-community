// 記憶 as part of an Agent's page: who gets it, what is asked for, and the ways that lead to the notes that wait. On a
// fake DOM (fake-dom.ts) with FAKE data: two notes wait.
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import type { Agent, AgentDetail } from '../agents-api.ts';
import { AgentPage } from '../agents-views.tsx';
import { createMockAgents } from '../mock-agents.ts';
import { createMockMemory } from '../mock-memory.ts';
import type { AgentsState } from '../use-agents.ts';
import { deniedText } from './agent-memory.tsx';
import { button, FakeElement, installFakeDom, press } from './fake-dom.ts';

vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');

let close = () => { /* set by openPage */ };
let scrolled: MockInstance<() => void>;
beforeEach(() => { scrolled = vi.spyOn(FakeElement.prototype, 'scrollIntoView'); });
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; scrolled.mockRestore(); });

/** Lets the mock workspace answer what the last render or press asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 30); }); });

/** A promise and the call that ends it: an answer that comes when the test says so. */
function later() {
  let come = () => { /* set below */ };
  const held = new Promise<void>(resolve => { come = resolve; });
  return { held, come: async () => { act(() => { come(); }); await answered(); } };
}

/** An Agent's page not yet on screen; `show` puts it there as this owner's, or hands it over. */
async function agentPage(kind: Agent['kind'] = 'personal') {
  const api = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const found = (await api.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  if (!found) throw new Error('預期假工作區有我的 Agent');
  // This memory answers whoever asks, as a server with a broken check would: only the screen holds the notes back.
  const notes = createMockMemory({ id: 'usr_me' }, id => ({ id, name: found.name, kind: 'personal', owner_id: 'usr_me' }));
  const real = { list: notes.list.bind(notes), confirm: notes.confirm.bind(notes), agent: api.agent.bind(api) };
  const list = vi.spyOn(notes, 'list');
  const confirm = vi.spyOn(notes, 'confirm');
  const detail = vi.fn<(id: string) => Promise<AgentDetail>>(real.agent);
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  const always = {
    api: { ...api, agent: detail, memory: notes }, staff: [], tasks: new Map(), approvals: [], resync: 0, loaded: true, isAdmin: false,
    report: vi.fn(), addAgent: vi.fn(),
  };
  const around = { inbox: { cards: [], kept: [], takeovers: [] }, raises: [], schedulesApi: { schedules: () => Promise.resolve([]) } };
  const show = async (ownerId: string, toMemory = false) => {
    const agent: Agent = { ...found, kind, owner_id: ownerId };
    const state = { ...always, agents: [agent], agentMap: new Map([[agent.id, agent]]) } as unknown as AgentsState;
    act(() => { root.render(<AgentPage agents={state} id={agent.id} me="usr_me" {...around} toMemory={toMemory} onDirect={vi.fn()} />); });
    await answered();
  };
  const block = () => box.all(node => node.getAttribute('aria-label') === '記憶' && node.tagName === 'SECTION');
  const cards = () => box.all(node => node.getAttribute('aria-label') === '待確認的記憶');
  /** The buttons that lead to the waiting notes, by their words. */
  const waiting = () => box.all(node => node.tagName === 'BUTTON' && node.textContent.endsWith('則待你確認')).map(node => node.textContent);
  const atFirstReject = () => page.activeElement.textContent === '拒絕（預設）' && page.activeElement === button(box, '拒絕（預設）');
  return { box, list, confirm, detail, real, show, block, cards, waiting, atFirstReject };
}

test('my Agent\'s page ends with its whole 記憶, and a line at the top says how many notes wait', async () => {
  const { box, list, show, block, cards, waiting } = await agentPage();
  await show('usr_me');
  expect(list).toHaveBeenCalledTimes(1);
  expect(block()).toHaveLength(1);
  expect(block()[0] === box.all(node => node.getAttribute('class')?.includes('agent-page') === true)[0]?.lastChild).toBe(true);
  expect(cards()).toHaveLength(2);
  expect(waiting()).toEqual(['2 則待你確認']);
  act(() => { press(button(box, '存下來')); });
  await answered();
  expect(waiting()).toEqual(['1 則待你確認']);
});

test('someone else\'s Agent\'s page says only its owner sees the notes, and asks for none', async () => {
  const { list, show, block, waiting } = await agentPage();
  await show('usr_other', true);
  expect(list).not.toHaveBeenCalled();
  expect(block().map(node => node.textContent)).toEqual(['記憶' + deniedText]);
  expect(waiting()).toEqual([]);
});

test('the staff Agent\'s page has no 記憶 and asks for none', async () => {
  const { list, show, block, waiting } = await agentPage('staff');
  await show('usr_me', true);
  expect(list).not.toHaveBeenCalled();
  expect(block()).toHaveLength(0);
  expect(waiting()).toEqual([]);
});

test('no note waits: the page says nothing about waiting notes', async () => {
  const { box, list, real, show, waiting } = await agentPage();
  list.mockImplementationOnce(async (id, query) => {
    const answer = await real.list(id, query);
    return { ...answer, items: answer.items.filter(note => note.status === 'active'), pending_count: 0 };
  });
  await show('usr_me', true);
  expect(box.textContent).toContain('記憶清單');
  expect(waiting()).toEqual([]);
  expect(box.all(node => node.tagName === 'DT').map(node => node.textContent)).not.toContain('記憶');
  expect(scrolled).not.toHaveBeenCalled();
});

test('the Agent goes to someone else while its page is open: the notes and their number go, and nothing more is asked', async () => {
  const { list, show, block, waiting } = await agentPage();
  await show('usr_me');
  await show('usr_other');
  expect(block().map(node => node.textContent)).toEqual(['記憶' + deniedText]);
  expect(waiting()).toEqual([]);
  expect(list).toHaveBeenCalledTimes(1);
});

test('a list that comes after the Agent went to someone else puts no number on its page', async () => {
  const { list, real, show, waiting } = await agentPage();
  const { held, come } = later();
  list.mockImplementationOnce(async (id, query) => { await held; return real.list(id, query); });
  await show('usr_me');
  expect(list).toHaveBeenCalledTimes(1);
  await show('usr_other');
  await come();
  expect(waiting()).toEqual([]);
});

test('the Agent goes to someone else while a choice is being sent: its notes are not read again', async () => {
  const { box, list, confirm, real, show } = await agentPage();
  const { held, come } = later();
  confirm.mockImplementationOnce(async (id, stamp) => { await held; return real.confirm(id, stamp); });
  await show('usr_me');
  act(() => { press(button(box, '存下來')); });
  await answered();
  expect(confirm).toHaveBeenCalledTimes(1);
  await show('usr_other');
  await come();
  expect(list).toHaveBeenCalledTimes(1);
});

test('from the settings button the page goes to the first waiting note, once the rest of the page is there', async () => {
  const { detail, real, show, block, cards, atFirstReject } = await agentPage();
  const { held, come } = later();
  detail.mockImplementationOnce(async id => { await held; return real.agent(id); });
  await show('usr_me', true);
  expect(cards()).toHaveLength(2);
  expect(scrolled).not.toHaveBeenCalled();
  await come();
  expect(scrolled).toHaveBeenCalledTimes(1);
  expect(scrolled.mock.contexts[0] === block()[0]).toBe(true);
  expect(atFirstReject()).toBe(true);
});

test('any other way in stays at the top; pressing the number goes to the first waiting note, each time', async () => {
  const { box, show, atFirstReject } = await agentPage();
  await show('usr_me');
  expect(scrolled).not.toHaveBeenCalled();
  expect(page.activeElement === page.body).toBe(true);
  for (const times of [1, 2]) {
    act(() => { press(button(box, '2 則待你確認')); });
    expect(scrolled).toHaveBeenCalledTimes(times);
    expect(atFirstReject()).toBe(true);
  }
});
