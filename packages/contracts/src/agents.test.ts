import { expect, test } from 'vitest';
import { handoff } from './a2a.ts';
import { agentCreate, agentNameReserved, agentNameReservedMessage, agentUpdate } from './agents.ts';
import { bridgeEvent, completeRequest, eventsRequest } from './bridge.ts';
import { messageRecord } from './chat.ts';
import { aiAccountKind, aiMayProcess, dataLevel, maxHops, useAllows } from './policy.ts';

test('use levels cap the action level', () => {
  expect(useAllows('ask', 'A0')).toBe(true);
  expect(useAllows('ask', 'A1')).toBe(false);
  expect(useAllows('assign', 'A2')).toBe(true);
  expect(useAllows('assign', 'A3')).toBe(false);
  expect(useAllows('approve', 'A3')).toBe(true);
});

test('both AI account kinds are supported at every data classification', () => {
  for (const level of dataLevel.options) {
    for (const account of aiAccountKind.options) expect(aiMayProcess(level, account)).toBe(true);
  }
});

const card = { summary: '整理需求', skills: [], examples: [] };
const base = {
  name: '產品經理', system_prompt: '你是產品經理', runtime: 'bridge', model: { engine: 'claude', model: '' },
  scope: { space_ids: [], channel_ids: [], tools: [] }, capability: card,
} as const;

test('team agents need a home channel, personal agents must not have one', () => {
  expect(agentCreate.safeParse({ ...base, kind: 'team' }).success).toBe(false);
  expect(agentCreate.safeParse({ ...base, kind: 'team', home_channel_id: 'chn_prod' }).success).toBe(false);
  expect(agentCreate.safeParse({ ...base, kind: 'team', home_channel_id: 'chn_prod', position: 'outer' }).success).toBe(true);
  expect(agentCreate.safeParse({ ...base, kind: 'personal', home_channel_id: 'chn_prod' }).success).toBe(false);
  expect(agentCreate.safeParse({ ...base, kind: 'staff' }).success).toBe(false);
});

test('handoff chains cannot exceed the hop limit', () => {
  const link = (i: number) => ({ kind: 'agent', id: 'agt_' + String(i).padStart(4, '0') });
  const make = (hop: number) => ({
    version: 1, id: 'hnd_aaaa', tenant_id: 'tnt_belltech', origin_user_id: 'usr_kai', request_id: 'req_example',
    chain: [{ kind: 'user', id: 'usr_kai' }, ...Array.from({ length: hop }, (_, i) => link(i))],
    hop, to_agent_id: 'agt_0000', action_level: 'A2', data_level: 'internal',
    task: { title: 't', instructions: 'i', expected_output: '' },
    context: { message_ids: [], source_ids: [] }, parent_task_id: null, created_at: '2026-12-04T00:00:00Z',
  });
  expect(handoff.safeParse(make(maxHops)).success).toBe(true);
  expect(handoff.safeParse(make(maxHops + 1)).success).toBe(false);
});

test('bridge events and completion follow the engine vocabulary', () => {
  expect(bridgeEvent.safeParse({ type: 'action_request', level: 'A3', action: '寄信', detail: '寄給客戶' }).success).toBe(true);
  expect(bridgeEvent.safeParse({ type: 'shell', cmd: 'rm -rf /' }).success).toBe(false);
  expect(completeRequest.safeParse({
    status: 'succeeded', text: 'ok', summary: 'ok', engine: 'codex', account: 'personal', model_used: 'gpt-5',
  }).success).toBe(true);
});

test('a handoff with a malformed agent id still parses with its batch; an overlong one does not', () => {
  const handoff = { type: 'handoff_request', title: '交給業務', instructions: '整理報價', action_level: 'A1' } as const;
  expect(eventsRequest.safeParse({ events: [{ type: 'step', label: '讀取檔案' }, { ...handoff, to_agent_id: '業務助理' }] }).success)
    .toBe(true);
  expect(bridgeEvent.safeParse({ ...handoff, to_agent_id: 'x'.repeat(201) }).success).toBe(false);
});

