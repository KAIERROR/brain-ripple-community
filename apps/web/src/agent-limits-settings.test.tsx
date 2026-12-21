import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { agentLimitsMe } from '@brain-ripple/contracts/a2a';
import type { AgentLimitsMe } from '@brain-ripple/contracts/a2a';

import {
  acceptLabel, acceptUnusedText, AgentA2aSettingsView, AgentLimitNoticesView, companyStreakText, pauseAllLabel, showsA2aSettings, streakText,
} from './agent-a2a-settings.tsx';
import type { AgentA2aSettingsViewProps } from './agent-a2a-settings.tsx';
import { httpAgentsApi } from './agents-api.ts';
import { ApiFailure } from './api.ts';
import { createMockAgents } from './mock-agents.ts';

const me = 'usr_alice';
const at = '2026-12-04T02:00:00.000Z';
const limits = (extra: Partial<AgentLimitsMe> = {}): AgentLimitsMe => ({
  agents: [{ agent_id: 'agt_a', today: 12, limit: 15 }, { agent_id: 'agt_b', today: 0, limit: 15 }],
  mine: { today: 21, hour: 3 }, streak_days: 0, reminder: false, my_pauses: [], ...extra,
});
const view = (props: Partial<AgentA2aSettingsViewProps> = {}) => renderToStaticMarkup(
  <AgentA2aSettingsView limits={limits()} agentId="agt_a" accept busy={false} error="" onAccept={vi.fn()}
    onPauseAll={vi.fn()} onResume={vi.fn()} onRetry={vi.fn()} {...props} />,
);
const notices = (found: AgentLimitsMe | undefined) => renderToStaticMarkup(<AgentLimitNoticesView limits={found} />);

afterEach(() => { vi.unstubAllGlobals(); });

test('only my own 幕僚 and personal Agents show the settings: not another person’s, not a company Agent', () => {
  expect(showsA2aSettings({ kind: 'personal', owner_id: me }, me)).toBe(true);
  expect(showsA2aSettings({ kind: 'staff', owner_id: me }, me)).toBe(true);
  expect(showsA2aSettings({ kind: 'personal', owner_id: 'usr_bob' }, me)).toBe(false);
  expect(showsA2aSettings({ kind: 'team', owner_id: me }, me)).toBe(false);
  expect(showsA2aSettings({ kind: 'personal', owner_id: '' }, '')).toBe(false);
});

test('the page shows the switch, this Agent’s 今天 12／15 則 and my total 21／30 則', () => {
  const html = view();
  expect(html).toContain(acceptLabel);
  expect(html).toContain('目前還用不到');
  expect(html).toMatch(/role="switch"[^>]*checked=""/);
  expect(html).toContain('今天 12／15 則');
  expect(html).toContain('今天 21／30 則');
  expect(html).toContain(pauseAllLabel);
  expect(html).not.toContain('已到上限');
});

test('switched off reads 不接受; 0 today is the empty state; at the limit says so', () => {
  const off = view({ agentId: 'agt_b', accept: false });
  expect(off).toContain('role="switch"');
  expect(off).not.toMatch(/role="switch"[^>]*checked=""/);
  expect(off).toContain('不接受');
  expect(off).toContain(acceptUnusedText);
  expect(off).toContain('今天還沒有回別人的 Agent（上限 15 則）');
  const full = view({ limits: limits({ agents: [{ agent_id: 'agt_a', today: 15, limit: 15 }], mine: { today: 30, hour: 0 } }) });
  expect(full).toContain('今天 15／15 則，已到上限');
  expect(full).toContain('今天 30／30 則，已到上限');
});

test('no switch for a 幕僚 (the API answers null) or before the Agent is read; usage and the pause still show', () => {
  for (const accept of [null, undefined]) {
    const html = view({ accept });
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain(acceptLabel);
    expect(html).not.toContain(acceptUnusedText);
    expect(html).toContain('今天 12／15 則');
    expect(html).toContain(pauseAllLabel);
  }
});

test('paused: says so with 全部恢復 instead of 暫停我所有 Agent; loading, failed and save errors show', () => {
  const paused = view({ limits: limits({ my_pauses: [{ id: 'aps_1', agent_id: null, paused_at: at }] }) });
  expect(paused).toContain('已暫停你所有 Agent');
  expect(paused).toContain('全部恢復');
  expect(paused).not.toContain(pauseAllLabel);
  expect(view({ limits: 'loading' })).toContain('載入中…');
  expect(view({ limits: 'failed' })).toContain('用量讀不到，請再試一次');
  expect(view({ error: '設定沒有存好，請再試一次' })).toContain('設定沒有存好，請再試一次');
});

