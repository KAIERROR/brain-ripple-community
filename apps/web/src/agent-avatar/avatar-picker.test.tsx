import { agentRecord } from '@brain-ripple/contracts/agents';
import type { Agent } from '@brain-ripple/contracts/agents';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import type { AgentCreateInput } from '../agents-api.ts';
import { httpAgentsApi } from '../agents-api.ts';
import { createMockAgents } from '../mock-agents.ts';
import { Sidebar } from '../sidebar.tsx';
import { AgentAvatarSettings, avatarChange, AvatarPicker } from './avatar-picker.tsx';
import { avatarFor, defaultAvatarFor, sharedAvatars } from './codes.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const time = '2026-12-09T01:00:00.000Z';
const agent = (extra: Partial<Agent> = {}): Agent => ({
  id: 'agt_mine', tenant_id: 'tnt_x', kind: 'personal', name: '研究助理', avatar: null, title: null, owner_id: 'usr_alice', runtime: 'bridge',
  model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
  capability: { summary: '研究助理', skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
  created_at: time, updated_at: time, my_use: 'approve', ...extra,
});
const nothing = () => { /* rendering only */ };
const requests = () => {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push({ method: init.method ?? 'GET', path, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify({ ...agent(), system_prompt: '假資料。', grants: null }), { status: 200 }));
  });
  return calls;
};

test('the picker is one radio group: 「形象 2」to「形象 12」, the pick checked and shown large; the tiles stay still', () => {
  const markup = renderToStaticMarkup(<AvatarPicker value="av03" onChange={nothing} />);
  const radios = [...markup.matchAll(/<input type="radio"[^>]*>/g)].map(found => found[0]);
  expect(radios).toHaveLength(11);
  sharedAvatars.forEach((code, index) => {
    expect(radios[index]).toContain('name="avatar"');
    expect(radios[index]).toContain(`value="${code}"`);
    expect(radios[index]).toContain(`aria-label="形象 ${String(index + 2)}"`);
    expect(radios[index]?.includes('checked=""')).toBe(code === 'av03');
  });
  expect(markup).toContain('<legend>形象</legend>');
  expect(markup).toMatch(/class="avatar-preview"><span class="agent-avatar av-xl" data-avatar="av03"/);
  for (const code of sharedAvatars) expect(markup).toContain(`<span class="agent-avatar av-lg" data-avatar="${code}"`);
  for (const label of markup.matchAll(/aria-label="([^"]*)"/g)) expect(label[1]).not.toMatch(/ripple/i);
});

test("the staff Agent's look is not offered, and an Agent that already has it keeps it", () => {
  const old = agent({ avatar: 'av01' });
  const markup = renderToStaticMarkup(<AvatarPicker value="av01" onChange={nothing} agentId={old.id} />);
  expect(markup).not.toContain('value="av01"');
  expect(markup).not.toContain('aria-label="形象 1"');
  expect(markup).not.toContain('checked=""');
  expect(markup).toMatch(/class="avatar-preview"><span class="agent-avatar av-xl" data-avatar="av01"/);
  const renamed = { ...old, name: '改過的名字' };
  expect(avatarFor(renamed)).toBe('av01');
  expect(avatarChange(old, 'av01')).toBeUndefined();
  expect(avatarChange(old, 'av05')).toBe('av05');
});

test('nothing picked in the create form: no radio is checked and the form says it is given one', () => {
  const markup = renderToStaticMarkup(<AvatarPicker value={null} onChange={nothing} />);
  expect(markup).not.toContain('checked=""');
  expect(markup).toContain('目前：<strong>自動分配</strong>');
});

test('creating sends the picked code; with nothing picked no avatar is sent at all', async () => {
  const calls = requests();
  const input: AgentCreateInput = {
    kind: 'personal', name: '研究助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '研究助理', skills: [], examples: [] },
  };
  await httpAgentsApi.createAgent({ ...input, avatar: 'av07' });
  await httpAgentsApi.createAgent(input);
  expect(calls.map(call => call.method + ' ' + call.path)).toEqual(['POST /api/agents', 'POST /api/agents']);
  expect(calls[0]?.body).toHaveProperty('avatar', 'av07');
  expect(calls[1]?.body).not.toHaveProperty('avatar');
});