test('older chat messages without agent fields still parse', () => {
  const m = messageRecord.parse({
    id: 'msg_aaaa', channel_id: 'chn_aaaa', topic: 't', body: 'b', author_id: 'usr_aaaa', mentions: [],
    created_at: '2026-12-04T00:00:00Z', edited_at: null,
  });
  expect(m.kind).toBe('user');
  expect(m.via_agent_id).toBeNull();
});

test('S3 UI read paths: staff pages, open tasks and tenant role', async () => {
  const { staffMessageListQuery, staffRequestResult, taskListQuery, agentApiPaths } = await import('./a2a.ts');
  const { meView } = await import('./auth.ts');
  expect(staffMessageListQuery.parse({}).limit).toBe(50);
  expect(staffMessageListQuery.safeParse({ before: 'a', after: 'b' }).success).toBe(false);
  expect(taskListQuery.parse({ state: 'open' }).state).toBe('open');
  expect(taskListQuery.safeParse({ state: 'open', status: 'running' }).success).toBe(false);
  expect(staffRequestResult.safeParse({
    message: { id: 'stm_1', owner_id: 'usr_kai', role: 'user', body: 'hi', task_id: null, approval_id: null,
      created_at: '2026-12-04T00:00:00Z' },
    task: null, tasks: [],
  }).success).toBe(true);
  expect(agentApiPaths.cancelTask('tsk_1')).toBe('/api/tasks/tsk_1/cancel');
  expect(meView.safeParse({ user_id: 'usr_kai', tenant_id: 'tnt_belltech', tenant_role: 'admin' }).success).toBe(true);
  expect(meView.safeParse({ user_id: 'usr_kai', tenant_id: 'tnt_belltech', tenant_role: 'root' }).success).toBe(false);
});

test('contracts: tiers, invitations and agent tier settings', async () => {
  const m = await import('./members.ts');
  expect(m.tiers).toEqual(['core', 'inner', 'outer', 'guest']);
  expect(m.tierAtLeast('core', 'inner')).toBe(true);
  expect(m.tierAtLeast('outer', 'inner')).toBe(false);
  expect(m.invitationCreate.parse({ email: 'x@example.com' })).toEqual({ email: 'x@example.com', tier: 'outer', channel_ids: [] });
  expect(m.invitationCreate.safeParse({ email: 'not-an-email' }).success).toBe(false);
  expect(m.tierSettingsUpdate.safeParse({ hidden_tiers: ['core'] }).success).toBe(false);
  expect(m.tierUpdate.safeParse({ tier: 'admin' }).success).toBe(false);
  expect(m.memberApiPaths.memberTier('usr_a')).toBe('/api/members/usr_a/tier');
  const { agentCreate } = await import('./agents.ts');
  const base = { name: 'A', system_prompt: 'p', runtime: 'cloud', model: { engine: 'mock', model: '' },
    scope: {}, capability: { summary: 's' } };
  expect(agentCreate.safeParse({ ...base, kind: 'personal', open_to_outer: true }).success).toBe(false);
  expect(agentCreate.safeParse({ ...base, kind: 'team', home_channel_id: 'chn_a', open_to_outer: true, guest_ask: true, position: 'outer',
    excluded: [{ subject: 'user', user_id: 'usr_b' }] }).success).toBe(true);
});

