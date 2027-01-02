import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { audit } from '@brain-ripple/audit';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import {
  agentAvatars, agentDetail, agentList, agentNameKey, agentRecord, agentTemplateList, defaultAvatarFor, d1ReviewList, d1ReviewPaths, d1ReviewRecord, grantRefusalMessages, groupRecord,
} from '@brain-ripple/contracts/agents';
import { defaultTierLabels, tierChangeApiPaths, tierChangeList, tierChangeRecord } from '@brain-ripple/contracts/members';
import { meView } from '@brain-ripple/contracts/auth';
import { channelRecord, chatApiError, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { readableText } from '@brain-ripple/contracts/sidebar';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { memoryAuthz, withFaults, withTimeout } from '../src/authz.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { D1NotSigned, d1ReportMarkdown, runD1Migration } from '../src/d1-migration.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { joinAsFixture, tierOfRole } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to verify database roles');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const origin = 'http://localhost:5187';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_ag_alice_' + run, role: 'admin' },
  bob: { id: 'usr_ag_bob_' + run, role: 'member' },
  carol: { id: 'usr_ag_carol_' + run, role: 'member' },
  dave: { id: 'usr_ag_dave_' + run, role: 'admin' },
} as const;
type Who = keyof typeof people;

// Real OpenFGA when OPENFGA_TEST_URL is set (CI, local OpenFGA container); otherwise the in-memory model.
const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? withFaults(openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions })) : memoryAuthz();
void test('permission backend under test', () => { console.log('authz backend: ' + (openFgaUrl ? 'OpenFGA' : 'in-memory model')); });
const timeoutMs = openFgaUrl ? 2500 : 300;
const sync = new TestAuthzSync(db, withTimeout(fga, timeoutMs), () => undefined);
const access = new AgentAccess(sync);
const audited: AuditInput[] = [];
const recordingAudit = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
  await audit.record(tx, input);
  audited.push(input);
} };
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const userId = /(?:^|;\s*)ag_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
};
const app = createApp(db, resolveSession, recordingAudit, { agentAccess: access, rateLimits: relaxed() });
// Own LISTEN connection name: the realtime test terminates connections named brain-ripple-realtime-listen.
process.env.PGAPPNAME = 'brain-ripple-agents-test';
const bus = createPgRealtimeBus(url, () => undefined);
let server: Server;
let gateway: ReturnType<typeof attachRealtime>;
let base = '';

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, tierOfRole(person.role));
    }
  });
  // br_join_as_fixture adds role 'member' only (078); /api/me reports the role, so the admins get theirs as the owner.
  const admins = Object.values(people).filter((person) => person.role === 'admin').map((person) => person.id);
  await sql`update "member" set role = 'admin' where "organizationId" = ${tenantId} and "userId" in (${sql.join(admins)})`
    .execute(admin);
  for (const person of Object.values(people)) {
    await withSession(db, { tenantId, userId: person.id }, (tx) => sql`select br_create_staff(${tenantId}, ${person.id})`.execute(tx));
  }
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  await sql`update tenant_settings set admin_user_id = ${people.alice.id} where tenant_id = ${tenantId}`.execute(admin);
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  gateway = attachRealtime(server, { db, bus, resolveSession, trustedOrigins: new Set([origin]), agents: access });
  await bus.ready();
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  await gateway.close();
  await new Promise((resolve) => { server.close(resolve); });
  await bus.close();
  await db.destroy();
  await admin.destroy();
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch('http://' + base + '/api' + path, {
    method,
    headers: { cookie: 'ag_user=' + people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: unknown = await response.json();
  return { status: response.status, json, text: JSON.stringify(json) };
}

async function expectError(promise: ReturnType<typeof call>, status: number, code?: string) {
  const { status: actual, json } = await promise;
  assert.equal(actual, status, JSON.stringify(json));
  if (code) assert.equal(chatApiError.parse(json).error.code, code);
}

const unique = (label: string) => label + '-' + run + '-' + randomUUID().slice(0, 6);

async function channel(who: Who, visibility: 'public' | 'private', members: Who[] = [], name = unique(visibility)) {
  const { status, json } = await call(who, '/channels', { name, visibility, member_ids: members.map((key) => people[key].id) });
  assert.equal(status, 201, JSON.stringify(json));
  return channelRecord.parse(json);
}

const prompt = '你是測試用的產品經理。秘密提示詞-' + run;
function teamInput(homeChannelId: string, extra: object = {}) {
  return {
    kind: 'team', name: unique('產品經理').slice(0, 60), system_prompt: prompt, runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '整理驗收清單', skills: [], examples: [] }, home_channel_id: homeChannelId, position: 'outer', ...extra,
  };
}

async function teamAt(who: Who, input: object, position: 'inner' | 'core' = 'inner', confirmer: Who = who === 'alice' ? 'dave' : 'alice') {
  const created = await call(who, '/agents', { ...input, position });
  assert.equal(created.status, 201, created.text);
  const agent = agentDetail.parse(created.json);
  if (position === 'core') {
    assert.equal(agent.position, 'core');
    return agent;
  }
  assert.equal(agent.position, 'outer');
  const change = tierChangeList.parse((await call(confirmer, tierChangeApiPaths.list.replace('/api', ''))).json).items
    .find((item) => item.target_id === agent.id);
  assert.ok(change, 'promotion request');
  assert.deepEqual([change.kind, change.from_tier, change.to_tier, change.status], ['promote', 'outer', position, 'pending_confirmation']);
  const confirmed = await call(confirmer, tierChangeApiPaths.confirm(change.id).replace('/api', ''), {});
  assert.equal(confirmed.status, 200, confirmed.text);
  return agentDetail.parse((await call(who, '/agents/' + agent.id)).json);
}

async function listIds(who: Who, kind?: string) {
  const { status, json } = await call(who, '/agents' + (kind ? '?kind=' + kind : ''));
  assert.equal(status, 200);
  return agentList.parse(json).items;
}

function connect(who: Who) {
  const socket = new WebSocket('ws://' + base + realtimePath, { headers: { origin, cookie: 'ag_user=' + people[who].id } });
  const frames: ServerEvent[] = [];
  socket.on('message', (data: Buffer) => { frames.push(serverEvent.parse(JSON.parse(data.toString('utf8')))); });
  const ready = new Promise<void>((resolve) => {
    socket.on('message', () => { resolve(); });
  });
  return { socket, frames, ready };
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

void test('GET /api/me reports the session tenant role; templates come from the package', async () => {
  assert.equal(meView.parse((await call('alice', '/me')).json).tenant_role, 'admin');
  assert.equal(meView.parse((await call('bob', '/me')).json).tenant_role, 'member');
  // Alice is core and claims work; Bob is outer and does not (the claim routes' own check, work-claims.ts).
  assert.equal(meView.parse((await call('alice', '/me')).json).permissions?.claim_work, true);
  assert.equal(meView.parse((await call('bob', '/me')).json).permissions?.claim_work, false);
  const templates = agentTemplateList.parse((await call('bob', '/agent-templates')).json).items;
  assert.ok(templates.some((template) => template.name === '產品經理'));
  assert.equal(templates.length, 3);
});

void test('GET /api/me tells a member the company name as it is stored', async () => {
  const told = async () => meView.parse((await call('bob', '/me')).json).tenant_name;
  const kept = (await sql<{ name: string }>`select name from tenants where id = ${tenantId}`.execute(admin)).rows[0]?.name;
  assert.ok(kept);
  assert.equal(await told(), kept);
  try {
    await sql`update tenants set name = 'FAKE company' where id = ${tenantId}`.execute(admin);
    assert.equal(await told(), 'FAKE company');
  } finally {
    await sql`update tenants set name = ${kept} where id = ${tenantId}`.execute(admin);
  }
});

void test('幕僚 Agent: one per person, owner only, cannot be shared; personal agents stay with their owner', async () => {
  const bobStaff = await listIds('bob', 'staff');
  assert.equal(bobStaff.length, 1);
  assert.equal(bobStaff[0]?.name, '幕僚 Agent');
  assert.equal(bobStaff[0]?.my_use, 'assign');
  assert.equal((await listIds('alice', 'staff'))[0]?.my_use, 'approve', 'core keeps approve on their own 幕僚');
  // Running the creator again (second sign-in) keeps exactly one.
  await withSession(db, { tenantId, userId: people.bob.id }, (tx) => sql`select br_create_staff(${tenantId}, ${people.bob.id})`.execute(tx));
  assert.equal((await listIds('bob', 'staff')).length, 1);
  const staffId = bobStaff[0]?.id ?? '';
  await expectError(call('carol', '/agents/' + staffId), 404, 'NOT_FOUND');
  await expectError(call('bob', '/agents/' + staffId, { grants: [{ subject: 'user', user_id: people.carol.id, level: 'ask' }] }, 'PATCH'), 400);
  const renamed = await call('bob', '/agents/' + staffId, { name: '我的幕僚' }, 'PATCH');
  assert.equal(renamed.status, 200);

  const personal = await call('bob', '/agents', { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined,
    position: undefined });
  assert.equal(personal.status, 201, personal.text);
  const mine = agentDetail.parse(personal.json);
  assert.equal(mine.system_prompt, prompt);
  assert.equal(mine.grants, null);
  await expectError(call('carol', '/agents/' + mine.id), 404, 'NOT_FOUND');
  assert.ok(!(await listIds('carol')).some((agent) => agent.id === mine.id));
  assert.ok(!(await listIds('alice')).some((agent) => agent.id === mine.id), 'admins do not see personal agents either');
});

void test('team agents: core creates and manages; outer asks; a channel-only agent stays in its channel', async () => {
  const home = await channel('dave', 'private', ['bob']);
  await expectError(call('bob', '/agents', teamInput(home.id)), 403, 'FORBIDDEN');
  await expectError(call('carol', '/agents', teamInput(home.id)), 403, 'FORBIDDEN');
  for (const [extra, reason] of [
    [{ grants: [{ subject: 'channel', channel_id: home.id, level: 'ask' }] }, grantRefusalMessages.channel],
    [{ grants: [{ subject: 'role', role: 'member', level: 'assign' }] }, grantRefusalMessages.role],
    [{ grants: [{ subject: 'user', user_id: people.bob.id, level: 'approve' }] }, grantRefusalMessages.approve],
    [{ open_to_outer: true }, grantRefusalMessages.open_to_outer],
  ] as const) {
    const refused = await call('dave', '/agents', teamInput(home.id, extra));
    assert.equal(refused.status, 400, refused.text);
    assert.equal(chatApiError.parse(refused.json).error.message, reason);
  }
  const agent = await teamAt('dave', teamInput(home.id, { channel_scope_id: home.id }));
  assert.equal(agent.position, 'inner');
  assert.equal(agent.channel_scope_id, home.id);
  assert.deepEqual(agent.grants, []);
  assert.equal(agent.my_use, 'approve');

  // Bob (outer) is a member of the channel: he may ask it, nothing more.
  const bobView = agentList.parse((await call('bob', '/agents?kind=team')).json).items.find((item) => item.id === agent.id);
  assert.equal(bobView?.my_use, 'ask');
  const bobDetail = agentDetail.parse((await call('bob', '/agents/' + agent.id)).json);
  assert.equal(bobDetail.system_prompt, null);
  assert.equal(bobDetail.grants, null);
  assert.ok(!(await call('bob', '/agents/' + agent.id)).text.includes('秘密提示詞'));
  await expectError(call('bob', '/agents/' + agent.id, { name: 'renamed' }, 'PATCH'), 403, 'FORBIDDEN');

  // Carol (outer) is not in the channel: absent from lists, 404 on direct access. Core outside it neither (no owner
  // path, team_of never widens a channel-only agent).
  assert.ok(!(await listIds('carol')).some((item) => item.id === agent.id));
  await expectError(call('carol', '/agents/' + agent.id), 404, 'NOT_FOUND');
  await expectError(call('carol', '/agents/' + agent.id, { name: 'x' }, 'PATCH'), 404, 'NOT_FOUND');
  assert.ok(!(await listIds('alice')).some((item) => item.id === agent.id), 'channel-only: core outside the channel too');

  const open = await channel('dave', 'public');
  const byAdmin = await call('alice', '/agents', teamInput(open.id, { position: 'outer' }));
  assert.equal(byAdmin.status, 201, byAdmin.text);
  const roleAgent = agentDetail.parse(byAdmin.json);
  assert.equal(agentList.parse((await call('carol', '/agents?kind=team')).json).items.find((item) => item.id === roleAgent.id)?.my_use, 'assign');
  // A channel scope must be a channel of this workspace (N-1).
  await expectError(call('alice', '/agents', teamInput(open.id, { channel_scope_id: 'chn_missing_' + run })), 404);
  await expectError(call('bob', '/agents', { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: 'core' }), 400);

  // Audit: prompt length and hash only, never the text.
  const entry = audited.find((input) => input.action === 'agent.created' && input.objectId === agent.id);
  assert.ok(entry);
  assert.equal(entry.metadata?.prompt_length, prompt.length);
  assert.match(String(entry.metadata.prompt_sha256), /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(audited).includes('秘密提示詞'));
});

void test('(migration 074): an Agent\'s look is set at creation, changed and reset to null by whoever may rename it, and audited like a name', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  // Without a look: null (the clients show defaultAvatarFor(id)).
  const plain = agentDetail.parse((await call('bob', '/agents', { ...personalInput, avatar: null })).json);
  assert.equal(plain.avatar, null);
  const created = await call('bob', '/agents', { ...personalInput, avatar: 'av03' });
  assert.equal(created.status, 201, created.text);
  const mine = agentDetail.parse(created.json);
  assert.equal(mine.avatar, 'av03');
  assert.equal((await listIds('bob')).find((item) => item.id === mine.id)?.avatar, 'av03');
  // Unknown codes, other formats and images are refused; nothing changes.
  for (const avatar of ['av13', 'av99', 'av1', 'data:image/svg+xml,<svg/>', 'https://example.test/a.png']) {
    await expectError(call('bob', '/agents', { ...personalInput, avatar }), 400);
    await expectError(call('bob', '/agents/' + mine.id, { avatar }, 'PATCH'), 400);
  }
  const changed = await call('bob', '/agents/' + mine.id, { avatar: 'av12' }, 'PATCH');
  assert.equal(changed.status, 200, changed.text);
  assert.equal(agentRecord.parse(changed.json).avatar, 'av12');
  assert.equal(agentDetail.parse((await call('bob', '/agents/' + mine.id)).json).avatar, 'av12');
  const update = audited.findLast((input) => input.action === 'agent.updated' && input.objectId === mine.id);
  assert.ok(update, 'agent.updated');
  assert.deepEqual(update.metadata, { fields: ['avatar'] });
  assert.equal(update.actorId, people.bob.id);
  const reset = await call('bob', '/agents/' + mine.id, { avatar: null }, 'PATCH');
  assert.equal(reset.status, 200, reset.text);
  assert.equal(agentRecord.parse(reset.json).avatar, null);
  // Someone else cannot see Bob's personal agent, so cannot change its look either (as with the name).
  await expectError(call('carol', '/agents/' + mine.id, { avatar: 'av01' }, 'PATCH'), 404, 'NOT_FOUND');

  // A company agent: only who may rename it (core) changes the look; Bob may ask it, so 403 like a rename.
  const home = await channel('dave', 'private', ['bob']);
  const made = await call('dave', '/agents', teamInput(home.id, { avatar: 'av02' }));
  assert.equal(made.status, 201, made.text);
  const team = agentDetail.parse(made.json);
  assert.equal(team.avatar, 'av02');
  // Position outer: Carol (outer, not in the home channel) may use it too, so she sees it and is refused like Bob.
  for (const who of ['bob', 'carol'] as const) {
    await expectError(call(who, '/agents/' + team.id, { name: 'renamed' }, 'PATCH'), 403, 'FORBIDDEN');
    await expectError(call(who, '/agents/' + team.id, { avatar: 'av05' }, 'PATCH'), 403, 'FORBIDDEN');
  }
  assert.equal(agentDetail.parse((await call('bob', '/agents/' + team.id)).json).avatar, 'av02', 'unchanged after the refusals');
  assert.ok(!audited.some((input) => input.action === 'agent.updated' && input.objectId === team.id));
  const byCore = await call('dave', '/agents/' + team.id, { avatar: 'av05', name: unique('改名') }, 'PATCH');
  assert.equal(byCore.status, 200, byCore.text);
  assert.equal(agentRecord.parse(byCore.json).avatar, 'av05');
  assert.deepEqual(audited.findLast((input) => input.action === 'agent.updated' && input.objectId === team.id)?.metadata,
    { fields: ['name', 'avatar'] });

  // The database keeps codes only (the format); a code dropped from the preset list later reads as null.
  await assert.rejects(sql`update agents set avatar = 'https://example.test/a.png' where id = ${team.id}`.execute(admin),
    /agents_avatar_check/);
  await sql`update agents set avatar = 'av99' where id = ${team.id}`.execute(admin);
  assert.equal(agentDetail.parse((await call('dave', '/agents/' + team.id)).json).avatar, null);
  // Without readAvatar this one row would break every list that shows the agent; leave the tenant clean.
  await sql`update agents set avatar = null where id = ${team.id}`.execute(admin);
});

void test('(migration 148): an Agent\'s title is set at creation, changed and removed by whoever may rename it; only who may use the Agent reads it', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  const templates = agentTemplateList.parse((await call('bob', '/agent-templates')).json).items;
  const [template] = templates;
  assert.ok(template);
  const create = async (who: 'bob' | 'dave', input: object) => {
    const made = await call(who, '/agents', input);
    assert.equal(made.status, 201, made.text);
    return agentDetail.parse(made.json);
  };
  // Left out: none, or the template's name. Sent: as sent, spaces around it dropped. null: none, also from a template.
  assert.equal((await create('bob', personalInput)).title, null);
  assert.equal((await create('bob', { ...personalInput, template_id: template.id })).title, template.name);
  assert.equal((await create('bob', { ...personalInput, template_id: template.id, title: null })).title, null);
  assert.equal((await create('bob', { ...personalInput, template_id: template.id, title: ' 產品顧問 ' })).title, '產品顧問');
  const mine = await create('bob', { ...personalInput, title: '私人助理' });
  assert.equal((await listIds('bob')).find((item) => item.id === mine.id)?.title, '私人助理');
  for (const title of ['長'.repeat(41), '', '   ', '前[後', '前]後', '前\n後', 1]) {
    await expectError(call('bob', '/agents', { ...personalInput, title }), 400);
    await expectError(call('bob', '/agents/' + mine.id, { title }, 'PATCH'), 400);
  }
  const changed = await call('bob', '/agents/' + mine.id, { title: '長'.repeat(40) }, 'PATCH');
  assert.equal(changed.status, 200, changed.text);
  assert.equal(agentRecord.parse(changed.json).title, '長'.repeat(40));
  // Not sent: kept.
  assert.equal(agentRecord.parse((await call('bob', '/agents/' + mine.id, { name: unique('改名') }, 'PATCH')).json).title, '長'.repeat(40));
  assert.equal(agentRecord.parse((await call('bob', '/agents/' + mine.id, { title: null }, 'PATCH')).json).title, null);
  await expectError(call('carol', '/agents/' + mine.id, { title: '別人改' }, 'PATCH'), 404, 'NOT_FOUND');

  // A company agent only its home channel may use: core sets the title, Bob (may ask) is refused like a rename, and
  // Carol, who cannot use it, finds the title in no answer.
  const secretTitle = '職稱探針' + run;
  const home = await channel('dave', 'private', ['bob']);
  const team = await create('dave', teamInput(home.id, { channel_scope_id: home.id, title: secretTitle }));
  assert.equal(team.title, secretTitle);
  assert.equal(agentDetail.parse((await call('bob', '/agents/' + team.id)).json).title, secretTitle);
  await expectError(call('bob', '/agents/' + team.id, { title: '被改' }, 'PATCH'), 403, 'FORBIDDEN');
  assert.equal(agentDetail.parse((await call('dave', '/agents/' + team.id)).json).title, secretTitle, 'unchanged after the refusal');
  for (const path of ['/agents', '/agents?kind=team', '/agents/' + team.id, '/me', '/members', '/org-units']) {
    assert.ok(!(await call('carol', path)).text.includes(secretTitle), path);
  }
  const second = '第二個' + run;
  assert.equal((await call('dave', '/agents/' + team.id, { title: second }, 'PATCH')).status, 200);

  // The audit says the title changed, never the text.
  assert.deepEqual(audited.findLast((input) => input.action === 'agent.updated' && input.objectId === team.id)?.metadata, { fields: ['title'] });
  const log = JSON.stringify(audited);
  assert.ok(!log.includes(secretTitle) && !log.includes(second));
  const stored = await sql<{ found: boolean }>`select exists (select from audit_records where metadata::text like ${'%' + second + '%'}
    or metadata::text like ${'%' + secretTitle + '%'}) as found`.execute(admin);
  assert.equal(stored.rows[0]?.found, false);
});