test('a pause of one Agent shows on that Agent’s page only; a server without my_pauses gets neither state nor button', () => {
  const one = limits({ my_pauses: [{ id: 'aps_2', agent_id: 'agt_a', paused_at: at }] });
  expect(view({ limits: one })).toContain('恢復這個 Agent');
  expect(view({ limits: one })).toContain(pauseAllLabel);
  const other = view({ limits: one, agentId: 'agt_b' });
  expect(other).not.toContain('恢復');
  expect(other).toContain(pauseAllLabel);
  const unknown = limits();
  delete unknown.my_pauses;
  expect(view({ limits: unknown })).not.toContain(pauseAllLabel);
  expect(view({ limits: unknown })).not.toContain('恢復');
});

test('home: the card follows the server’s reminder and offers no 自動調高; the company line only when it answers one', () => {
  expect(notices(limits({ streak_days: 2 }))).toBe('');
  expect(notices(undefined)).toBe('');
  expect(notices(limits({ company: { streak_days: 2, reminder: false } }))).toBe('');
  const card = notices(limits({ streak_days: 3, reminder: true }));
  expect(streakText).toBe('你的 Agent 連續 3 天碰到上限，請檢查設定');
  expect(card).toContain(streakText);
  expect(card).not.toContain(companyStreakText);
  expect(card).not.toContain('調高');
  expect(card).not.toContain('<button');
  const company = notices(limits({ company: { streak_days: 4, reminder: true } }));
  expect(company).toContain('公司 Agent 連續 3 天碰到上限，請檢查設定');
  expect(company).not.toContain(streakText);
});

test('mock: 21／30 in all, the switch and the pause are kept, and only a personal Agent of mine has the switch', async () => {
  const api = createMockAgents({ id: me, name: '假資料使用者' }, { stepMs: 0 });
  const a2a = api.a2a;
  if (!a2a) throw new Error('mock has no a2a');
  const list = await api.agents();
  const first = agentLimitsMe.parse(await a2a.limits());
  expect(first.mine.today).toBe(21);
  expect([first.streak_days, first.reminder, first.my_pauses]).toEqual([3, true, []]);
  expect(first.agents.map(row => row.agent_id)).toEqual(list.filter(agent => agent.owner_id === me).map(agent => agent.id));
  const of = (kind: string) => {
    const found = list.find(agent => agent.kind === kind);
    if (!found) throw new Error('no ' + kind + ' agent');
    return found.id;
  };
  expect((await api.agent(of('personal'))).accept_agent_questions).toBe(true);
  expect((await a2a.setAccept(of('personal'), false)).accept_agent_questions).toBe(false);
  expect((await api.agent(of('personal'))).accept_agent_questions).toBe(false);
  for (const kind of ['staff', 'team']) {
    expect((await api.agent(of(kind))).accept_agent_questions).toBeNull();
    await expect(a2a.setAccept(of(kind), false)).rejects.toBeInstanceOf(ApiFailure);
  }
  await a2a.pauseAll();
  await a2a.pauseAll();
  const pauses = agentLimitsMe.parse(await a2a.limits()).my_pauses ?? [];
  expect(pauses.map(pause => pause.agent_id)).toEqual([null]);
  await a2a.resume(pauses[0]?.id ?? '');
  expect((await a2a.limits()).my_pauses).toEqual([]);
});

test('the real client: reads with GET only, turns the switch alone with PATCH, pauses as owner and lifts by id', async () => {
  const detail = { ...await createMockAgents({ id: 'usr_alice', name: '假資料使用者' }, { stepMs: 0 }).agents()
    .then(list => list.find(agent => agent.kind === 'personal')), system_prompt: '假資料。', grants: null };
  const calls: { method: string; path: string; body?: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, path, ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) as unknown }) });
    if (method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
    const answer = method === 'POST' ? { id: 'aps_1' } : method === 'PATCH' ? { ...detail, accept_agent_questions: false } : limits();
    return Promise.resolve(Response.json(answer));
  }));
  const a2a = httpAgentsApi.a2a;
  if (!a2a) throw new Error('the real client has no a2a');
  expect(await a2a.limits()).toEqual(limits());
  expect((await a2a.setAccept('agt_a', false)).accept_agent_questions).toBe(false);
  await a2a.pauseAll();
  await a2a.resume('aps_1');
  expect(calls).toEqual([
    { method: 'GET', path: '/api/agent-limits/me' },
    { method: 'PATCH', path: '/api/agents/agt_a', body: { accept_agent_questions: false } },
    { method: 'POST', path: '/api/agent-pauses', body: { scope: 'owner' } },
    { method: 'DELETE', path: '/api/agent-pauses/aps_1' },
  ]);
});