test('reasoning effort is blank or low/medium/high; at most two different local fallback models', async () => {
  const { agentUpdate, agentRecord } = await import('./agents.ts');
  const ok = (extra: object) => agentCreate.safeParse({ ...base, kind: 'personal', ...extra }).success;
  expect(ok({})).toBe(true);
  expect(ok({ reasoning_effort: null })).toBe(true);
  for (const effort of ['low', 'medium', 'high']) expect(ok({ reasoning_effort: effort })).toBe(true);
  expect(ok({ reasoning_effort: 'max' })).toBe(false);
  expect(ok({ reasoning_effort: '' })).toBe(false);
  const sonnet = { engine: 'claude', model: 'claude-sonnet-5-5' };
  const codex = { engine: 'codex', model: '' };
  expect(ok({ fallback_models: [sonnet, codex] })).toBe(true);
  expect(ok({ fallback_models: [sonnet, codex, { engine: 'claude', model: 'claude-haiku-5-5' }] })).toBe(false);
  expect(ok({ fallback_models: [sonnet, sonnet] })).toBe(false);
  expect(ok({ fallback_models: [{ engine: 'mock', model: '' }] })).toBe(false);
  expect(ok({ fallback_models: [{ engine: 'gemini', model: 'x' }] })).toBe(false);
  expect(ok({ fallback_models: [{ ...sonnet, model: 'bad model' }] })).toBe(false);
  expect(agentUpdate.safeParse({ fallback_models: [] }).success).toBe(true);
  expect(agentUpdate.safeParse({ reasoning_effort: null }).success).toBe(true);
  const record = {
    id: 'agt_pm', tenant_id: 'tnt_bell', kind: 'personal', name: 'PM', avatar: null, owner_id: 'usr_kai', runtime: 'bridge',
    model: base.model, scope: base.scope, capability: card, home_channel_id: null, status: 'idle', template_id: null,
    created_at: '2026-12-06T00:00:00Z', updated_at: '2026-12-06T00:00:00Z', my_use: 'approve',
  };
  expect(agentRecord.safeParse(record).success).toBe(true);
  expect(agentRecord.safeParse({ ...record, reasoning_effort: 'high', fallback_models: [codex] }).success).toBe(true);
});

test('a title is 1 to 40 characters without brackets or line breaks, null or left out; a record without one reads null', () => {
  const personal = { ...base, kind: 'personal' } as const;
  expect(agentCreate.parse({ ...personal, title: ' 產品顧問 ' }).title).toBe('產品顧問');
  expect(agentCreate.parse({ ...personal, title: null }).title).toBeNull();
  expect(agentCreate.parse(personal).title).toBeUndefined();
  expect(agentUpdate.parse({ title: null }).title).toBeNull();
  expect(agentUpdate.safeParse({ title: '長'.repeat(40) }).success).toBe(true);
  for (const title of ['', '  ', '長'.repeat(41), 'a[b', 'a]b', 'a\nb', 'a\rb', 1]) {
    expect(agentCreate.safeParse({ ...personal, title }).success, JSON.stringify(title)).toBe(false);
    expect(agentUpdate.safeParse({ title }).success, JSON.stringify(title)).toBe(false);
  }
});

test('an Agent name and a title hold no control or format character but those of emoji, no line separator, and more than ignorable characters, spaces and what shows as one', () => {
  const personal = { ...base, kind: 'personal' } as const;
  for (const text of ['\u200b', '甲\u200b乙', '甲\u202e乙', '甲\u2066乙', '甲\u0000乙', '甲\u0007乙', '甲\u2028乙', '甲\u2029乙', '甲\u{e0041}乙', '\u200d', '\ufe0f', '\u3164',
    '\u200d \u200d', '\u2800', '\u{13441}', '\u{13442}', '\u{16fe4}', '\u{1d159}']) {
    expect(agentCreate.safeParse({ ...personal, name: text }).success, JSON.stringify(text)).toBe(false);
    expect(agentCreate.safeParse({ ...personal, title: text }).success, JSON.stringify(text)).toBe(false);
    expect(agentUpdate.safeParse({ name: text }).success, JSON.stringify(text)).toBe(false);
    expect(agentUpdate.safeParse({ title: text }).success, JSON.stringify(text)).toBe(false);
  }
  for (const text of ['👨\u200d💻 工程', '❤\ufe0f 收藏', 'Ça va 助理']) {
    expect(agentCreate.parse({ ...personal, name: text, title: text })).toMatchObject({ name: text, title: text });
  }
});