void test('(migration 148): the database refuses a malformed title, and Agents made from a template before it keep the template\'s name', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  const templates = agentTemplateList.parse((await call('bob', '/agent-templates')).json).items;
  const made = await Promise.all([undefined, ...templates.map((template) => template.id)].map(async (template_id) =>
    agentDetail.parse((await call('bob', '/agents', { ...personalInput, template_id, title: null })).json)));
  const ids = made.map((agent) => agent.id);
  for (const title of ['', '長'.repeat(41), ' 前有空白', '有[括號', '換\n行']) {
    await assert.rejects(sql`update agents set title = ${title} where id = ${ids[0]}`.execute(admin), /agents_title_check/, JSON.stringify(title));
  }
  // The upgrade's own UPDATE, on rows as they were before it (no title), rolled back.
  const migration = await readFile(new URL('../migrations/148-agent-title.sql', import.meta.url), 'utf8');
  const backfill = /UPDATE agents a SET title[^;]*;/.exec(migration)?.[0];
  assert.ok(backfill, 'the backfill of migration 148');
  let titles: (string | null)[] = [];
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql.raw(backfill).execute(tx);
    const rows = (await sql<{ id: string; title: string | null }>`select id, title from agents where id = any(${ids}::text[])`.execute(tx)).rows;
    titles = ids.map((id) => rows.find((row) => row.id === id)?.title ?? null);
    throw new Error('roll back');
  }), /roll back/);
  assert.deepEqual(titles, [null, ...templates.map((template) => template.name)]);
});

