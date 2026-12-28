import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import type { Agent, AgentTask, StaffMessage } from '../agents-api.ts';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import { AgentDm } from './agent-dm.tsx';
import { ComposerMenu, levelsText } from './chat-parts.tsx';

const agent = {
  id: 'agt_layout', name: '版面測試', kind: 'personal', my_use: 'approve', runtime: 'bridge', position: 'inner',
  capability: { summary: '本機測試', skills: [], examples: [] },
} as unknown as Agent;
const at = '2026-12-11T01:00:00.000Z';

function open(task?: Partial<AgentTask>) {
  const staff = task ? [{
    id: 'stm_1', owner_id: 'usr_alice', agent_id: agent.id, role: 'user', body: '整理', task_id: 'tsk_1', approval_id: null, created_at: at,
  } as unknown as StaffMessage] : [];
  const tasks = new Map(task ? [['tsk_1', {
    id: 'tsk_1', agent_id: agent.id, origin_user_id: 'usr_alice', created_at: at, updated_at: at, request_id: 'req_1',
    status: 'running', progress: '', result: null, error: null, executor: { account: 'personal' },
    handoff: {
      data_level: 'internal', action_level: 'A1', context: { message_ids: [], source_ids: [] },
      task: { title: '整理', instructions: '整理', expected_output: '' },
    }, ...task,
  } as unknown as AgentTask]] : []);
  const agents = {
    agents: [agent], agentMap: new Map([[agent.id, agent]]), tasks, openTasks: [], staff, approvals: [], loaded: true, resync: 0,
    remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), settle: vi.fn(), reloadAgents: vi.fn(),
    api: createMockAgents({ id: 'usr_alice', name: 'Alice' }),
  } as unknown as AgentsState;
  return renderToStaticMarkup(<AgentDm agents={agents} agent={agent} job="整理資料" channels={[]} me="usr_alice"
    subscribe={() => () => undefined} onSettings={() => undefined} />);
}
/** What is in the page without opening a menu. */
const inSight = (html: string) => html.replace(/<div id="[^"]*" class="composer-panel" role="group" aria-label="[^"]*" hidden="">.*?<\/div><\/div>/g, '');

test('the levels button says 自動 only while nothing is lowered, and names each limit that is', () => {
  expect(levelsText({})).toBe('自動判斷權限');
  expect(levelsText({ data: '', action: '' })).toBe('自動判斷權限');
  expect(levelsText({ data: '公開' })).toBe('資料最高到公開');
  expect(levelsText({ action: 'A0 只回答' })).toBe('動作最高到 A0 只回答');
  expect(levelsText({ data: '公開', action: 'A0 只回答' })).toBe('資料最高到公開、動作最高到 A0 只回答');
});

test('a composer menu starts closed, says so, and keeps its fields in the page', () => {
  const html = renderToStaticMarkup(<ComposerMenu label="加入內容"><input name="kept" /></ComposerMenu>);
  expect(html).toContain('aria-label="加入內容"');
  expect(html).toContain('aria-expanded="false"');
  const id = /aria-controls="([^"]*)"/.exec(html)?.[1];
  expect(html).toContain(`<div id="${id ?? 'missing'}" class="composer-panel" role="group" aria-label="加入內容" hidden=""><input name="kept"/></div>`);
});

test('the conversation shows the name, the job and 送出; the levels and the background channel wait in the menus', () => {
  const html = open();
  expect(html).toMatch(/<h1 aria-label="私訊：版面測試">[\s\S]*<span class="chat-name">版面測試<\/span><\/h1>/);
  expect(html).toContain('整理資料');
  expect(html).toContain('aria-label="Agent 設定"');
  const seen = inSight(html);
  expect(seen).toContain('aria-label="送出"');
  expect(seen).toContain('自動判斷權限');
  for (const label of ['動作上限', '資料等級', '背景頻道']) {
    expect(html).toContain('<label>' + label);
    expect(seen).not.toContain('<label>' + label);
  }
});

test('while the Agent works, 停止 is in sight without opening a menu and takes the place of 送出', () => {
  const working = inSight(open({ status: 'running' }));
  expect(working).toMatch(/<button type="button" class="danger">停止<\/button>/);
  expect(working).toContain('>排入</button>');
  expect(working).not.toContain('aria-label="送出"');
  const done = inSight(open({ status: 'succeeded', result: '好了' }));
  expect(done).not.toContain('>停止</button>');
  expect(done).toContain('aria-label="送出"');
});

test('the levels menu says an outside action shows an approval card, and that a tool or App allowed before may not ask again', () => {
  expect(open()).toContain('A3 對外動作會跳核准卡；你先前允許過的工具或 App，可能不再問。');
});
