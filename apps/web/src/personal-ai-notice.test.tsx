import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { agentToken } from './agent-mentions.ts';
import { ChannelThreadNotice, PersonalAiNotice, backgroundChannelLevel, channelThreadText, personalAiLabel, requestLevel, taskLevel, taskPersonalAiText } from './personal-ai-notice.tsx';

test('composer: only 機密 and 極機密, only when the work may run on the Bridge', () => {
  expect(renderToStaticMarkup(<PersonalAiNotice level="internal" runtime="bridge" />)).toBe('');
  expect(renderToStaticMarkup(<PersonalAiNotice level="public" />)).toBe('');
  expect(renderToStaticMarkup(<PersonalAiNotice level="secret" runtime="cloud" />)).toBe('');
  const dm = renderToStaticMarkup(<PersonalAiNotice level="confidential" runtime="bridge" />);
  expect(dm).toContain('role="note"');
  expect(dm).toContain('<strong>' + personalAiLabel + '</strong>：這則機密資料');
  // The 幕僚 does not know yet which Agents a request goes to: the sentence says when it applies.
  expect(renderToStaticMarkup(<PersonalAiNotice level="secret" />)).toContain('交給在 Brain Bridge 上執行的 Agent 時，<strong>' + personalAiLabel);
});

test('a background channel raises the request to the channel level at least; a higher choice stays', () => {
  const channels = [
    { id: 'chn_old', data_level: 'confidential' as const }, { id: 'chn_new', data_level: 'internal' as const },
    { id: 'chn_top', data_level: 'secret' as const },
  ];
  expect(requestLevel('internal', '', channels)).toBe('internal');
  expect(requestLevel('public', 'chn_old', channels)).toBe('confidential');
  expect(requestLevel('internal', 'chn_old', channels)).toBe('confidential');
  expect(requestLevel('secret', 'chn_old', channels)).toBe('secret');
  // A new channel defaults to 內部, so a 內部 request there is no longer lifted to 機密.
  expect(requestLevel('internal', 'chn_new', channels)).toBe('internal');
  expect(requestLevel('public', 'chn_new', channels)).toBe('internal');
  expect(requestLevel('internal', 'chn_top', channels)).toBe('secret');
  // A channel the list does not hold yet keeps the cautious 機密.
  expect(requestLevel('internal', 'chn_unknown', channels)).toBe('confidential');
  expect(backgroundChannelLevel(channels, 'chn_new')).toBe('internal');
});

test('task card: 將送到 before it runs, 已送到 after a personal account ran it; nothing for a company account or the cloud', () => {
  const task = (data: 'internal' | 'confidential' | 'secret', runtime: 'bridge' | 'cloud', account: 'personal' | 'company' | null) => ({
    handoff: { data_level: data } as never,
    executor: { runtime, bridge_id: null, engine: null, account, model_used: null },
  });
  expect(taskPersonalAiText(task('confidential', 'bridge', null))).toBe(personalAiLabel);
  expect(taskPersonalAiText(task('secret', 'bridge', 'personal'))).toBe('已送到你的個人 AI 帳號');
  expect(taskPersonalAiText(task('secret', 'bridge', 'company'))).toBeNull();
  expect(taskPersonalAiText(task('secret', 'cloud', null))).toBeNull();
  expect(taskPersonalAiText(task('internal', 'bridge', 'personal'))).toBeNull();
});

test('task card follows the level the task has now: raised while running is marked; never below the handoff', () => {
  const task = (handed: 'internal' | 'confidential', now: 'internal' | 'confidential' | 'secret' | undefined) => ({
    handoff: { data_level: handed } as never, data_level: now,
    executor: { runtime: 'bridge' as const, bridge_id: null, engine: null, account: 'personal' as const, model_used: null },
  });
  expect(taskPersonalAiText(task('internal', 'internal'))).toBeNull();
  expect(taskPersonalAiText(task('internal', 'confidential'))).toBe('已送到你的個人 AI 帳號');
  expect(taskPersonalAiText(task('internal', 'secret'))).toBe('已送到你的個人 AI 帳號');
  // An older server sends no data_level: the handoff's.
  expect(taskPersonalAiText(task('internal', undefined))).toBeNull();
  expect(taskPersonalAiText(task('confidential', undefined))).toBe('已送到你的個人 AI 帳號');
  // Never below the handoff, whatever comes back.
  expect(taskLevel(task('confidential', 'internal'))).toBe('confidential');
});

test('channel: my own 幕僚 gets the sentence whatever the list of Agents holds; someone else\'s gets none', () => {
  const mine = { id: 'agt_staff_alice', name: '幕僚', kind: 'staff', owner_id: 'usr_alice' } as const;
  const bobs = { id: 'agt_staff_bob', name: '幕僚', kind: 'staff', owner_id: 'usr_bob' } as const;
  const cloud = { id: 'agt_cloud', kind: 'team', runtime: 'cloud' } as const;
  const bridge = { id: 'agt_bridge', kind: 'team', runtime: 'bridge' } as const;
  const notice = (agents: Parameters<typeof ChannelThreadNotice>[0]['agents'], mentioned: typeof mine | typeof bobs, own: typeof mine | typeof bobs = mine) =>
    renderToStaticMarkup(<ChannelThreadNotice text={agentToken(mentioned) + ' 幫我整理'} agents={agents} ownStaff={{ agent: own, me: 'usr_alice' }} />);
  const sentence = '交給在 Brain Bridge 上執行的 Agent 時，<strong>' + personalAiLabel + '</strong>：' + channelThreadText;
  for (const agents of [[], [cloud], [cloud, bridge]]) {
    expect(notice(agents, mine)).toContain(sentence);
    expect(notice(agents, bobs)).toBe('');
    expect(notice(agents, bobs, bobs)).toBe('');
  }
});