void test('(migration 212): Agent names and titles with control or format characters are refused by the API and the database alike', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  const [template] = agentTemplateList.parse((await call('bob', '/agent-templates')).json).items;
  assert.ok(template);
  const mine = agentDetail.parse((await call('bob', '/agents', personalInput)).json);
  const samples: [text: string, allowed: boolean][] = [
    ['\u200b', false], ['甲\u200b乙', false], ['甲\u202e乙', false], ['甲\u2069乙', false], ['甲\u0007乙', false], ['甲\u0000乙', false],
    ['\u200d', false], ['\ufe0f', false], ['\u3164', false], ['\u200d \u200d', false], ['\u2800', false], ['甲\u2800乙', true],
    ['甲\u2028乙', false], ['甲\u2029乙', false], ['\u{13441}', false], ['\u{13442}', false], ['\u{16fe4}', false], ['\u{1d159}', false],
    ['👨\u200d💻', true], ['❤\ufe0f', true], ['👨\u200d💻 工程助理', true], ['Ça va 助理', true],
  ];
  for (const [text, allowed] of samples) {
    const label = JSON.stringify(text);
    for (const [method, path, body] of [
      ['POST', '/agents', { ...personalInput, name: text }],
      ['POST', '/agents', { ...personalInput, title: text }],
      ['POST', '/agents', { ...personalInput, template_id: template.id, name: text }],
      ['PATCH', '/agents/' + mine.id, { name: text }],
      ['PATCH', '/agents/' + mine.id, { title: text }],
    ] as const) {
      if (allowed) {
        const taken = await call('bob', path, body, method);
        assert.equal(taken.status, method === 'POST' ? 201 : 200, label + ' ' + taken.text);
      } else await expectError(call('bob', path, body, method), 400, 'BAD_REQUEST');
    }
    // Postgres text cannot hold NUL at all, so no CHECK ever sees one: only the API can answer 400 for it.
    if (text.includes('\u0000')) continue;
    for (const [column, constraint] of [['name', /agents_name_visible/], ['title', /agents_title_visible/]] as const) {
      const write = sql`update agents set ${sql.ref(column)} = ${text} where id = ${mine.id}`.execute(admin);
      if (allowed) await write;
      else await assert.rejects(write, constraint, column + ' ' + label);
    }
  }
});

void test('(migration 212): the database lists the same code points as the contracts, every one of Unicode', async () => {
  const points = Array.from({ length: 0x10ffff }, (_, i) => i + 1).filter((point) => point < 0xd800 || point > 0xdfff);
  const every = sql`generate_series(1, 1114111) as point where point not between 55296 and 57343`;
  const stored = (await sql<{ inside: number[]; alone: number[] }>`select
      coalesce(array_agg(point order by point) filter (where not br_text_readable('a' || chr(point) || 'b')), '{}') as inside,
      coalesce(array_agg(point order by point) filter (where not br_text_readable(chr(point))), '{}') as alone
    from ${every}`.execute(admin)).rows[0];
  const inside = points.filter((point) => !readableText('a' + String.fromCodePoint(point) + 'b'));
  assert.ok(inside.length > 200 && inside.includes(0x202e) && inside.includes(0x2028) && inside.includes(0x2029) && !inside.includes(0x200d));
  assert.ok(stored);
  assert.deepEqual(stored.inside, inside, 'refused inside a text');
  assert.deepEqual(stored.alone, points.filter((point) => !readableText(String.fromCodePoint(point))), 'nothing to see alone');

  // What one character counts as in a reserved name: nothing, or a letter of one. Postgres may know an older Unicode than
  // Node: a character it has not heard of may count in the contracts only, so the API refuses more, never less.
  const parts = ['', ...Array.from('我的幕僚agent')];
  const wanted = new Map(points.map((point) => [point, agentNameKey(String.fromCodePoint(point))] as const).filter(([, key]) => parts.includes(key)));
  const keys = (await sql<{ point: number; key: string; known: boolean }>`select * from (
      select point, br_agent_name_key(chr(point)) as key, unicode_assigned(chr(point)) as known from ${every}) every_point
    where key = any(${parts}::text[]) or point = any(${[...wanted.keys()]}::int[])`.execute(admin)).rows;
  assert.ok(keys.some(({ point, key }) => point === 0xf9bb && key === '僚'), 'the compatibility form of 僚');
  assert.deepEqual(keys.filter(({ point, key, known }) => key !== wanted.get(point) && (known || parts.includes(key))), []);
});

void test('(migration 212): only a 幕僚 may have one of its names, at creation, from a template and at a rename, in the API and the database', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  const [template] = agentTemplateList.parse((await call('bob', '/agent-templates')).json).items;
  assert.ok(template);
  const home = await channel('dave', 'private', ['bob']);
  const personal = agentDetail.parse((await call('bob', '/agents', personalInput)).json);
  const team = agentDetail.parse((await call('dave', '/agents', teamInput(home.id))).json);
  const [staff] = await listIds('bob', 'staff');
  assert.ok(staff, 'signing in still makes the 幕僚, by its reserved name');
  const samples: [name: string, reserved: boolean][] = [
    ['我的幕僚', true], ['幕僚 Agent', true], ['幕僚', true], ['幕 僚agent', true], ['幕僚\u3000ＡＧＥＮＴ', true], ['幕\u200d僚', true], ['幕\uf9bb', true],
    ['幕僚\u2800', true], ['我的\u2800幕僚', true],
    ['幕僚\u{13441}', true], ['幕僚\u{13442}', true], ['幕僚\u{16fe4}', true], ['幕僚\u{1d159}', true],
    ['行銷幕僚', false], ['幕僚 Agents', false],
  ];
  for (const [name, reserved] of samples) {
    for (const [who, method, path, body] of [
      ['bob', 'POST', '/agents', { ...personalInput, name }],
      ['bob', 'POST', '/agents', { ...personalInput, template_id: template.id, name }],
      ['dave', 'POST', '/agents', teamInput(home.id, { name })],
      ['bob', 'PATCH', '/agents/' + personal.id, { name }],
      ['dave', 'PATCH', '/agents/' + team.id, { name }],
    ] as const) {
      if (reserved) await expectError(call(who, path, body, method), 400, 'BAD_REQUEST');
      else assert.equal((await call(who, path, body, method)).status, method === 'POST' ? 201 : 200, name);
    }
    for (const id of [personal.id, team.id]) {
      const write = sql`update agents set name = ${name} where id = ${id}`.execute(admin);
      if (reserved) await assert.rejects(write, /agents_name_reserved/, name);
      else await write;
    }
    assert.equal((await call('bob', '/agents/' + staff.id, { name }, 'PATCH')).status, 200, 'the 幕僚 itself: ' + name);
  }
  assert.equal((await call('bob', '/agents/' + staff.id, { name: '我的幕僚' }, 'PATCH')).status, 200);
  // A title is no name: it may say so.
  assert.equal((await call('bob', '/agents/' + personal.id, { title: '幕僚' }, 'PATCH')).status, 200);
  // Someone else's Agent still answers as before, whatever the name.
  await expectError(call('carol', '/agents/' + personal.id, { name: '我的幕僚' }, 'PATCH'), 404, 'NOT_FOUND');
});

