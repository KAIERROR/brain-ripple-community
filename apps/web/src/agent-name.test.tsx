import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { withShownName } from './agent-name.ts';
import type { Agent, StaffMessage } from './agents-api.ts';
import { StaffChat } from './agents-views.tsx';
import { MyAgentsStatus } from './home.tsx';
import { createMockAgents } from './mock-agents.ts';
import type { AgentsState } from './use-agents.ts';

const old = /幕僚 Agent/;

test('the 幕僚 reads 我的幕僚, whatever the server calls it; any other Agent keeps its name', async () => {
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' });
  const served = await api.agents();
  // As on the real server: its own name for the 幕僚 does not change.
  expect(served.filter(agent => agent.kind === 'staff').map(agent => agent.name)).toEqual(['幕僚 Agent']);
  const shown = served.map(withShownName);
  expect(shown.filter(agent => agent.kind === 'staff').map(agent => agent.name)).toEqual(['我的幕僚']);
  const others = (list: Agent[]) => list.filter(agent => agent.kind !== 'staff');
  expect(others(shown)).toEqual(others(served));
});

test('home and the 幕僚 conversation (heading and messages) say 我的幕僚, never the old name', async () => {
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' });
  const agents = (await api.agents()).map(withShownName);
  const staff = (await api.staffMessages()).items satisfies StaffMessage[];
  const state = {
    agents, agentMap: new Map(agents.map(item => [item.id, item])), tasks: new Map(), openTasks: [], staff, approvals: [],
    loaded: true, remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), settle: vi.fn(), reloadAgents: vi.fn(), api,
  } as unknown as AgentsState;
  const chat = renderToStaticMarkup(<StaffChat agents={state} channels={[]} context={{}} subscribe={() => () => undefined} />);
  expect(chat).toMatch(/<h1><span class="agent-avatar[^>]*>.*?<\/span><span class="chat-name">我的幕僚<\/span><\/h1>/);
  expect(chat).toContain('<strong>我的幕僚</strong>');
  expect(chat).not.toMatch(old);
  const home = renderToStaticMarkup(<MyAgentsStatus agents={state} me="usr_alice" onNavigate={vi.fn()} />);
  expect(home).toContain('<strong>我的幕僚</strong>');
  expect(home).not.toMatch(old);
});

test('no view writes the old name itself (comments, tests and the fake server aside)', () => {
  const sources = import.meta.glob<string>(['./**/*.{ts,tsx}', '!./**/*.test.*', '!./mock-agents.ts'],
    { query: '?raw', import: 'default', eager: true });
  expect(Object.keys(sources).length).toBeGreaterThan(50);
  const left = Object.entries(sources).flatMap(([file, text]) => text.split('\n')
    .filter(line => line.includes('幕僚 Agent') && !/^\s*(\/\/|\*|\/\*)/.test(line)).map(line => `${file}: ${line.trim()}`));
  expect(left).toEqual([]);
});