test('a personal or company Agent cannot be created with a name of the 幕僚, whatever its width, letter case and spaces; a title can', () => {
  const personal = { ...base, kind: 'personal' } as const;
  for (const name of ['我的幕僚', '幕僚 Agent', '幕僚', ' 幕僚agent ', '幕 僚', '幕\u3000僚\u3000ＡＧＥＮＴ', '幕\u200d僚', '幕\uf9bb', '幕僚\u2800',
    '幕僚\u{13441}', '幕僚\u{13442}', '幕僚\u{16fe4}', '幕僚\u{1d159}']) {
    const refused = agentCreate.safeParse({ ...personal, name });
    expect(refused.error?.issues.map((issue) => [issue.path, issue.message]), JSON.stringify(name)).toEqual([[['name'], agentNameReservedMessage]]);
    expect(agentNameReserved(name)).toBe(true);
  }
  for (const name of ['行銷幕僚', '幕僚 Agents', '我的幕僚二號']) expect(agentCreate.safeParse({ ...personal, name }).success, name).toBe(true);
  expect(agentCreate.safeParse({ ...personal, title: '幕僚' }).success).toBe(true);
  // A rename does not say the kind: the server, which knows it, refuses there.
  expect(agentUpdate.safeParse({ name: '我的幕僚' }).success).toBe(true);
});

test('engine_changed may say why it replaced the main model', () => {
  const base = { type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' } as const;
  expect(bridgeEvent.safeParse(base).success).toBe(true);
  const fallback = { reason: 'quota', from: { engine: 'claude', model: 'claude-opus-5-5' }, recent: false };
  expect(bridgeEvent.safeParse({ ...base, fallback }).success).toBe(true);
  expect(bridgeEvent.safeParse({ ...base, fallback: { ...fallback, reason: 'auth' } }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...base, fallback: { ...fallback, reason: 'policy' } }).success).toBe(false);
});