void test('(migration 212): the upgrade cleans the names and titles that break the rule, and only those', async () => {
  const migration = await readFile(new URL('../migrations/212-agent-text-chars.sql', import.meta.url), 'utf8');
  const upgrade = migration.slice(migration.indexOf('DO $$'));
  assert.match(upgrade, /^DO \$\$[\s\S]*ADD CONSTRAINT agents_name_reserved/);
  const rows: [id: string, kind: string, name: string, title: string | null, nameAfter: string, titleAfter: string | null][] = [
    ['fine', 'personal', '👨\u200d💻 工程', '❤\ufe0f 收藏', '👨\u200d💻 工程', '❤\ufe0f 收藏'],
    ['fine_spaces', 'team', ' 前後有空白 ', null, ' 前後有空白 ', null],
    ['inside', 'team', '財\u200b務\u202e長', '產品\u2066顧問', '財務長', '產品顧問'],
    ['separators', 'team', '營運\u2028顧問\u2029', '客服\u2029專員', '營運顧問', '客服專員'],
    ['edges', 'personal', '\u200b\u3000助理 \ufeff', '\u200b 顧問\u3000\u200b', '助理', '顧問'],
    ['nothing', 'personal', '\u200b', '\u202e\u200b', '未命名 Agent', null],
    ['joiners', 'personal', '\u200d \u200d', '\u3164', '未命名 Agent', null],
    ['agent', 'personal', 'Ag\u200bent', null, '未命名 Agent', null],
    ['reserved', 'team', '幕 僚ＡＧＥＮＴ', '幕僚', '未命名 Agent', '幕僚'],
    ['reserved_hidden', 'personal', '我的\u200b幕僚', null, '未命名 Agent', null],
    ['reserved_blank', 'team', '幕僚\u2800', '\u2800', '未命名 Agent', null],
    ['reserved_blanks', 'personal', '幕\u{13441}僚\u{1d159}', '\u{13442}\u{16fe4}', '未命名 Agent', null],
    ['longer', 'personal', '行銷幕僚', null, '行銷幕僚', null],
    ['staff', 'staff', '我的幕僚', null, '我的幕僚', null],
  ];
  let after: unknown[] = [];
  await assert.rejects(admin.transaction().execute(async (tx) => {
    // A table of this session only, in front of the real one: the same columns, none of its checks yet.
    await sql`create temporary table agents on commit drop as select * from public.agents limit 0`.execute(tx);
    for (const [id, kind, name, title] of rows) {
      await sql`insert into pg_temp.agents (tenant_id, id, kind, name, title) values (${tenantId}, ${id}, ${kind}, ${name}, ${title})`.execute(tx);
    }
    await sql.raw(upgrade).execute(tx);
    after = (await sql<{ id: string; name: string; title: string | null; updated_at: Date | null }>`select id, name, title, updated_at
      from pg_temp.agents`.execute(tx)).rows.map((row) => [row.id, row.name, row.title, row.updated_at]).sort();
    throw new Error('roll back');
  }), /roll back/);
  assert.deepEqual(after, rows.map(([id, , , , name, title]) => [id, name, title, null]).sort());
});

void test('a personal Agent made without a look gets one none of the person\'s own Agents show, then the least used; others\' Agents do not count', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  const make = async (who: 'bob' | 'carol' | 'dave', input: object) => {
    const made = await call(who, '/agents', input);
    assert.equal(made.status, 201, made.text);
    return agentDetail.parse(made.json);
  };
  const looks: string[] = agentAvatars.filter((code) => code !== 'av01');
  const [, , crowded] = looks;
  assert.ok(crowded);
  assert.deepEqual((await listIds('carol')).filter((item) => item.kind === 'personal'), [], 'Carol starts without one');
  // Company Agents that Carol reads and Bob's own ones: neither counts as hers.
  const home = await channel('dave', 'private', ['bob']);
  for (let i = 0; i < 2; i += 1) {
    await make('dave', teamInput(home.id, { avatar: crowded }));
    await make('bob', { ...personalInput, avatar: crowded });
  }
  // One that stores none still shows its default, so that one is taken as well.
  const plain = await make('carol', { ...personalInput, avatar: null });
  assert.equal(plain.avatar, null);
  const mine: string[] = [defaultAvatarFor(plain.id, 'personal')];
  while (mine.length < looks.length) mine.push((await make('carol', personalInput)).avatar ?? 'none');
  assert.deepEqual([...mine].sort(), [...looks].sort(), 'every look once, never the staff Agent\'s');
  // All used once. One of them picked again by hand, as sent: the next one is another.
  const [again] = looks;
  assert.ok(again);
  assert.equal((await make('carol', { ...personalInput, avatar: again })).avatar, again);
  const next = (await make('carol', personalInput)).avatar;
  assert.ok(next && next !== again && looks.includes(next), String(next));
  // A company Agent made without one stores none, as before.
  assert.equal((await make('dave', teamInput(home.id))).avatar, null);
});

void test('only the owner of a personal Agent reads and turns the switch for other people\'s Agents\' questions', async () => {
  const personalInput = { ...teamInput('chn_unused'), kind: 'personal', home_channel_id: undefined, position: undefined };
  const made = await call('bob', '/agents', personalInput);
  assert.equal(made.status, 201, made.text);
  const mine = agentDetail.parse(made.json);
  assert.equal(mine.accept_agent_questions, true, 'on unless the owner turns it off');
  const stored = async (id: string) => (await sql<{ on: boolean }>`select accept_agent_questions as on from agents
    where id = ${id}`.execute(admin)).rows.at(0)?.on;
  const read = async (who: Parameters<typeof call>[0], id: string) =>
    agentDetail.parse((await call(who, '/agents/' + id)).json).accept_agent_questions;
  for (const on of [false, true, false]) {
    const set = await call('bob', '/agents/' + mine.id, { accept_agent_questions: on }, 'PATCH');
    assert.equal(set.status, 200, set.text);
    assert.equal(agentDetail.parse(set.json).accept_agent_questions, on);
    assert.equal(await read('bob', mine.id), on, 'the same after a reload');
    assert.equal(await stored(mine.id), on, 'br_a2a_target reads this column');
    const entry = audited.findLast((input) => input.action === 'agent.updated' && input.objectId === mine.id);
    assert.deepEqual([entry?.actorId, entry?.metadata],
      [people.bob.id, { fields: ['accept_agent_questions'], accept_agent_questions: on }]);
  }
  const both = await call('bob', '/agents/' + mine.id,
    { accept_agent_questions: false, avatar: 'av02', system_prompt: '假資料：新的規則' }, 'PATCH');
  assert.equal(both.status, 200, both.text);
  // Nobody else, core included, reads it or turns it back on: they cannot see Bob's personal Agent.
  for (const who of ['carol', 'alice', 'dave'] as const) {
    await expectError(call(who, '/agents/' + mine.id), 404, 'NOT_FOUND');
    await expectError(call(who, '/agents/' + mine.id, { accept_agent_questions: true }, 'PATCH'), 404, 'NOT_FOUND');
  }
  assert.equal(await stored(mine.id), false);

  // A company Agent has no switch: 400 for core, 403 for the others as for any change; and nobody reads a value.
  const home = await channel('dave', 'private', ['bob']);
  const team = await teamAt('dave', teamInput(home.id));
  await expectError(call('dave', '/agents/' + team.id, { accept_agent_questions: false }, 'PATCH'), 400, 'BAD_REQUEST');
  await expectError(call('bob', '/agents/' + team.id, { accept_agent_questions: false }, 'PATCH'), 403, 'FORBIDDEN');
  for (const who of ['dave', 'bob'] as const) assert.equal(await read(who, team.id), null, who);
  // Nor a staff Agent, which never takes other people's questions.
  const staff = (await listIds('bob')).find((item) => item.kind === 'staff');
  assert.ok(staff, 'bob\'s staff Agent');
  await expectError(call('bob', '/agents/' + staff.id, { accept_agent_questions: false }, 'PATCH'), 400, 'BAD_REQUEST');
  assert.equal(await read('bob', staff.id), null);
  for (const id of [team.id, staff.id]) assert.equal(await stored(id), true, 'unchanged');
});

void test('a channel-only agent with 「更外圈可提問」 stays with its channel members', async () => {
  const home = await channel('dave', 'private', ['bob']);
  const created = await call('dave', '/agents', teamInput(home.id, {
    channel_scope_id: home.id, guest_ask: true,
    grants: [{ subject: 'user', user_id: people.carol.id, level: 'assign' }, { subject: 'user', user_id: people.alice.id, level: 'ask' }],
  }));
  assert.equal(created.status, 201, created.text);
  const agent = agentDetail.parse(created.json);
  assert.equal(agent.channel_scope_id, home.id);
  // Bob is in the channel: he uses it.
  assert.ok((await listIds('bob', 'team')).some((item) => item.id === agent.id));
  // Carol (outer, assign exception) and Alice (core, ask exception) are not: not listed, 404 on detail and DM.
  for (const who of ['carol', 'alice'] as const) {
    assert.ok(!(await listIds(who, 'team')).some((item) => item.id === agent.id), who);
    await expectError(call(who, '/agents/' + agent.id), 404, 'NOT_FOUND');
    await expectError(call(who, agentApiPaths.agentDm(agent.id).slice('/api'.length), { body: '你好' }), 404, 'NOT_FOUND');
  }
});

void test('groups: admins only; adding Bob raises him to assign, removing him returns him to ask at once', async () => {
  await expectError(call('bob', '/groups'), 403, 'FORBIDDEN');
  await expectError(call('bob', '/groups', { name: unique('g') }), 403, 'FORBIDDEN');
  const group = groupRecord.parse((await call('alice', '/groups', { name: unique('reviewers') })).json);
  const home = await channel('alice', 'private');
  const agent = await teamAt('alice', teamInput(home.id, {
    grants: [{ subject: 'group', group_id: group.id, level: 'assign' }],
  }));
  assert.equal((await listIds('bob')).find((item) => item.id === agent.id)?.my_use, 'ask');
  assert.equal((await call('alice', '/groups/' + group.id + '/members', { user_id: people.bob.id })).status, 201);
  assert.equal((await listIds('bob')).find((item) => item.id === agent.id)?.my_use, 'assign');
  assert.equal((await call('alice', '/groups/' + group.id + '/members/' + people.bob.id, undefined, 'DELETE')).status, 200);
  assert.equal((await listIds('bob')).find((item) => item.id === agent.id)?.my_use, 'ask');
  assert.equal(agentDetail.parse((await call('bob', '/agents/' + agent.id)).json).my_use, 'ask');
  assert.ok(audited.some((input) => input.action === 'group.member_removed' && input.objectId === group.id));
});

void test('while Computer Use may run, a new group with members waits, also with only its creator in it; an empty one does not', async () => {
  // A group lets its members use the Agents it is given to, so any member at all counts, the creator too.
  const make = (name: string, members: Who[]) => call('dave', '/groups', { name, member_ids: members.map((key) => people[key].id) });
  const withBob = unique('reviewers'), ownOnly = unique('editors');
  const work = await mayRunComputerUse(admin, tenantId, people.dave.id);
  try {
    for (const [name, members] of [[withBob, ['bob']], [ownOnly, ['dave']]] as const) {
      const waits = await make(name, [...members]);
      assert.equal(waits.status, 400, waits.text);
      assert.equal(chatApiError.parse(waits.json).error.message, computerUseRunningText);
    }
    const written = await sql`select 1 from groups where tenant_id = ${tenantId} and name in (${withBob}, ${ownOnly})`.execute(admin);
    assert.equal(written.rows.length, 0, 'the groups that waited were not written');
    assert.equal((await make(unique('empty'), [])).status, 201);
  } finally {
    await work.stop();
  }
  assert.equal((await make(withBob, ['bob'])).status, 201);
});

