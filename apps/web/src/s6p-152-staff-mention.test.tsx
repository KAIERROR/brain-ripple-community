import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { agentToken, matchAgents, matchOwnStaff } from './agent-mentions.ts';
import { withShownName } from './agent-name.ts';
import { AgentText } from './agent-text.tsx';
import type { Agent } from './agents-api.ts';
import { mentionOf } from './composer/rich-input.tsx';
import { composerCandidates } from './conversation.tsx';

const time = '2026-12-11T01:00:00.000Z';
const agent = (id: string, name: string, kind: Agent['kind'], owner = 'usr_alice', extra: Partial<Agent> = {}): Agent => ({
  id, tenant_id: 'tnt_x', kind, name, avatar: null, owner_id: owner, runtime: 'bridge', model: { engine: 'claude', model: '' },
  scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: name, skills: [], examples: [] },
  home_channel_id: null, status: 'idle', template_id: null, created_at: time, updated_at: time, my_use: 'approve', ...extra,
});
// As use-agents.ts hands it over: 「我的幕僚」, whatever the server calls it.
const myStaff = withShownName(agent('agt_staff_alice', '幕僚 Agent', 'staff'));
const bobStaff = withShownName(agent('agt_staff_bob', '幕僚 Agent', 'staff', 'usr_bob'));
const pm = agent('agt_pm', '產品經理', 'team', 'usr_alice', { my_use: 'assign' });
const members: Parameters<typeof composerCandidates>[1] = [{ id: 'usr_carol', name: 'Carol', image: null }];
const names = (list: { name: string; note?: string | undefined }[]) => list.map(item => item.name + (item.note ? '｜' + item.note : ''));

test('a channel lists my own 幕僚 after the members, as 我的幕僚', () => {
  expect(names(composerCandidates('channel', members, [pm], { agent: myStaff, me: 'usr_alice' }, ''))).toEqual([
    'Carol', '我的幕僚｜可交辦', '產品經理｜公司 Agent · 可交辦',
  ]);
  expect(names(composerCandidates('channel', members, [pm], { agent: myStaff, me: 'usr_alice' }, '幕僚'))).toEqual(['我的幕僚｜可交辦']);
  const picked = composerCandidates('channel', [], [], { agent: myStaff, me: 'usr_alice' }, '')[0];
  expect(picked?.id).toBe('agt_staff_alice');
});

test('a picked 幕僚 is written as 幕僚, never 「@我的幕僚」', () => {
  const picked = composerCandidates('channel', members, [pm], { agent: myStaff, me: 'usr_alice' }, '幕僚')[0];
  expect(picked?.name).toBe('我的幕僚');
  if (!picked) return;
  const { id, label } = mentionOf(picked);
  const html = renderToStaticMarkup(<AgentText text={agentToken({ id, name: label }) + ' 請整理驗收清單'} me="usr_alice" />);
  expect(html).toContain('@幕僚<');
  expect(html).not.toContain('我的幕僚');
  // Everyone else keeps the name the menu shows.
  expect(mentionOf({ id: 'usr_carol', name: 'Carol' })).toEqual({ id: 'usr_carol', label: 'Carol' });
});

test("someone else's 幕僚 is never listed, and the Agent list keeps 幕僚 out", () => {
  expect(names(composerCandidates('channel', [], [pm], { agent: bobStaff, me: 'usr_alice' }, ''))).toEqual(['產品經理｜公司 Agent · 可交辦']);
  // A 幕僚 among the company Agents (whoever's) is still left out of that part of the menu.
  expect(names(composerCandidates('channel', [], [pm, myStaff, bobStaff], undefined, ''))).toEqual(['產品經理｜公司 Agent · 可交辦']);
  expect(matchOwnStaff([myStaff, bobStaff, pm], 'usr_alice', '')).toEqual([myStaff]);
  expect(matchOwnStaff([bobStaff], 'usr_alice', '')).toEqual([]);
  // DMs, messages to the 幕僚 and Agent DMs use matchAgents: no 幕僚 there (agent-mentions.ts rule kept).
  expect(matchAgents([myStaff, pm], '')).toEqual([pm]);
});