test('an edit sends only a changed picture, and then the avatar alone', async () => {
  const picked = agent({ avatar: 'av03' });
  expect(avatarChange(picked, null)).toBeUndefined();
  expect(avatarChange(picked, 'av03')).toBeUndefined();
  expect(avatarChange(picked, 'av08')).toBe('av08');
  // No pick yet: the default is what is shown, so picking that same one changes nothing.
  const fallback = defaultAvatarFor('agt_mine', agent().kind);
  const other = sharedAvatars.find(code => code !== fallback) ?? 'av01';
  expect(avatarChange(agent(), fallback)).toBeUndefined();
  expect(avatarChange(agent(), other)).toBe(other);
  const calls = requests();
  await httpAgentsApi.updateAvatar?.('agt_mine', 'av08');
  expect(calls).toEqual([{ method: 'PATCH', path: '/api/agents/agt_mine', body: { avatar: 'av08' } }]);
});

test('an Agent whose code this page does not know: leaving 形象 alone sends no avatar, so the server keeps its value', () => {
  // The server's list is newer (av13): the record reads as null here and the default picture is shown.
  const newer = agentRecord.parse({ ...agent(), avatar: 'av13' });
  expect(agentRecord.parse({ ...agent(), avatar: 'av12' }).avatar).toBe('av12');
  expect(newer.avatar).toBeNull();
  const shown = defaultAvatarFor(newer.id, newer.kind);
  // 更換形象 opens with the shown picture checked; saving it as it is has nothing to send (儲存 stays disabled).
  expect(avatarChange(newer, shown)).toBeUndefined();
  expect(avatarChange(newer, null)).toBeUndefined();
  const closed = renderToStaticMarkup(<AgentAvatarSettings agent={newer} onSave={() => Promise.resolve()} />);
  expect(closed).toContain('<h2 id="agent-avatar-heading">形象</h2>');
  expect(closed).toContain('更換形象');
  expect(closed).not.toContain('type="radio"');
});

test('the preview API keeps a picked avatar and changes it', async () => {
  const api = createMockAgents({ id: 'usr_1', name: '假資料使用者' });
  const created = await api.createAgent({
    kind: 'personal', name: '形象測試', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '假資料', skills: [], examples: [] }, avatar: 'av02',
  });
  expect(created.avatar).toBe('av02');
  expect((await api.updateAvatar?.(created.id, 'av08'))?.avatar).toBe('av08');
  expect((await api.agent(created.id)).avatar).toBe('av08');
});

test('the sidebar shows each Agent\'s picture before its name, in the Agent list and at the DM entries, and no list moves, busy or not (e2e s6p-89.spec.ts proves it in a real browser)', () => {
  const mine = agent({ avatar: 'av05' });
  const team = agent({ id: 'agt_pm', name: '產品經理', kind: 'team', status: 'busy' });
  const render = (section: 'agents' | 'chat') => renderToStaticMarkup(
    <Sidebar route={{ view: 'home' }} section={section} me="usr_alice" channels={[]} dms={[]} members={new Map()} unread={new Map()}
      myAgents={[mine]} companyAgents={[team]} onNavigate={vi.fn()} />);
  for (const section of ['agents', 'chat'] as const) {
    const markup = render(section);
    expect(markup, section).toMatch(section === 'agents'
      ? /<span class="avatar-wrap"><span class="agent-avatar av-lg" data-avatar="av05" aria-hidden="true"><img src="[^"]*av05[^"]*" alt="" draggable="false"\/><\/span><\/span><span class="agent-line-text"><span class="agent-line-top"><span id="[^"]+" class="label agent-name">研究助理/
      : /<span class="agent-avatar av-sm" data-avatar="av05" aria-hidden="true"><img src="[^"]*av05[^"]*" alt="" draggable="false"\/><\/span><span class="agent-row-text"><span class="label">研究助理/);
    expect(markup, section).toContain(`data-avatar="${defaultAvatarFor('agt_pm')}"`);
    // Server render counts as reduced motion: nothing moves.
    expect(markup, section).not.toContain('av-moving');
  }
});