void test('revocation while OpenFGA still allows: the affected agent stays hidden until both sides are reconciled', async () => {
  const group = groupRecord.parse((await call('alice', '/groups', { name: unique('stale'), member_ids: [people.bob.id, people.carol.id] })).json);
  const home = await channel('alice', 'private');
  const agent = await teamAt('alice', teamInput(home.id, {
    grants: [{ subject: 'group', group_id: group.id, level: 'assign' }],
  }));
  const open = await channel('alice', 'public', ['bob', 'carol']);
  const posted = messageRecord.parse((await call('alice', '/channels/' + open.id + '/messages',
    { topic: 'general', body: '請 @[產品經理](' + agent.id + ') 看看' })).json);
  assert.equal((await listIds('carol')).find((item) => item.id === agent.id)?.my_use, 'assign');

  fga.failWrites = true;
  try {
    assert.equal((await call('alice', '/groups/' + group.id + '/members/' + people.carol.id, undefined, 'DELETE')).status, 200);
    // OpenFGA still has the old tuple…
    assert.equal(await fga.useLevel(tenantId, people.carol.id, agent.id), 'assign');
    // …but the API hides the agent from everyone whose access depends on the unsynced group.
    for (const who of ['carol', 'bob'] as const) {
      assert.ok(!(await listIds(who)).some((item) => item.id === agent.id), who);
      await expectError(call(who, '/agents/' + agent.id), 404, 'NOT_FOUND');
      const page = (await call(who, '/channels/' + open.id + '/messages')).text;
      assert.ok(!page.includes(agent.id) && page.includes('請 @Agent 看看'), who);
    }
  } finally {
    fga.failWrites = false;
  }
  assert.ok(await sync.reconcile(tenantId));
  // Carol is back to what the outer tier allows (ask); Bob keeps the group's assign.
  assert.equal((await listIds('carol')).find((item) => item.id === agent.id)?.my_use, 'ask');
  assert.equal((await listIds('bob')).find((item) => item.id === agent.id)?.my_use, 'assign');
  const bobPage = messagePage.parse((await call('bob', '/channels/' + open.id + '/messages')).json);
  assert.equal(bobPage.items.find((item) => item.id === posted.id)?.body, '請 @[產品經理](' + agent.id + ') 看看');
});

void test('mentions of agents a reader cannot use become 「@Agent」 in history, edits and realtime', async () => {
  const home = await channel('dave', 'private', ['bob']);
  const agent = agentDetail.parse((await call('dave', '/agents', teamInput(home.id, { channel_scope_id: home.id }))).json);
  const open = await channel('dave', 'public', ['bob', 'carol']);
  const carol = connect('carol');
  const bob = connect('bob');
  await Promise.all([carol.ready, bob.ready]);
  try {
    const body = '@[產品經理](' + agent.id + ') 請看 @[Bob](' + people.bob.id + ') 的稿，@[](agt_) 不是提及';
    const sent = await call('dave', '/channels/' + open.id + '/messages', { topic: 'general', body });
    assert.equal(sent.status, 201);
    const message = messageRecord.parse(sent.json);
    assert.equal(message.body, body);
    const pushed = (client: ReturnType<typeof connect>) => waitFor(() => client.frames.find((frame) =>
      frame.type === 'message.created' && frame.message.id === message.id));
    const toCarol = await pushed(carol);
    const toBob = await pushed(bob);
    assert.ok(toCarol.type === 'message.created' && toBob.type === 'message.created');
    assert.equal(toCarol.message.body, '@Agent 請看 @[Bob](' + people.bob.id + ') 的稿，@[](agt_) 不是提及');
    assert.ok(!JSON.stringify(toCarol).includes(agent.id) && !JSON.stringify(toCarol).includes('產品經理'));
    assert.equal(toBob.message.body, body);
    const history = (await call('carol', '/channels/' + open.id + '/messages')).text;
    assert.ok(!history.includes(agent.id) && !history.includes('產品經理'));
    assert.deepEqual(messagePage.parse(JSON.parse(history)).items.find((item) => item.id === message.id)?.mentions, [people.bob.id]);

    const edited = await call('dave', '/messages/' + message.id, { body: '改成 @[產品經理](' + agent.id + ')' }, 'PATCH');
    assert.equal(edited.status, 200);
    const editToCarol = await waitFor(() => carol.frames.find((frame) => frame.type === 'message.edited' && frame.message.id === message.id));
    assert.ok(editToCarol.type === 'message.edited');
    assert.equal(editToCarol.message.body, '改成 @Agent');
  } finally {
    carol.socket.close();
    bob.socket.close();
  }
});

void test('OpenFGA down or slow: team agents disappear, team creation fails closed, chat keeps working', async () => {
  const home = await channel('dave', 'private', ['bob']);
  const agent = agentDetail.parse((await call('dave', '/agents', teamInput(home.id, { channel_scope_id: home.id }))).json);
  const open = await channel('dave', 'public', ['bob']);
  const body = '@[產品經理](' + agent.id + ') 幫忙';
  for (const outage of ['down', 'slow'] as const) {
    if (outage === 'down') fga.down = true;
    else fga.delayMs = timeoutMs + 700;
    try {
      const mine = await listIds('bob');
      assert.ok(mine.length > 0 && mine.every((item) => item.kind !== 'team'), outage);
      assert.ok(mine.some((item) => item.kind === 'staff'));
      await expectError(call('bob', '/agents/' + agent.id), 404, 'NOT_FOUND');
      const name = unique('down');
      await expectError(call('dave', '/agents', teamInput(home.id, { name })), 503, 'UNAVAILABLE');
      const sent = await call('dave', '/channels/' + open.id + '/messages', { topic: 'general', body });
      assert.equal(sent.status, 201, outage);
      assert.equal(messageRecord.parse(sent.json).body, '@Agent 幫忙');
      const page = messagePage.parse((await call('bob', '/channels/' + open.id + '/messages')).json);
      assert.equal(page.items.at(-1)?.body, '@Agent 幫忙');
      fga.down = false;
      fga.delayMs = 0;
      assert.ok(await sync.reconcile(tenantId));
      assert.ok(!(await listIds('dave')).some((item) => item.name === name), 'nothing was created');
      assert.equal(messagePage.parse((await call('bob', '/channels/' + open.id + '/messages')).json).items.at(-1)?.body, body);
      assert.ok((await listIds('bob')).some((item) => item.id === agent.id));
    } finally {
      fga.down = false;
      fga.delayMs = 0;
    }
  }
});

void test('the answer to a team Agent request stays the same, and the server log names the reason', async () => {
  const home = await channel('dave', 'private', ['bob']);
  const input = teamInput(home.id);
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  fga.failWrites = true;
  try {
    const { status, json, text } = await call('dave', '/agents', input);
    assert.equal(status, 503, text);
    assert.deepEqual(json, { error: { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: true } });
    assert.ok(!text.includes('call_failed'), text);
  } finally {
    fga.failWrites = false;
    console.error = original;
  }
  assert.deepEqual(lines.filter((line) => line.startsWith('[onError]')), ['[onError] ApiError | code=UNAVAILABLE | reason=call_failed']);
  assert.ok(await sync.reconcile(tenantId));
  assert.ok(!(await listIds('dave')).some((item) => item.name === input.name), 'nothing was created');
  const created = await call('dave', '/agents', input);
  assert.equal(created.status, 201, created.text);
});

void test('private channel names collide only with the same creator\'s private channels', async () => {
  const name = unique('Same');
  await channel('alice', 'private', [], name);
  await channel('dave', 'public', [], name.toUpperCase());
  await channel('dave', 'private', [], name.toLowerCase());
  await expectError(call('dave', '/channels', { name, visibility: 'public' }), 409, 'CONFLICT');
  await expectError(call('alice', '/channels', { name: name.toUpperCase(), visibility: 'private' }), 409, 'CONFLICT');
});

void test('the knowledge role reads no agent at all: no cards, no prompts, no use lists', async () => {
  const home = await channel('dave', 'public');
  const agent = agentDetail.parse((await call('dave', '/agents', teamInput(home.id))).json);
  assert.ok(agent.id, 'control: a team agent exists');
  for (const query of [sql`select id, name, capability from agent_cards`, sql`select kind from agents`,
    sql`select system_prompt from agents`, sql`select * from agents`, sql`select * from agent_grants`,
    sql`select * from groups`, sql`select * from authz_sync`]) {
    await assert.rejects(admin.transaction().execute(async (tx) => {
      await sql`set local role brain_ripple_knowledge`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
      await query.execute(tx);
    }), { code: '42501' });
  }
});


void test('D1 positions: core only; demotion at once; a promotion waits for a second, different core member', async () => {
  const home = await channel('alice', 'public', ['bob', 'carol']);
  const agent = await teamAt('alice', teamInput(home.id));
  const path = '/agents/' + agent.id + '/position';
  const carolUse = async () => agentDetail.parse((await call('carol', '/agents/' + agent.id)).json).my_use;
  assert.equal(await carolUse(), 'ask');
  await expectError(call('bob', path, { position: 'outer' }, 'PUT'), 403);
  await expectError(call('alice', path, { position: 'boss' }, 'PUT'), 400);

  // Demotion (inner → outer): immediate, audited, OpenFGA confirmed before the answer.
  const demoted = await call('alice', path, { position: 'outer' }, 'PUT');
  assert.equal(demoted.status, 200, demoted.text);
  assert.equal(agentRecord.parse(demoted.json).position, 'outer');
  assert.equal(await carolUse(), 'assign');
  assert.ok(audited.some((input) => input.action === 'agent.position_changed' && input.objectId === agent.id
    && JSON.stringify(input.metadata) === JSON.stringify({ position_before: 'inner', position_after: 'outer' })));
  assert.deepEqual(await fga.agentPosition(tenantId, agent.id), { object: ['outer'], subject: ['outer'] });

  // Promotion (outer → inner): 202, nothing changes until a different core member confirms.
  const asked = await call('alice', path, { position: 'inner' }, 'PUT');
  assert.equal(asked.status, 202, asked.text);
  const change = tierChangeRecord.parse(asked.json);
  assert.deepEqual([change.subject, change.kind, change.from_tier, change.to_tier, change.status],
    ['agent', 'promote', 'outer', 'inner', 'pending_confirmation']);
  assert.equal(await carolUse(), 'assign');
  await expectError(call('alice', path, { position: 'core' }, 'PUT'), 409);
  await expectError(call('alice', tierChangeApiPaths.confirm(change.id).replace('/api', ''), {}), 403);
  await expectError(call('bob', tierChangeApiPaths.confirm(change.id).replace('/api', ''), {}), 403);
  const confirmed = await call('dave', tierChangeApiPaths.confirm(change.id).replace('/api', ''), {});
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(tierChangeRecord.parse(confirmed.json).status, 'confirmed');
  assert.equal(await carolUse(), 'ask');
  assert.deepEqual(await fga.agentPosition(tenantId, agent.id), { object: ['inner'], subject: ['inner'] });
  assert.ok(audited.some((input) => input.action === 'agent.position_change_confirmed' && input.objectId === change.id));

  // Only company agents have a position.
  const staffId = (await listIds('alice', 'staff'))[0]?.id ?? '';
  await expectError(call('alice', '/agents/' + staffId + '/position', { position: 'outer' }, 'PUT'), 400);
});