test('an Agent\'s look is one preset code; unknown or malformed codes are refused, null means the default', async () => {
  const { agentAvatars, agentRecord, agentUpdate, defaultAvatarFor, sharedAvatars } = await import('./agents.ts');
  const personal = { ...base, kind: 'personal' } as const;
  expect(agentCreate.safeParse({ ...personal, avatar: 'av01' }).success).toBe(true);
  expect(agentCreate.safeParse({ ...personal, avatar: null }).success).toBe(true);
  expect(agentCreate.safeParse(personal).success).toBe(true);
  // Unknown code (right format, not in the list), wrong format, an image or a link: 400.
  for (const avatar of ['av99', 'av1', 'AV01', 'av01 ', '', 'data:image/svg+xml,<svg/>', 'https://example.test/a.png', 1]) {
    expect(agentCreate.safeParse({ ...personal, avatar }).success, String(avatar)).toBe(false);
    expect(agentUpdate.safeParse({ avatar }).success, String(avatar)).toBe(false);
  }
  expect(agentUpdate.safeParse({ avatar: 'av08' }).success).toBe(true);
  for (const [avatar, offered] of [['av09', true], ['av12', true], ['av13', false]] as const) {
    expect(agentCreate.safeParse({ ...personal, avatar }).success, avatar).toBe(offered);
    expect(agentUpdate.safeParse({ avatar }).success, avatar).toBe(offered);
  }
  expect(agentAvatars).toEqual(['av01', 'av02', 'av03', 'av04', 'av05', 'av06', 'av07', 'av08', 'av09', 'av10', 'av11', 'av12']);
  expect(agentUpdate.safeParse({ avatar: null }).success).toBe(true);
  // Every preset fits the database check (migration 074).
  for (const code of agentAvatars) expect(code).toMatch(/^av[0-9]{2}$/);
  // The record always says avatar (null = default).
  const record = {
    id: 'agt_pm', tenant_id: 'tnt_bell', kind: 'personal', name: 'PM', owner_id: 'usr_kai', runtime: 'bridge',
    model: base.model, scope: base.scope, capability: card, home_channel_id: null, status: 'idle', template_id: null,
    created_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-08T00:00:00Z', my_use: 'approve',
  };
  expect(agentRecord.parse({ ...record, avatar: 'av03' }).avatar).toBe('av03');
  expect(agentRecord.parse({ ...record, avatar: null }).avatar).toBeNull();
  // Reading is lenient: a code this client does not know (a newer server added av13) or a missing field
  // reads as the default, so an older web build keeps the whole Agent list. Writing stays strict.
  expect(agentRecord.parse({ ...record, avatar: 'av99' }).avatar).toBeNull();
  expect(agentRecord.parse({ ...record, avatar: 'av09' }).avatar).toBe('av09');
  expect(agentRecord.parse({ ...record, avatar: 'av12' }).avatar).toBe('av12');
  expect(agentRecord.parse({ ...record, avatar: 'av13' }).avatar).toBeNull();
  expect(agentRecord.parse({ ...record, avatar: 'https://example.test/a.png' }).avatar).toBeNull();
  expect(agentRecord.parse(record).avatar).toBeNull();
  expect(agentUpdate.safeParse({ avatar: 'av99' }).success).toBe(false);
  expect(agentCreate.safeParse({ ...personal, avatar: 'av99' }).success).toBe(false);
  // The default: always the same for one id, always in the list, and spread over the list.
  expect(defaultAvatarFor('agt_pm')).toBe(defaultAvatarFor('agt_pm'));
  const shared = ['av02', 'av03', 'av04', 'av05', 'av06', 'av07', 'av08', 'av09', 'av10', 'av11', 'av12'];
  for (const id of ['agt_pm', 'agt_staff', '', 'agt_01JAAAAAAAAAAAAAAAAAAAAAAA']) {
    expect(defaultAvatarFor(id, 'staff'), id).toBe('av01');
    expect(defaultAvatarFor(id, 'personal'), id).toBe(defaultAvatarFor(id));
    expect(defaultAvatarFor(id, 'team'), id).toBe(defaultAvatarFor(id));
  }
  expect(sharedAvatars).toEqual(shared);
  for (const kind of ['personal', 'team'] as const) {
    const seen = new Set(Array.from({ length: 200 }, (_, i) => defaultAvatarFor('agt_' + i.toString(36), kind)));
    expect([...seen].sort(), kind).toEqual(shared);
  }
  expect(new Set(Array.from({ length: 200 }, (_, i) => defaultAvatarFor('agt_' + i.toString(36)))).size).toBe(shared.length);
  // Pinned values: the web and the desktop app must agree, so the formula may not drift.
  expect(defaultAvatarFor('')).toBe(shared[0x811c9dc5 % shared.length]);
  expect([defaultAvatarFor('agt_pm'), defaultAvatarFor('agt_staff'), defaultAvatarFor('agt_01JAAAAAAAAAAAAAAAAAAAAAAA')])
    .toEqual(['av09', 'av11', 'av09']);
  for (const id of ['agt_pm', 'agt_staff', '']) {
    expect(defaultAvatarFor(id, 'team', 'agency-product-sprint-prioritizer'), id).toBe('av05');
    expect(defaultAvatarFor(id, 'personal', 'agency-product-sprint-prioritizer'), id).toBe('av05');
    expect(defaultAvatarFor(id, 'staff', 'agency-product-sprint-prioritizer'), id).toBe('av01');
    expect(defaultAvatarFor(id, 'team', 'agency-engineering-code-reviewer'), id).toBe('av04');
    expect(defaultAvatarFor(id, 'team', 'agency-marketing-content-creator'), id).toBe('av08');
    expect(defaultAvatarFor(id, 'team', 'agency-not-in-the-list'), id).toBe(defaultAvatarFor(id, 'team'));
    expect(defaultAvatarFor(id, 'personal', null), id).toBe(defaultAvatarFor(id));
    expect(defaultAvatarFor(id, 'team', 'constructor'), id).toBe(defaultAvatarFor(id, 'team'));
  }
});
