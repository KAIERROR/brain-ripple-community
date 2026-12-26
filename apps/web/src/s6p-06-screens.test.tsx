import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { defaultTierLabels, tierChangeRecord } from '@brain-ripple/contracts/members';

import { slashOutcome } from './agent-thread/slash.ts';
import { actionPromise } from './agent-thread/thread-model.ts';
import { httpDmApi } from './agent-thread/dm-api.ts';
import type { AgentsApi } from './agents-api.ts';
import { DemoBadge, NewAgent, positionChoices } from './agents-views.tsx';
import { CharacterLimit } from './composer/rich-input.tsx';
import { peerLeft } from './conversation.tsx';
import { httpKbApi, kbUnavailableText } from './kb-api.ts';
import type { TierChange } from './members-api.ts';
import { assignablePositions, changeSummary, TierTable } from './members-views.tsx';
import type { AgentsState } from './use-agents.ts';

afterEach(() => { vi.unstubAllGlobals(); });

test('權 10: the tier table follows the position model, not 「開放給外圈」', () => {
  expect(assignablePositions('core', ['core', 'inner', 'outer', 'guest'])).toEqual(['core', 'inner', 'outer', 'guest']);
  expect(assignablePositions('inner', ['core', 'inner', 'outer', 'guest'])).toEqual(['inner', 'outer', 'guest']);
  expect(assignablePositions('guest', ['core', 'inner', 'outer', 'guest'])).toEqual(['guest']);
  // A hidden tier is never named.
  expect(assignablePositions('core', ['core', 'inner', 'outer'])).toEqual(['core', 'inner', 'outer']);
  const html = renderToStaticMarkup(<TierTable settings={undefined} />);
  expect(html).toContain('交辦公司 Agent（A0–A2）：Agent 職位是');
  expect(html).toContain(`<td>${defaultTierLabels.outer}、${defaultTierLabels.guest}</td>`);
  expect(html).toContain(`職位是${defaultTierLabels.inner}、${defaultTierLabels.outer}、${defaultTierLabels.guest}的`);
  expect(html).toContain(`只有開了「${defaultTierLabels.guest}可提問」`);
  expect(html).not.toContain('開放給外圈');
  expect(html).not.toContain('全部公司 Agent');
});

const change = (extra: Record<string, unknown>): TierChange => tierChangeRecord.parse({
  id: 'tch_1', kind: 'downgrade', target_id: 'usr_bob', target_name: 'Bob', from_tier: 'core', to_tier: 'inner',
  requested_by: 'usr_alice', requested_by_name: 'Alice', status: 'pending_confirmation',
  created_at: '2026-12-05T00:00:00Z', expires_at: '2026-12-12T00:00:00Z', ...extra,
});

test('權 3: a person\'s core change applies at once (no request); a company agent\'s promotion still reads as one', () => {
  const agent = { ...change({}), kind: 'promote', subject: 'agent', target_id: 'agt_pm', target_name: 'PM', from_tier: 'outer', to_tier: 'inner' } as TierChange;
  expect(changeSummary(agent, undefined)).toBe(`Alice 提議將公司 Agent「PM」從 ${defaultTierLabels.outer} 升為 ${defaultTierLabels.inner}`);
});

const agents = { api: {}, isAdmin: true, permissions: { manage_team_agents: true } } as unknown as AgentsState;
const channels = [{ id: 'chn_1', name: '產品', my_role: 'owner' }] as never;

test('權 11 / 私 15: a company agent needs a position; cloud cannot be picked; no 「開放給外圈」 or approve grants', () => {
  const html = renderToStaticMarkup(<NewAgent agents={agents} kind="team" channels={channels} members={[]} onNavigate={vi.fn()} />);
  expect(html).toContain('職位（必選）');
  expect(html.match(/<input type="radio" required="" name="position"/g)).toHaveLength(4);
  expect(html).not.toMatch(/name="position"[^>]*checked/);
  expect(html).not.toContain('開放給外圈');
  expect(html).not.toContain('可以核准（A0–A3）');
  expect(html).not.toContain('<option value="channel">');
  expect(html).toMatch(/<input type="radio"[^>]*disabled=""[^>]*name="runtime"[^>]*\/>\s*雲端：不開放|<input type="radio"[^>]*name="runtime"[^>]*disabled=""[^>]*\/>\s*雲端：不開放/);
  expect(html).not.toContain('<option value="mock">');
});