void test('D1 review list: core only; confirming an approve entry gives assign, never approve; decided items are final', async () => {
  const home = await channel('alice', 'private', ['bob']);
  const agent = await teamAt('alice', teamInput(home.id));
  const review = async (kind: string, subject: string, subjectId: string, level: string, oldLevel: string | null = null) => {
    const id = 'rvw_' + randomUUID().replaceAll('-', '');
    await sql`insert into d1_review (id, tenant_id, agent_id, kind, subject, subject_id, level, old_level)
      values (${id}, ${tenantId}, ${agent.id}, ${kind}, ${subject}, ${subjectId}, ${level}, ${oldLevel})`.execute(admin);
    return id;
  };
  const approveItem = await review('approve_grant', 'user', people.carol.id, 'approve');
  const channelItem = await review('channel_grant', 'channel', home.id, 'assign');
  const widenedItem = await review('widened', 'user', people.bob.id, 'assign', 'ask');
  const list = d1ReviewPaths.list.replace('/api', '');
  const decide = (id: string) => d1ReviewPaths.decide(id).replace('/api', '');
  await expectError(call('bob', list), 403);
  await expectError(call('bob', decide(approveItem), { decision: 'confirm' }), 403);
  // RLS as well: a non-core session reads no rows even with SQL.
  const leaked = await withSession(db, { tenantId, userId: people.bob.id }, (tx) => sql`select id from d1_review`.execute(tx));
  assert.equal(leaked.rows.length, 0);

  const items = d1ReviewList.parse((await call('alice', list)).json).items.filter((item) => item.agent_id === agent.id);
  assert.deepEqual(items.map((item) => item.status), ['pending', 'pending', 'pending']);
  assert.equal(agentDetail.parse((await call('carol', '/agents/' + agent.id)).json).my_use, 'ask');

  const approved = d1ReviewRecord.parse((await call('alice', decide(approveItem), { decision: 'confirm' })).json);
  assert.equal(approved.status, 'confirmed');
  assert.equal(agentDetail.parse((await call('carol', '/agents/' + agent.id)).json).my_use, 'assign', 'assign, not approve');
  const scoped = d1ReviewRecord.parse((await call('alice', decide(channelItem), { decision: 'confirm' })).json);
  assert.equal(scoped.status, 'confirmed');
  assert.equal(agentDetail.parse((await call('alice', '/agents/' + agent.id)).json).channel_scope_id, home.id);
  await expectError(call('dave', '/agents/' + agent.id), 404, 'NOT_FOUND');
  await expectError(call('carol', '/agents/' + agent.id), 404, 'NOT_FOUND');
  assert.ok((await listIds('bob', 'team')).some((item) => item.id === agent.id));
  // A widened row is signed before the migration's --apply only (this agent has a position already).
  await expectError(call('alice', decide(widenedItem), { decision: 'drop', remedy: { kind: 'exclude' } }), 409);
  await expectError(call('alice', decide(widenedItem), { decision: 'confirm' }), 409);
  // A remedy belongs to a widened drop only.
  await expectError(call('alice', decide(approveItem), { decision: 'confirm', remedy: { kind: 'exclude' } }), 400);
  await expectError(call('alice', decide(approveItem), { decision: 'drop', remedy: { kind: 'exclude' } }), 409);
  for (const [id, action] of [[approveItem, 'authz.d1_review_confirmed'], [channelItem, 'authz.d1_review_confirmed']] as const) {
    assert.ok(audited.some((input) => input.action === action && input.objectId === id), action);
  }
});

void test('a new agent starts at outer; clearing a channel scope and a first position wait for a second core member', async () => {
  const home = await channel('alice', 'public', ['bob']);
  const confirm = (id: string) => tierChangeApiPaths.confirm(id).replace('/api', '');
  const plain = agentDetail.parse((await call('alice', '/agents', teamInput(home.id))).json);
  assert.equal(plain.position, 'outer', 'default outer');

  // Setting a scope on an agent without one narrows it: at once.
  const scoped = await call('alice', '/agents/' + plain.id, { channel_scope_id: home.id }, 'PATCH');
  assert.equal(scoped.status, 200, scoped.text);
  await expectError(call('carol', '/agents/' + plain.id), 404, 'NOT_FOUND');
  // Clearing it widens: it must be the only field, and it waits for a second, different core member.
  await expectError(call('alice', '/agents/' + plain.id, { channel_scope_id: null, name: 'x' }, 'PATCH'), 400);
  const asked = await call('alice', '/agents/' + plain.id, { channel_scope_id: null }, 'PATCH');
  assert.equal(asked.status, 202, asked.text);
  const change = tierChangeRecord.parse(asked.json);
  assert.deepEqual([change.subject, change.kind, change.from_tier, change.to_tier, change.from_channel_scope_id, change.to_channel_scope_id],
    ['agent', 'scope', null, null, home.id, null]);
  await expectError(call('carol', '/agents/' + plain.id), 404, 'NOT_FOUND');
  await expectError(call('alice', '/agents/' + plain.id, { channel_scope_id: null }, 'PATCH'), 409);
  await expectError(call('alice', '/agents/' + plain.id + '/position', { position: 'core' }, 'PUT'), 409);
  await expectError(call('alice', confirm(change.id), {}), 403);
  const widened = await call('dave', confirm(change.id), {});
  assert.equal(widened.status, 200, widened.text);
  assert.equal(tierChangeRecord.parse(widened.json).status, 'confirmed');
  assert.equal(agentDetail.parse((await call('carol', '/agents/' + plain.id)).json).my_use, 'assign');
  assert.ok(audited.some((input) => input.action === 'agent.position_change_requested' && input.objectId === change.id
    && JSON.stringify(input.metadata) === JSON.stringify({ target_id: plain.id, kind: 'scope', to_tier: null })));

  // A first position (an agent from before the migration): the request starts from null and confirming applies it.
  const legacyId = 'agt_' + randomUUID();
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability, home_channel_id)
    values (${legacyId}, ${tenantId}, 'team', ${unique('S4 無職位').slice(0, 60)}, ${people.alice.id}, 'S4 測試', 'bridge',
      ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
      ${JSON.stringify({ summary: 'S4', skills: [], examples: [] })}, ${home.id})`.execute(admin);
  const first = await call('alice', '/agents/' + legacyId + '/position', { position: 'outer' }, 'PUT');
  assert.equal(first.status, 202, first.text);
  const firstChange = tierChangeRecord.parse(first.json);
  assert.equal(firstChange.from_tier, null);
  const applied = await call('dave', confirm(firstChange.id), {});
  assert.equal(applied.status, 200, applied.text);
  assert.equal(tierChangeRecord.parse(applied.json).status, 'confirmed', 'not void (must-fix 3)');
  const stored = (await sql<{ position_tier: string | null }>`select position_tier from agents where id = ${legacyId}`.execute(admin)).rows;
  assert.equal(stored[0]?.position_tier, 'outer');
  assert.equal(agentDetail.parse((await call('carol', '/agents/' + legacyId)).json).my_use, 'assign');
});

void test('PATCH turning off open to outer on an S4 agent with no position answers 400', async () => {
  const home = await channel('alice', 'public', ['bob']);
  const legacyId = 'agt_' + randomUUID();
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
      home_channel_id, open_to_outer)
    values (${legacyId}, ${tenantId}, 'team', ${unique('S4 開放').slice(0, 60)}, ${people.alice.id}, 'S4 測試', 'bridge',
      ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
      ${JSON.stringify({ summary: 'S4', skills: [], examples: [] })}, ${home.id}, true)`.execute(admin);
  const pushed = async () => {
    await sync.markPendingCommitted(tenantId, { type: 'agent', id: legacyId });
    assert.ok(await sync.flush(tenantId, [{ type: 'agent', id: legacyId }]));
  };
  try {
    await pushed();
    const refused = await call('alice', '/agents/' + legacyId, { open_to_outer: false }, 'PATCH');
    assert.equal(refused.status, 400, refused.text);
    assert.equal(chatApiError.parse(refused.json).error.message, grantRefusalMessages.open_to_outer);
    const flag = async () => (await sql<{ open_to_outer: boolean }>`select open_to_outer from agents
      where id = ${legacyId}`.execute(admin)).rows[0].open_to_outer;
    assert.equal(await flag(), true);
    // Control: the same core member renames the agent, and turns the flag off on an agent that has a position.
    const renamed = await call('alice', '/agents/' + legacyId, { name: unique('S4 改名').slice(0, 60) }, 'PATCH');
    assert.equal(renamed.status, 200, renamed.text);
    await sql`update agents set position_tier = 'outer' where id = ${legacyId}`.execute(admin);
    await pushed();
    const closed = await call('alice', '/agents/' + legacyId, { open_to_outer: false }, 'PATCH');
    assert.equal(closed.status, 200, closed.text);
    assert.equal(await flag(), false);
  } finally {
    await sql`delete from agents where id = ${legacyId}`.execute(admin);
    await pushed();
  }
});

