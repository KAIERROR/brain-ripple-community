import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { agentToken } from './agent-mentions.ts';
import type { Agent } from './agents-api.ts';
import { StaffChat } from './agents-views.tsx';
import { createMockAgents } from './mock-agents.ts';
import type { AgentsState } from './use-agents.ts';

function state(agents: Agent[]) {
  return {
    agents, agentMap: new Map(agents.map(item => [item.id, item])), tasks: new Map(), openTasks: [], staff: [], approvals: [],
    loaded: true, remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), settle: vi.fn(), reloadAgents: vi.fn(),
    api: createMockAgents({ id: 'usr_alice', name: 'Alice' }),
  } as unknown as AgentsState;
}
const optionsOf = (html: string, label: string) => {
  const select = new RegExp('<label>' + label + '<select[^>]*>(.*?)</select>').exec(html)?.[1] ?? '';
  return [...select.matchAll(/<option[^>]*>(.*?)<\/option>/g)].map(match => match[1]);
};

test('the 4 fields sit in a folded 「進階」; automatic is the default and only lower levels are offered', () => {
  const html = renderToStaticMarkup(<StaffChat agents={state([])} channels={[]} context={{}} subscribe={() => () => undefined} />);
  const advanced = /<details class="staff-advanced">(.*?)<\/details>/.exec(html)?.[1] ?? '';
  expect(advanced).toContain('<summary>進階（只影響這一則）</summary>');
  for (const label of ['動作等級', '資料等級', '背景頻道']) {
    expect(advanced).toContain('<label>' + label);
    // Nothing outside 「進階」 asks for a level.
    expect(html.replace(advanced, '')).not.toContain('<label>' + label);
  }
  expect(optionsOf(advanced, '動作等級')).toEqual(['自動（最高 A1 草稿）', 'A0 提問']);
  expect(optionsOf(advanced, '資料等級')).toEqual(['自動（最高 內部）', '公開']);
  expect(html).toContain('自動判斷：資料等級最高到「內部」 · 動作最高到「A1 草稿」');
});

test('a fixed ask-only Agent: automatic is A0, so 「進階」 offers no lower action level', () => {
  const asker = { id: 'agt_ask', name: '只能問', kind: 'team', my_use: 'ask', runtime: 'cloud', position: 'inner' } as Agent;
  const html = renderToStaticMarkup(<StaffChat agents={state([asker])} channels={[]} context={{}} fixedAgent={asker}
    subscribe={() => () => undefined} />);
  expect(optionsOf(html, '動作等級')).toEqual(['自動（最高 A0 提問）']);
});

test('FAKE 幕僚: no level is min(A1, my use) per Agent; a level given is kept', async () => {
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 10 });
  const list = await api.agents();
  const assignable = list.find(item => item.name === '產品經理');
  const askOnly = list.find(item => item.name === '程式審查員');
  if (!assignable || !askOnly) throw new Error('fake agents missing');
  const both = await api.staffRequest({ body: `${agentToken(assignable)} ${agentToken(askOnly)} 看一下` });
  expect(new Map(both.tasks.map(task => [task.agent_id, task.handoff.action_level])))
    .toEqual(new Map([[assignable.id, 'A1'], [askOnly.id, 'A0']]));
  const lowered = await api.staffRequest({ body: `${agentToken(assignable)} 看一下`, action_level: 'A0' });
  expect(lowered.tasks.map(task => task.handoff.action_level)).toEqual(['A0']);
});