test('positions use the workspace\'s tier names and leave hidden tiers out', () => {
  const settings = {
    tier_labels: { core: '核心圈', inner: '內圈', outer: '夥伴QA', guest: '更外圈' }, hidden_tiers: ['guest' as const], admin_user_id: null,
  };
  expect(positionChoices(settings).map(choice => [choice.tier, choice.label, choice.hint])).toEqual([
    ['core', '核心圈', '只有核心圈能交辦；要第二位核心圈確認'],
    ['inner', '內圈', '內圈以上能交辦；要第二位核心圈確認'],
    ['outer', '夥伴QA', '夥伴QA以上能交辦'],
  ]);
  const html = renderToStaticMarkup(<NewAgent agents={agents} kind="team" channels={channels} members={[]} onNavigate={vi.fn()} settings={settings} />);
  expect(html.match(/<input type="radio" required="" name="position"/g)).toHaveLength(3);
  expect(html).toContain('夥伴QA<span class="muted">：夥伴QA以上能交辦</span>');
  expect(html).not.toContain(`>${defaultTierLabels.outer}<`);
  // The hidden guest tier is never named, also not in 「…可以提問」.
  expect(html).not.toContain('更外圈');
  // Before the settings load: the default names, all four tiers.
  expect(positionChoices(undefined).map(choice => choice.label)).toEqual(Object.values(defaultTierLabels));
});

test('私 15: an existing cloud agent is labelled 示範用', () => {
  expect(renderToStaticMarkup(<DemoBadge runtime="cloud" />)).toContain('示範用');
  expect(renderToStaticMarkup(<DemoBadge runtime="bridge" />)).toBe('');
});

test('私 6 (with): a DM whose other person is no longer a member is marked as left', () => {
  const members = [{ id: 'usr_alice' }, { id: 'usr_bob' }];
  expect(peerLeft(['usr_alice', 'usr_bob'], 'usr_alice', members)).toBe(false);
  expect(peerLeft(['usr_alice', 'usr_carol'], 'usr_alice', members)).toBe(true);
  // Until the member list has loaded nobody counts as left.
  expect(peerLeft(['usr_alice', 'usr_carol'], 'usr_alice', [])).toBe(false);
  expect(peerLeft(['usr_alice', 'usr_bob'], 'usr_alice', members, { peer_left: true })).toBe(true);
  expect(peerLeft(['usr_alice', 'usr_carol'], 'usr_alice', members, { peer_left: false })).toBe(false);
});

test('a group DM is left only when every other person has gone', () => {
  const members = [{ id: 'usr_alice' }, { id: 'usr_bob' }];
  expect(peerLeft(['usr_alice', 'usr_bob', 'usr_carol'], 'usr_alice', members)).toBe(false);
  expect(peerLeft(['usr_alice', 'usr_carol', 'usr_dave'], 'usr_alice', members)).toBe(true);
});

test('私 3: composers show their limit, and the count near it', () => {
  expect(renderToStaticMarkup(<CharacterLimit length={10} limit={8000} />)).toContain('上限 8,000 字');
  expect(renderToStaticMarkup(<CharacterLimit length={9500} limit={10000} />)).toContain('9,500／10,000 字');
});

test('私 9: the composer line matches the action limit actually sent', () => {
  expect(actionPromise('ask')).toBe('只能問：不寫入、不對外');
  expect(actionPromise('A1')).toBe('只會讀和寫草稿，不會改動或對外');
  expect(actionPromise('A2')).toBe('可能改動公司內部資料，不會對外');
  expect(actionPromise('A3')).toBe('可能改動公司內部資料，也可能對外');
  for (const level of ['ask', 'A0', 'A1', 'A2'] as const) expect(actionPromise(level)).not.toContain('先問你');
});

test('私 21: the DM names the data level the server worked out for this person and agent', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
    mode: 'assign', my_use: 'assign', action_level: 'A1', max_data_level: 'confidential', data_level: 'internal', can_raise: true,
  }))));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  const limits = await dm.limits('agt_pm');
  const outcome = slashOutcome('/level', { current: undefined, busy: false, statusName: '', limits, data: 'internal' });
  expect(outcome).toEqual({ kind: 'hint', clear: true, text: '動作上限：A1 讀與草稿。資料等級：這一則最高到「內部」，這段對話上限「機密」。' });
});

test('權 26: the knowledge list says permissions cannot be checked on 503, not 「Google 登入」', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 503 }))));
  await expect(httpKbApi.tree()).rejects.toThrow(kbUnavailableText);
});