void test('pnpm authz:d1-migrate: sign-off first; --apply refuses until every widened row is signed; drops carry a remedy', async () => {
  const home = await channel('alice', 'public', ['bob', 'carol']);
  const room = await channel('alice', 'private', ['carol']);
  const group = groupRecord.parse((await call('alice', '/groups', { name: unique('leads'), member_ids: [people.carol.id] })).json);
  const setTier = async (who: Who, tier: string) => {
    await sql`update member_tiers set tier = ${tier}, updated_at = now() where tenant_id = ${tenantId} and user_id = ${people[who].id}`
      .execute(admin);
    await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
    assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  };
  await setTier('bob', 'inner');
  try {
    const legacy = async (name: string, openToOuter: boolean, grants: [string, string, string][], excluded: [string, string][] = []) => {
      const id = 'agt_' + randomUUID();
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
          home_channel_id, open_to_outer, guest_ask)
        values (${id}, ${tenantId}, 'team', ${unique(name).slice(0, 60)}, ${people.alice.id}, 'S4 測試', 'bridge',
          ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
          ${JSON.stringify({ summary: 'S4', skills: [], examples: [] })}, ${home.id}, ${openToOuter}, false)`.execute(admin);
      for (const [subject, subjectId, level] of grants) {
        await sql`insert into agent_grants (tenant_id, agent_id, subject, subject_id, level)
          values (${tenantId}, ${id}, ${subject}, ${subjectId}, ${level})`.execute(admin);
      }
      for (const [subject, subjectId] of excluded) {
        await sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id)
          values (${tenantId}, ${id}, ${subject}, ${subjectId})`.execute(admin);
      }
      return id;
    };
    const closed = await legacy('S4 內部', false, [
      ['user', people.bob.id, 'assign'], // kept: extra_assign
      ['group', group.id, 'ask'], // dropped: Carol is outer and asks anyway
      ['user', people.carol.id, 'approve'], // review: approve is never mapped
      ['channel', home.id, 'assign'], // review: could become a channel-only agent
      ['role', 'admin', 'assign'], // review: core assigns anyway
    ], [['user', people.dave.id]]);
    const open = await legacy('S4 開放', true, []);
    const byExclude = await legacy('S4 排除', false, [['user', people.bob.id, 'assign']]);
    const byPosition = await legacy('S4 職位', false, [['user', people.bob.id, 'assign']]);
    const byScope = await legacy('S4 頻道', false, [['user', people.bob.id, 'assign']]);
    const only = [closed, open, byExclude, byPosition, byScope];
    const session = { tenantId, userId: people.alice.id };
    const positions = async () => (await sql<{ id: string; position_tier: string | null; channel_scope_id: string | null }>`
      select id, position_tier, channel_scope_id from agents where id = any(${only}::text[]) order by id`.execute(admin)).rows;
    const grants = async () => (await sql<{ subject: string; subject_id: string; level: string }>`select subject, subject_id, level
      from agent_grants where agent_id = ${closed} order by subject, subject_id`.execute(admin)).rows;
    const list = d1ReviewPaths.list.replace('/api', '');
    const decide = (id: string) => d1ReviewPaths.decide(id).replace('/api', '');
    const ask = async (who: Who, path: string, input?: object) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const answer = await call(who, path, input);
        if (answer.status !== 503 || Date.now() > deadline) return answer;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    };
    const rows = async () => {
      const answer = await ask('alice', list);
      assert.equal(answer.status, 200, 'review list answered ' + String(answer.status) + ': ' + answer.text);
      return d1ReviewList.parse(answer.json).items.filter((item) => only.includes(item.agent_id));
    };
    const bobRow = async (agentId: string) => {
      const row = (await rows()).find((item) => item.kind === 'widened' && item.agent_id === agentId && item.subject_id === people.bob.id);
      assert.ok(row, 'widened row for Bob on ' + agentId);
      return row;
    };

    // Only a core member may run it.
    await assert.rejects(runD1Migration(db, recordingAudit, sync, { tenantId, userId: people.bob.id }, false, only));
    // Dry run: agents untouched (no position = nobody can use them, fail closed); the sign-off rows are written.
    const dry = await runD1Migration(db, recordingAudit, null, session, false, only);
    assert.equal(dry.applied, false);
    assert.equal(dry.agents.length, 5);
    assert.ok((await positions()).every((row) => row.position_tier === null), 'dry run changes no agent');
    assert.equal((await grants()).length, 5);
    assert.equal(await fga.useLevel(tenantId, people.bob.id, byExclude), null);
    const bobOnExclude = await bobRow(byExclude);
    assert.deepEqual([bobOnExclude.status, bobOnExclude.level, bobOnExclude.old_level, bobOnExclude.rule, bobOnExclude.tier, bobOnExclude.group_key],
      ['pending', 'approve', 'assign', 'approve_by_tier', 'inner', null], 'inner position: signed one by one');
    const bobOnOpen = await bobRow(open);
    assert.equal(bobOnOpen.group_key, 'approve_by_tier:inner', 'outer position, wide S4 list: signed per group');

    // --apply refuses while anything widened is unsigned, lists it, and changes nothing.
    await assert.rejects(runD1Migration(db, recordingAudit, sync, session, true, only), (error: unknown) => {
      assert.ok(error instanceof D1NotSigned);
      assert.ok(error.report.unsigned.some((entry) => entry.agent_id === byExclude && entry.subject_id === people.bob.id
        && entry.reason === 'pending'));
      return true;
    });
    assert.ok((await positions()).every((row) => row.position_tier === null));

    // 「不同意」 needs a remedy that really takes the widening away.
    await expectError(ask('alice', decide(bobOnExclude.id), { decision: 'drop' }), 400);
    await expectError(ask('alice', decide(bobOnExclude.id), { decision: 'drop', remedy: { kind: 'channel_scope', channel_id: home.id } }), 400,
      'BAD_REQUEST');
    await expectError(ask('alice', decide(bobOnExclude.id), { decision: 'drop', remedy: { kind: 'position', position: 'inner' } }), 400);
    for (const [agentId, remedy] of [
      [byExclude, { kind: 'exclude' }], // (a)
      [byPosition, { kind: 'position', position: 'core' }],
      [byScope, { kind: 'channel_scope', channel_id: room.id }],
    ] as const) {
      const row = await bobRow(agentId);
      const dropped = await ask('alice', decide(row.id), { decision: 'drop', remedy });
      assert.equal(dropped.status, 200, dropped.text);
      assert.deepEqual([d1ReviewRecord.parse(dropped.json).status, d1ReviewRecord.parse(dropped.json).remedy], ['dropped', remedy]);
      assert.ok(audited.some((input) => input.action === 'authz.d1_review_dropped' && input.objectId === row.id
        && input.metadata && 'remedy' in input.metadata && input.metadata.remedy === remedy.kind));
    }

    // Group sign-off: one decision, every row of the group audited with the same batch id.
    const groupPath = (key: string) => d1ReviewPaths.decideGroup(key).replace('/api', '');
    await expectError(ask('bob', groupPath('approve_by_tier:inner'), { decision: 'confirm' }), 403);
    await expectError(ask('alice', groupPath('approve_by_tier:inner'), { decision: 'drop', remedy: { kind: 'channel_scope', channel_id: room.id } }), 400);
    await expectError(ask('alice', groupPath('nope:inner'), { decision: 'confirm' }), 404);
    const keys = [...new Set((await rows()).filter((row) => row.status === 'pending' && row.group_key).map((row) => row.group_key ?? ''))];
    assert.ok(keys.includes('approve_by_tier:inner'));
    for (const key of keys) {
      const signed = await ask('alice', groupPath(key), { decision: 'confirm' });
      assert.equal(signed.status, 200, signed.text);
      const items = d1ReviewList.parse(signed.json).items;
      assert.ok(items.length > 0 && items.every((item) => item.status === 'confirmed' && item.group_key === key));
      const batch = items[0]?.batch_id;
      assert.match(String(batch), /^bat_[a-f0-9]{32}$/);
      assert.ok(items.every((item) => item.batch_id === batch));
      const records = audited.filter((input) => input.action === 'authz.d1_review_confirmed' && input.metadata
        && 'batch_id' in input.metadata && input.metadata.batch_id === batch);
      assert.deepEqual(records.map((input) => input.objectId).sort(), items.map((item) => item.id).sort(), 'one audit record per row');
    }

    // The rest one by one. The remedies changed the plan (the room scope lets Carol ask byScope): the next run writes
    // those rows, which need signing too.
    for (let round = 0; ; round += 1) {
      const report = await runD1Migration(db, recordingAudit, null, session, false, only);
      const pending = report.unsigned.filter((entry) => entry.reason === 'pending');
      if (pending.length === 0) break;
      assert.ok(round < 3, 'sign-off converges');
      const current = await rows();
      for (const entry of pending) {
        const row = current.find((item) => item.kind === 'widened' && item.agent_id === entry.agent_id
          && item.subject_id === entry.subject_id && item.status === 'pending');
        assert.ok(row);
        const signed = await ask('alice', decide(row.id), { decision: 'confirm' });
        assert.equal(signed.status, 200, signed.text);
      }
    }

    await assert.rejects(runD1Migration(db, recordingAudit, sync, { tenantId, userId: people.dave.id }, true, only),
      (error: unknown) => {
        assert.ok(error instanceof D1NotSigned);
        assert.deepEqual(error.report.unsigned.map((entry) => [entry.agent_id, entry.reason]), [[byPosition, 'needs_workspace_admin']]);
        return true;
      });
    const notices = async (who: Who) => Number((await sql<{ n: string }>`select count(*) as n from staff_messages
      where owner_id = ${people[who].id} and role = 'staff' and body like ${`%D1 遷移%${defaultTierLabels.core}%`}`.execute(admin)).rows[0]?.n);
    const done = await runD1Migration(db, recordingAudit, sync, session, true, only);
    assert.equal(done.applied, true);
    assert.deepEqual([await notices('alice'), await notices('dave'), await notices('bob')], [1, 1, 0]);
    assert.deepEqual((await positions()).map((row) => [row.id, row.position_tier, row.channel_scope_id]).sort(), [
      [closed, 'inner', null], [open, 'outer', null], [byExclude, 'inner', null], [byPosition, 'core', null], [byScope, 'inner', room.id],
    ].sort());
    // Bob after drop + (a) / (b) / (c): no approve anywhere.
    assert.equal(await fga.useLevel(tenantId, people.bob.id, byExclude), null);
    assert.equal(await fga.useLevel(tenantId, people.bob.id, byPosition), 'assign');
    assert.equal(await fga.useLevel(tenantId, people.bob.id, byScope), null);
    assert.equal(agentDetail.parse((await ask('bob', '/agents/' + byPosition)).json).my_use, 'assign');
    await expectError(ask('bob', '/agents/' + byExclude), 404, 'NOT_FOUND');
    // Signed widenings do apply (Bob's approve on the open agent was confirmed with its group).
    assert.equal(await fga.useLevel(tenantId, people.bob.id, open), 'approve');

    assert.deepEqual((await grants()).map((row) => [row.subject, row.subject_id, row.level]), [['user', people.bob.id, 'assign']]);
    const pending = (await sql<{ kind: string }>`select kind from d1_review where agent_id = ${closed}
      and kind <> 'widened' order by kind`.execute(admin)).rows.map((row) => row.kind);
    assert.deepEqual(pending, ['approve_grant', 'channel_grant', 'role_grant']);
    // Fail closed: what was not mapped grants nothing; the exclusion kept Dave out before any position existed.
    assert.equal(await fga.useLevel(tenantId, people.carol.id, closed), 'ask');
    assert.equal(await fga.useLevel(tenantId, people.dave.id, closed), null);
    assert.equal(await fga.useLevel(tenantId, people.carol.id, open), 'assign');
    assert.deepEqual(await fga.agentPosition(tenantId, closed), { object: ['inner'], subject: ['inner'] });
    assert.ok(audited.some((input) => input.action === 'authz.d1_migrated'));
    // Widened rows are final once migrated.
    await expectError(ask('alice', decide((await bobRow(open)).id), { decision: 'drop', remedy: { kind: 'exclude' } }), 409);

    // Idempotent: nothing left to do, no duplicate rows.
    const reviewCount = async () => Number((await sql<{ n: string }>`select count(*) as n from d1_review
      where agent_id = any(${only}::text[])`.execute(admin)).rows[0]?.n);
    const before = await reviewCount();
    const again = await runD1Migration(db, recordingAudit, sync, session, true, only);
    assert.equal(again.agents.length, 0);
    assert.deepEqual([...again.skipped].sort(), [...only].sort());
    assert.equal(await reviewCount(), before);

    const markdown = d1ReportMarkdown(dry);
    assert.ok(markdown.includes('核准授權') && markdown.includes('試跑') && markdown.includes('失敗關閉'));
    // The word for a member's level, as in the server's other messages.
    assert.ok(markdown.includes('規則 × 身分整批簽') && markdown.includes('身分夠、') && !markdown.includes('職等'));
    if (process.env.D1_REPORT_OUT) {
      const { writeFile } = await import('node:fs/promises');
      // Stable ids for the committed report: people first (their ids contain the run), then the rest.
      const labelled = Object.entries(people).reduce((out, [name, person]) => out.replaceAll(person.id, 'usr_' + name), markdown);
      const named = [[closed, 'agt_s4_closed'], [open, 'agt_s4_open'], [byExclude, 'agt_s4_exclude'],
        [byPosition, 'agt_s4_position'], [byScope, 'agt_s4_scope'], [home.id, 'chn_product'], [room.id, 'chn_room'],
        [group.id, 'grp_leads']].reduce((out, [id, label]) => out.replaceAll(id, label), labelled)
        .replace(new RegExp('S4 (內部|開放|排除|職位|頻道)-' + run + '-[0-9a-f]{6}', 'g'), 'S4 $1');
      await writeFile(process.env.D1_REPORT_OUT, named + '\n');
    }
  } finally {
    await setTier('bob', 'outer');
  }
});

