import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { agentToken, matchAgents, matchOwnStaff } from './agent-mentions.ts';
import { withShownName } from './agent-name.ts';
import { AgentText } from './agent-text.tsx';
import type { Agent } from './agents-api.ts';
import { mentionOf } from './composer/rich-input.tsx';
import { composerCandidates } from './conversation.tsx';
import { ChannelThreadNotice, channelThreadText, personalAiLabel } from './personal-ai-notice.tsx';

const time = '2026-12-11T01:00:00.000Z';
const agent = (id: string, name: string, kind: Agent['kind'], owner = 'usr_alice', extra: Partial<Agent> = {}): Agent => ({
  id, tenant_id: 'tnt_x', kind, name, avatar: null, title: null, owner_id: owner, runtime: 'bridge', model: { engine: 'claude', model: '' },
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

test('the composer says my own 幕僚 may hand the topic to my AI account; someone else\'s says nothing', () => {
  const notice = (text: string, own: Agent = myStaff) =>
    renderToStaticMarkup(<ChannelThreadNotice text={text} agents={[pm]} ownStaff={{ agent: own, me: 'usr_alice' }} />);
  const when = '交給在 Brain Bridge 上執行的 Agent 時，';
  const sentence = '<strong>' + personalAiLabel + '</strong>：' + channelThreadText;
  const viaStaff = notice(agentToken(myStaff) + ' 幫我整理');
  expect(viaStaff).toContain(when + sentence);
  expect(viaStaff).toContain('role="note"');
  // With a company Agent on the Brain Bridge in the same text it is certain: that sentence, once.
  const both = notice(agentToken(myStaff) + ' ' + agentToken(pm));
  expect(both).toContain(sentence);
  expect(both).not.toContain(when);
  expect(both.split(personalAiLabel)).toHaveLength(2);
  expect(notice(agentToken(bobStaff) + ' 幫我整理')).toBe('');
  expect(notice(agentToken(bobStaff) + ' 幫我整理', bobStaff)).toBe('');
  expect(notice('@[同事](usr_carol) 你看一下')).toBe('');
});

test('with no company Agent on the Brain Bridge in the list, my own 幕僚 has none to hand it to: no sentence', () => {
  const notice = (agents: Agent[]) => renderToStaticMarkup(
    <ChannelThreadNotice text={agentToken(myStaff) + ' 幫我整理'} agents={agents} ownStaff={{ agent: myStaff, me: 'usr_alice' }} />);
  const cloud = agent('agt_cloud', '雲端助理', 'team', 'usr_alice', { runtime: 'cloud' });
  expect(notice([])).toBe('');
  expect(notice([cloud])).toBe('');
  // My own Agent takes no work from the 幕僚.
  expect(notice([cloud, agent('agt_mine', '我的助理', 'personal')])).toBe('');
  expect(notice([cloud, pm])).toContain(personalAiLabel);
});