void test('four tiers drive channel creation, Agent use and exclusions, data reads, A3, and tier changes', async () => {
  const peopleByTier = { core: 'alice', inner: 'dave', outer: 'bob', guest: 'carol' } as const;
  const tierOrder = ['core', 'inner', 'outer', 'guest'] as const;
  await expectError(call('alice', '/members/' + people.alice.id + '/tier', { tier: 'inner' }, 'PUT'), 400);
  await sql`update member_tiers set tier = 'inner', updated_at = now()
    where tenant_id = ${tenantId} and user_id = ${people.dave.id}`.execute(admin);
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  assert.equal((await call('alice', '/members/' + people.carol.id + '/tier', { tier: 'guest' }, 'PUT')).status, 200);

  const home = await channel('alice', 'public');
  const team = agentDetail.parse((await call('alice', '/agents', teamInput(home.id, { position: 'outer', guest_ask: true }))).json);
  for (const [index, tier] of tierOrder.entries()) {
    const who = peopleByTier[tier];
    const user = people[who].id;
    const me = meView.parse((await call(who, '/me')).json);
    assert.equal(me.tier, tier);
    assert.ok(me.permissions);
    assert.equal(me.permissions.create_channel, index <= 1, 'S6p-04 (3): core and inner create channels');
    assert.equal(me.permissions.manage_team_agents, index === 0);
    assert.equal(me.permissions.manage_tiers, index === 0);
    assert.equal(me.permissions.approve_high_risk, index <= 1);
    const classified = ['read_secret', 'read_confidential', 'read_internal', 'read_public'] as const;
    for (const [level, permission] of classified.entries()) {
      assert.equal(await fga.checkTenant(tenantId, user, permission), index <= level, tier + ' ' + permission);
    }
    const created = await call(who, '/channels', { name: unique('tier') });
    assert.equal(created.status, index <= 1 ? 201 : 403, 'S6p-04 (3)');
    const createAgent = await call(who, '/agents', teamInput(home.id));
    assert.equal(createAgent.status, index === 0 ? 201 : 403);
    const updateAgent = await call(who, '/agents/' + team.id, { name: unique('updated') }, 'PATCH');
    assert.equal(updateAgent.status, index === 0 ? 200 : 403);
    const tierChange = await call(who, '/members/' + people.bob.id + '/tier', { tier: 'outer' }, 'PUT');
    assert.equal(tierChange.status, index === 0 ? 200 : 403);
    const joined = await call(who, '/channels/' + home.id + '/members', { user_id: user });
    assert.equal(joined.status, index === 0 ? 200 : index === 3 ? 404 : 201);
    const detail = agentDetail.parse((await call(who, '/agents/' + team.id)).json);
    assert.equal(detail.my_use, index <= 1 ? 'approve' : index === 2 ? 'assign' : 'ask');
    const a3 = await call(who, '/staff/requests', { body: '@[Agent](' + team.id + ') 檢查核准權限', action_level: 'A3' });
    assert.equal(a3.status, 201);
    const result = a3.json as { task: { id: string; agent_id: string } | null };
    assert.equal(result.task?.agent_id, index <= 1 ? team.id : undefined);
    if (result.task) assert.equal((await call(who, '/tasks/' + result.task.id + '/cancel', {})).status, 200);
  }
  const ex = await call('alice', '/agents/' + team.id, {
    excluded: [{ subject: 'user', user_id: people.dave.id }], guest_ask: false,
    grants: [{ subject: 'user', user_id: people.bob.id, level: 'assign' }],
  }, 'PATCH');
  assert.equal(ex.status, 200, ex.text);
  await expectError(call('dave', '/agents/' + team.id), 404);
  assert.equal(agentDetail.parse((await call('bob', '/agents/' + team.id)).json).my_use, 'assign');
  await expectError(call('carol', '/agents/' + team.id), 404);
  const settings = await call('alice', '/tier-settings', { tier_labels: { inner: '同仁' } }, 'PUT');
  assert.equal(settings.status, 200, settings.text);
  await expectError(call('alice', '/tier-settings', { hidden_tiers: ['guest'] }, 'PUT'), 409);
  await expectError(call('bob', '/tier-settings', { hidden_tiers: ['guest'] }, 'PUT'), 403);
});

void test('a company Agent created while a retry round runs right after its mark answers 201 and can be read at once', async () => {
  const home = await channel('alice', 'public');
  const rounds: boolean[] = [];
  class RoundAfterEveryMark extends TestAuthzSync {
    override async markPendingCommitted(tenant: string, object: Parameters<TestAuthzSync['markPendingCommitted']>[1]) {
      await super.markPendingCommitted(tenant, object);
      if (object.type === 'agent') rounds.push(await this.reconcile(tenant));
    }
  }
  const retrying = new RoundAfterEveryMark(db, withTimeout(fga, timeoutMs), () => undefined,
    { retry: { off: 'its only rounds are the ones after every mark' } });
  const busy = createApp(db, resolveSession, recordingAudit, { authzSync: retrying, rateLimits: relaxed() });
  // This file's own retry is paused: it is another AuthzSync, so it would not know of the change.
  const response = await sync.withRetryPaused(async () => busy.request('/api/agents', {
    method: 'POST', headers: { cookie: 'ag_user=' + people.alice.id, 'content-type': 'application/json' },
    body: JSON.stringify(teamInput(home.id)),
  }));
  assert.equal(response.status, 201, await response.clone().text());
  assert.deepEqual(rounds, [false], 'one mark was enough; the round left the Agent waiting for its change');
  const created = agentDetail.parse(await response.json());
  assert.equal((await call('alice', '/agents/' + created.id)).status, 200);
});

void test('a use list change whose mark a retry confirms before each of its two tries answers 503 retryable and changes nothing', async () => {
  const home = await channel('alice', 'public');
  const created = await call('alice', '/agents', teamInput(home.id));
  assert.equal(created.status, 201, created.text);
  const agent = agentDetail.parse(created.json);
  // Pushes the agent and confirms its mark right after every mark, before the change's own transaction locks it.
  let between = 0;
  class RetryAfterEveryMark extends TestAuthzSync {
    override async markPendingCommitted(tenant: string, object: Parameters<TestAuthzSync['markPendingCommitted']>[1]) {
      await super.markPendingCommitted(tenant, object);
      if (object.type !== 'agent') return;
      between += 1;
      assert.equal(await this.flush(tenant, [object]), true);
    }
  }
  const retrying = new RetryAfterEveryMark(db, withTimeout(fga, timeoutMs), () => undefined,
    { retry: { off: 'its only push is the one after every mark' } });
  const busy = createApp(db, resolveSession, recordingAudit, { authzSync: retrying, rateLimits: relaxed() });
  const change = { excluded: [{ subject: 'user', user_id: people.bob.id }] };
  const response = await busy.request('/api/agents/' + agent.id, {
    method: 'PATCH', headers: { cookie: 'ag_user=' + people.alice.id, 'content-type': 'application/json' }, body: JSON.stringify(change),
  });
  const body = await response.json() as { error?: { code: string; retryable?: boolean } };
  assert.equal(response.status, 503, JSON.stringify(body));
  assert.deepEqual([body.error?.code, body.error?.retryable], ['UNAVAILABLE', true]);
  assert.equal(between, 2, 'marked and tried twice');
  const after = agentDetail.parse((await call('alice', '/agents/' + agent.id)).json);
  assert.deepEqual(after.excluded ?? [], agent.excluded ?? [], 'nothing changed');
  // Without a retry in between, the same change goes through.
  const done = await call('alice', '/agents/' + agent.id, change, 'PATCH');
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(agentDetail.parse(done.json).excluded, change.excluded);
});
