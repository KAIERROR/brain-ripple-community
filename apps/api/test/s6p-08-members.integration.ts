import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { approvalList, staffPlanConfirmResult, staffPlanList } from '@brain-ripple/contracts/a2a';
import { agentDetail, agentRecord } from '@brain-ripple/contracts/agents';
import { claimResponse } from '@brain-ripple/contracts/bridge';
import { messageRecord } from '@brain-ripple/contracts/chat';
import { tierChangeList, tierChangeRecord } from '@brain-ripple/contracts/members';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { startWorld } from './s6p-08-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
before(async () => { world = await startWorld('members'); });
after(async () => { await world.close(); });

const changes = (json: unknown) => tierChangeList.parse(json).items;

void test('(218) the database shows each person only their own tier row, core sees all and cannot change their own', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner', o: 'outer', g: 'guest' });
  const as = <T,>(who: 'a' | 'i' | 'o' | 'g', work: (tx: DbTransaction) => Promise<T>) => withSession(world.db, t.sessionOf(who), work);
  const rows = async (who: 'a' | 'i' | 'o' | 'g') => (await as(who, (tx) => sql<{ user_id: string }>`
    select user_id from member_tiers`.execute(tx))).rows.map((row) => row.user_id).sort();
  for (const who of ['i', 'o', 'g'] as const) assert.deepEqual(await rows(who), [t.ids[who]], who);
  assert.deepEqual(await rows('a'), Object.values(t.ids).sort());
  const write = (who: 'a' | 'i', target: string, tier: string) => as(who, (tx) =>
    sql`update member_tiers set tier = ${tier} where user_id = ${target}`.execute(tx)).then((r) => Number(r.numAffectedRows ?? 0n), () => 0);
  assert.equal(await write('a', t.ids.a, 'inner'), 0, 'core changes own row');
  assert.equal(await write('i', t.ids.o, 'inner'), 0, 'inner changes another row');
  assert.equal(await write('i', t.ids.i, 'core'), 0, 'inner promotes itself');
  assert.equal(await write('a', t.ids.o, 'inner'), 1, 'control: core changes another row');
});

void test('(246, 260, 261) tier changes: another workspace is 404, yourself 400, below core 403, nothing is left pending', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner', o: 'outer' });
  const other = await world.tenant({ x: 'inner' });
  await t.ok(t.call('a', '/members/' + other.ids.x + '/tier', { tier: 'outer' }, 'PUT'), 404);
  await t.ok(t.call('a', '/members/' + other.ids.x, undefined, 'DELETE'), 404);
  await t.ok(t.call('a', '/members/' + t.ids.a + '/tier', { tier: 'inner' }, 'PUT'), 400);
  await t.ok(t.call('a', '/members/' + t.ids.a, undefined, 'DELETE'), 400);
  await t.ok(t.call('i', '/members/' + t.ids.o + '/tier', { tier: 'guest' }, 'PUT'), 403);
  await t.ok(t.call('i', '/members/' + t.ids.o, undefined, 'DELETE'), 403);
  assert.equal(await t.count(sql`select count(*) as n from core_tier_changes where tenant_id = ${t.tenantId}`), 0);
  assert.equal(await other.count(sql`select count(*) as n from member_tiers where tenant_id = ${other.tenantId} and tier = 'inner'`), 1);
});

void test('(265, 270) into or out of core is the admin\'s alone, at once, however long a core member has been core', async () => {
  const t = await world.tenant({ a: 'core', b: 'core', young: 'core', c: 'inner', i: 'inner' }, { young: 0.1 });
  for (const [who, other] of [['b', 'young'], ['young', 'b']] as const) {
    await t.ok(t.call(who, '/members/' + t.ids.c + '/tier', { tier: 'core' }, 'PUT'), 403);
    await t.ok(t.call(who, '/members/' + t.ids[other] + '/tier', { tier: 'inner' }, 'PUT'), 403);
    await t.ok(t.call(who, '/members/' + t.ids[other], undefined, 'DELETE'), 403);
  }
  await t.ok(t.call('i', '/members/' + t.ids.c + '/tier', { tier: 'core' }, 'PUT'), 403);
  // Nothing was applied, and no request exists to confirm or reject.
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and tier = 'core'`), 3);
  for (const who of ['a', 'b', 'young'] as const) assert.deepEqual(changes(await t.ok(t.call(who, '/tier-changes'), 200)), [], who);
  // Control: the admin does it at once, with no pending state.
  const promoted = await t.ok(t.call('a', '/members/' + t.ids.c + '/tier', { tier: 'core' }, 'PUT'), 200);
  assert.equal((promoted as { tier: string }).tier, 'core');
  await t.ok(t.call('a', '/members/' + t.ids.young + '/tier', { tier: 'inner' }, 'PUT'), 200);
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and tier = 'core'`), 3);
  assert.equal(await t.count(sql`select count(*) as n from core_tier_changes where tenant_id = ${t.tenantId}`), 0);
});

void test('(276) demoting a core member leaves nothing of theirs open: the admin\'s change is immediate and the admin stays', async () => {
  const t = await world.tenant({ a: 'core', b: 'core', c: 'core', e: 'inner' });
  // b has an open request of their own: a company agent promotion waiting for a second core member.
  const agent = await t.company('a', { position: 'outer' });
  const open = tierChangeRecord.parse(await t.ok(t.call('b', '/agents/' + agent.id + '/position', { position: 'inner' }, 'PUT'), 202));
  await t.ok(t.call('a', '/members/' + t.ids.b + '/tier', { tier: 'inner' }, 'PUT'), 200);
  assert.deepEqual(changes(await t.ok(t.call('c', '/tier-changes'), 200)), []);
  assert.equal((await sql<{ status: string }>`select status from core_tier_changes where id = ${open.id}`
    .execute(world.admin)).rows[0]?.status, 'void');
  // The admin cannot be demoted or removed by anyone, including the other core members.
  await t.ok(t.call('c', '/members/' + t.ids.a + '/tier', { tier: 'inner' }, 'PUT'), 403);
  await t.ok(t.call('c', '/members/' + t.ids.a, undefined, 'DELETE'), 403);
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and tier = 'core'`), 2);
  await t.auditChain();
});

void test('(354, 355) a company agent promotion: a new core may confirm; void when the proposer or the agent changed', async () => {
  const t = await world.tenant({ a: 'core', b: 'core', n: 'inner' });
  const raise = async (agentId: string, who: 'a' | 'b' = 'a') => tierChangeRecord.parse(
    await t.ok(t.call(who, '/agents/' + agentId + '/position', { position: 'inner' }, 'PUT'), 202));
  const position = async (agentId: string) => (await sql<{ position_tier: string }>`select position_tier from agents
    where tenant_id = ${t.tenantId} and id = ${agentId}`.execute(world.admin)).rows[0]?.position_tier;
  const confirm = async (who: 'a' | 'b' | 'n', id: string) =>
    tierChangeRecord.parse(await t.ok(t.call(who, '/tier-changes/' + id + '/confirm', {}), 200)).status;

  // Newest core member, no 7-day rule and no cooldown.
  const first = await t.company('a', { position: 'outer' });
  const open = await raise(first.id);
  assert.equal(open.status, 'pending_confirmation');
  await t.setTier('n', 'core', 0);
  assert.equal(await confirm('n', open.id), 'confirmed');
  assert.equal(await position(first.id), 'inner');

  const moved = await t.company('a', { position: 'outer' });
  const movedOpen = await raise(moved.id);
  await t.ok(t.call('b', '/agents/' + moved.id + '/position', { position: 'guest' }, 'PUT'), 200);
  assert.equal(await confirm('b', movedOpen.id), 'void');
  assert.equal(await position(moved.id), 'guest');

  // Nobody handled it for 7 days.
  const late = await t.company('a', { position: 'outer' });
  const lateOpen = await raise(late.id);
  assert.ok(lateOpen.expires_at);
  const lifetime = Date.parse(lateOpen.expires_at) - Date.parse(lateOpen.created_at);
  assert.ok(Math.abs(lifetime - 7 * 86400_000) < 1000, String(lifetime));
  await sql`update core_tier_changes set expires_at = now() - interval '1 second' where id = ${lateOpen.id}`.execute(world.admin);
  assert.equal(await confirm('b', lateOpen.id), 'expired');
  assert.equal(await position(late.id), 'outer');

  const here = await t.channel('a', 'public');
  const there = await t.channel('a', 'public');
  const scoped = await t.company('a', { position: 'outer', extra: { channel_scope_id: here.id } });
  const widen = tierChangeRecord.parse(await t.ok(t.call('a', '/agents/' + scoped.id, { channel_scope_id: null }, 'PATCH'), 202));
  await sql`update agents set channel_scope_id = ${there.id} where tenant_id = ${t.tenantId} and id = ${scoped.id}`.execute(world.admin);
  assert.equal(await confirm('b', widen.id), 'void');
  assert.equal((await sql<{ channel_scope_id: string | null }>`select channel_scope_id from agents where tenant_id = ${t.tenantId}
    and id = ${scoped.id}`.execute(world.admin)).rows[0]?.channel_scope_id, there.id);

  // The proposer is no longer core (the admin 'a' stays core, so 'b' proposes and is demoted).
  const orphan = await t.company('a', { position: 'outer' });
  const orphanOpen = await raise(orphan.id, 'b');
  await t.setTier('b', 'inner');
  assert.equal(await confirm('a', orphanOpen.id), 'void');
  assert.equal(await position(orphan.id), 'outer');
});

void test('(350) the only core member raises a company agent directly, and the audit says so', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const raised = agentRecord.parse(await t.ok(t.call('a', '/agents/' + agent.id + '/position', { position: 'inner' }, 'PUT'), 200));
  assert.equal(raised.position, 'inner');
  const row = (await t.auditRows('agent.position_changed')).find((entry) => entry.object_id === agent.id
    && (entry.metadata as { position_after?: string }).position_after === 'inner');
  assert.equal((row?.metadata as { sole_core?: boolean } | undefined)?.sole_core, true);
  // Control: below core nobody changes a position.
  await t.ok(t.call('i', '/agents/' + agent.id + '/position', { position: 'guest' }, 'PUT'), 403);
});

void test('(251, 253) removing a member fails their open work at once and takes away every way back in', async () => {
  const t = await world.tenant({ a: 'core', v: 'inner', w: 'inner' });
  const channel = await t.channel('a', 'private', ['v', 'w']);
  const group = (await t.ok(t.call('a', '/groups', { name: '小組 ' + randomUUID().slice(0, 6), member_ids: [t.ids.v, t.ids.w] }), 201)) as { id: string };
  await t.company('a', { position: 'outer', extra: { grants: [{ subject: 'user', user_id: t.ids.v, level: 'assign' }] } });
  await t.company('a', { position: 'outer', extra: { excluded: [{ subject: 'user', user_id: t.ids.v }] } });
  await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId")
    select ${'inv_' + randomUUID()}, ${t.tenantId}, upper(email), 'member', 'pending', now() + interval '1 day', ${t.ids.a}
    from "user" where id = ${t.ids.v}`.execute(world.admin);
  const mine = await t.personal('v');
  const running = (await t.askDm('v', mine.id, '第一件')).task;
  const bridge = await t.bridge('v');
  assert.equal((await bridge.claim())?.task_id, running?.id);
  const queued = (await t.askDm('v', mine.id, '第二件')).task;
  assert.ok(running && queued);
  assert.equal((await t.taskRow(running.id)).status, 'running');
  const counts = async () => [
    await t.count(sql`select count(*) as n from channel_members where tenant_id = ${t.tenantId} and user_id = ${t.ids.v}`),
    await t.count(sql`select count(*) as n from group_members where tenant_id = ${t.tenantId} and user_id = ${t.ids.v}`),
    await t.count(sql`select count(*) as n from agent_grants where tenant_id = ${t.tenantId} and subject = 'user' and subject_id = ${t.ids.v}`),
    await t.count(sql`select count(*) as n from agent_exclusions where tenant_id = ${t.tenantId} and subject = 'user' and subject_id = ${t.ids.v}`),
    await t.count(sql`select count(*) as n from bridges where tenant_id = ${t.tenantId} and owner_id = ${t.ids.v} and revoked_at is null`),
    await t.count(sql`select count(*) as n from "invitation" where "organizationId" = ${t.tenantId} and status = 'pending'`),
  ];
  assert.deepEqual(await counts(), [1, 1, 1, 1, 1, 1]);

  await t.ok(t.call('a', '/members/' + t.ids.v, undefined, 'DELETE'), 204);

  for (const task of [running, queued]) {
    const row = await t.taskRow(task.id);
    assert.deepEqual([row.status, row.error_message], ['failed', '權限已變更，結果未交付。']);
  }
  assert.deepEqual(await counts(), [0, 0, 0, 0, 0, 0]);
  assert.equal((await bridge.beat()).status, 401);
  assert.equal((await bridge.send('/tasks/' + running.id + '/complete',
    { status: 'succeeded', text: '遲到的結果', summary: '遲到', engine: 'claude', account: 'personal', model_used: 'sonnet' })).status, 401);
  assert.equal((await t.auditRows('member.revoked')).filter((row) => row.object_id === t.ids.v).length, 1);
  // Control: the other member keeps their place.
  assert.equal(await t.count(sql`select count(*) as n from channel_members where tenant_id = ${t.tenantId} and user_id = ${t.ids.w}
    and channel_id = ${channel.id}`), 1);
  assert.equal(await t.count(sql`select count(*) as n from group_members where tenant_id = ${t.tenantId} and group_id = ${group.id}`), 1);
  await t.auditChain();
});

void test('(291) until a tier change reaches the permission service, workspace-level actions answer 503', async () => {
  const t = await world.tenant({ a: 'core', o: 'outer' });
  world.failing.add('syncTenantTiers');
  try {
    await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'inner' }, 'PUT'), 200);
    await t.ok(t.call('a', '/tier-changes'), 503);
    await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'guest' }, 'PUT'), 503);
  } finally {
    world.failing.delete('syncTenantTiers');
  }
  await t.syncTenant();
  await t.ok(t.call('a', '/tier-changes'), 200);
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and user_id = ${t.ids.o} and tier = 'inner'`), 1);
});

void test('(295, 296, 私訊 176) when the permission service cannot answer: a tier change is 503, an Agent DM looks absent', async () => {
  const t = await world.tenant({ a: 'core', o: 'outer' });
  const agent = await t.company('a', { position: 'outer' });
  const path = '/agents/' + agent.id + '/direct-messages';
  await t.ok(t.call('o', path), 200);
  world.failing.add('checkTenant');
  try {
    await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'inner' }, 'PUT'), 503);
  } finally {
    world.failing.delete('checkTenant');
  }
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and user_id = ${t.ids.o} and tier = 'outer'`), 1);
  world.failing.add('useLevel');
  world.failing.add('listUsableAgents');
  try {
    await t.ok(t.call('o', path), 404);
    await t.ok(t.call('o', path, { body: '查一下' }), 404);
  } finally {
    world.failing.clear();
  }
  assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 0);
  await t.ok(t.call('o', path), 200);
});

void test('(294) a permission service that never answers is given up on after 2.5 seconds, and nothing is let through', async () => {
  const t = await world.tenant({ a: 'core', o: 'outer' });
  world.silent.add('checkTenant');
  const started = Date.now();
  try {
    await t.ok(t.call('a', '/members/' + t.ids.o + '/tier', { tier: 'inner' }, 'PUT'), 503);
  } finally {
    world.silent.delete('checkTenant');
  }
  const waited = Date.now() - started;
  assert.ok(waited >= 2400 && waited < 6000, 'waited ' + String(waited) + ' ms');
  assert.equal(await t.count(sql`select count(*) as n from member_tiers where tenant_id = ${t.tenantId} and user_id = ${t.ids.o} and tier = 'outer'`), 1);
});

void test('(304) on your own personal agent, core and inner may approve; outer and guest may only delegate', async () => {
  const t = await world.tenant({ c: 'core', i: 'inner', o: 'outer', g: 'guest' });
  for (const [who, level] of [['c', 'approve'], ['i', 'approve'], ['o', 'assign'], ['g', 'assign']] as const) {
    const agent = await t.personal(who);
    assert.equal((await t.usable(who)).find((item) => item.id === agent.id)?.my_use, level, who);
    await t.ok(t.call(who, '/agents/' + agent.id + '/direct-messages', { body: '做事', advanced: { action_level: 'A3' } }), 400);
    const task = (await t.askDm(who, agent.id, '做事')).task;
    assert.ok(task);
    const bridge = await t.bridge(who);
    assert.equal((await bridge.claim())?.task_id, task.id);
    const sent = await bridge.events(task.id, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出' }]);
    assert.equal(sent.results[0]?.outcome, level === 'approve' ? 'pending' : 'denied', who + ' ' + sent.text);
  }
});

// The two A3 gates of an action_request, each on a case only it refuses. On consistent data they always agree (a
// company agent's approve level already includes approve_high_risk), so one case alone cannot tell them apart.
void test('(304) an A3 card needs both the approve level and approve_high_risk', async () => {
  const t = await world.tenant({ a: 'core', b: 'core', i: 'inner' });
  const asksForA3 = async (who: 'i', agentId: string) => {
    const task = (await t.askDm(who, agentId, '做事')).task;
    assert.ok(task);
    const bridge = await t.bridge(who);
    assert.equal((await bridge.claim())?.task_id, task.id);
    return { send: async () => (await bridge.events(task.id,
      [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出' }])).results[0]?.outcome };
  };
  // Has approve_high_risk (inner), but only the assign exception on a core-position agent.
  const company = await t.company('a', { position: 'core', confirmer: 'b',
    extra: { grants: [{ subject: 'user', user_id: t.ids.i, level: 'assign' }] } });
  assert.equal((await t.usable('i')).find((item) => item.id === company.id)?.my_use, 'assign');
  assert.equal(await (await asksForA3('i', company.id)).send(), 'denied', 'the use level alone refuses');
  // Has approve on their own agent, but the permission service says no to approve_high_risk.
  const own = await t.personal('i');
  const pending = await asksForA3('i', own.id);
  world.refused.add('approve_high_risk');
  try {
    assert.equal(await pending.send(), 'denied', 'approve_high_risk alone refuses');
  } finally {
    world.refused.delete('approve_high_risk');
  }
});

void test('(315) a guest-position agent takes guests; an outer-position one does not', async () => {
  const t = await world.tenant({ a: 'core', g: 'guest' });
  const forGuests = await t.company('a', { position: 'guest' });
  const forOuter = await t.company('a', { position: 'outer' });
  await t.askDm('g', forGuests.id, '訪客交辦');
  await t.ok(t.call('g', '/agents/' + forOuter.id + '/direct-messages', { body: '訪客交辦' }), 404);
});

void test(' an assign exception on a channel agent reaches its channel members only', async () => {
  const t = await world.tenant({ a: 'core', m: 'guest', x: 'outer' });
  const channel = await t.channel('a', 'private', ['m']);
  const scoped = await t.company('a', { position: 'outer', extra: { channel_scope_id: channel.id,
    grants: (['m', 'x'] as const).map((who) => ({ subject: 'user', user_id: t.ids[who], level: 'assign' })) } });
  assert.equal((await t.usable('m')).find((item) => item.id === scoped.id)?.my_use, 'assign', 'control: a member');
  await t.askDm('m', scoped.id, '成員靠例外交辦');
  assert.ok(!(await t.usable('x')).some((item) => item.id === scoped.id));
  await t.ok(t.call('x', '/agents/' + scoped.id + '/direct-messages', { body: '不是成員' }), 404);
});

void test('(334) the system prompt and the use and exclusion lists of a company agent are for managers only', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner', x: 'inner' });
  const agent = await t.company('a', { position: 'outer', extra: {
    grants: [{ subject: 'user', user_id: t.ids.i, level: 'assign' }], excluded: [{ subject: 'user', user_id: t.ids.x }],
  } });
  const manager = agentDetail.parse(await t.ok(t.call('a', '/agents/' + agent.id), 200));
  assert.equal(manager.system_prompt, '你是測試 Agent。');
  assert.equal(manager.grants?.length, 1);
  assert.equal(manager.excluded?.length, 1);
  const user = await t.ok(t.call('i', '/agents/' + agent.id), 200);
  const seen = agentDetail.parse(user);
  assert.deepEqual([seen.system_prompt, seen.grants, seen.excluded], [null, null, null]);
  for (const text of [JSON.stringify(user), JSON.stringify(await t.ok(t.call('i', '/agents'), 200))]) {
    assert.ok(!text.includes('你是測試 Agent。') && !text.includes(t.ids.x));
  }
});

void test('(369) a channel message reaches at most the first five mentioned agents and says nothing about the rest', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const channel = await t.channel('a', 'public', ['i']);
  const closed = await t.company('a', { position: 'outer', extra: { excluded: [{ subject: 'user', user_id: t.ids.i }] } });
  const open = [];
  for (let n = 0; n < 6; n += 1) open.push(await t.company('a', { position: 'outer' }));
  const body = [closed, ...open].map((agent) => t.mention(agent)).join(' ') + ' 幫忙';
  messageRecord.parse(await t.ok(t.call('i', '/channels/' + channel.id + '/messages', { topic: '工作', body }), 201));
  const targets = (await sql<{ agent_id: string }>`select agent_id from agent_tasks where tenant_id = ${t.tenantId}`
    .execute(world.admin)).rows.map((row) => row.agent_id).sort();
  assert.deepEqual(targets, open.slice(0, 5).map((agent) => agent.id).sort());
  assert.equal(await t.count(sql`select count(*) as n from staff_messages where tenant_id = ${t.tenantId} and role = 'staff'
    and (body like '%超過%' or body like '%無法交辦%')`), 0);
  assert.equal(await t.count(sql`select count(*) as n from messages where tenant_id = ${t.tenantId} and channel_id = ${channel.id}
    and author_id <> ${t.ids.i}`), 0);
});

async function waitingCard() {
  const t = await world.tenant({ a: 'core', b: 'core', asker: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const task = (await t.askDm('asker', agent.id, '寄出報價')).task;
  assert.ok(task);
  const bridge = await t.bridge('asker');
  assert.equal((await bridge.claim())?.task_id, task.id);
  const sent = await bridge.events(task.id, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出' }]);
  assert.equal(sent.results[0]?.outcome, 'pending', sent.text);
  const card = approvalList.parse(await t.ok(t.call('asker', '/approvals'), 200)).items.find((item) => item.task_id === task.id);
  assert.ok(card);
  const status = async () => (await sql<{ status: string }>`select status from approvals where id = ${card.id}`
    .execute(world.admin)).rows[0]?.status;
  return { t, task, card, status };
}

void test('(395) approval is refused when the original asker no longer reaches A3, whoever presses', async () => {
  const { t, card, status } = await waitingCard();
  await t.ok(t.call('a', '/members/' + t.ids.asker + '/tier', { tier: 'outer' }, 'PUT'), 200);
  await t.ok(t.call('b', '/approvals/' + card.id, { decision: 'approve' }), 404);
  await t.ok(t.call('asker', '/approvals/' + card.id, { decision: 'approve' }), 404);
  assert.equal(await status(), 'pending');
});

void test(' only the original asker may approve or keep their A3 card', async () => {
  const { t, card, status } = await waitingCard();
  for (const decision of ['approve', 'reject', 'keep_draft']) {
    const other = await t.call('b', '/approvals/' + card.id, { decision });
    assert.ok(other.status === 403 || other.status === 404, decision + ' ' + String(other.status));
  }
  assert.equal(await status(), 'pending');
  await t.ok(t.call('asker', '/approvals/' + card.id, { decision: 'approve' }), 200);
  assert.equal(await status(), 'approved');
});

void test(' a work item or source without a level is confidential, a new channel is internal, and referring to a confidential channel raises the task', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const channel = await t.channel('a', 'public', ['i']);
  assert.equal((await sql<{ data_level: string }>`select data_level from channels where id = ${channel.id}`
    .execute(world.admin)).rows[0]?.data_level, 'internal', 'S6p-128: a new channel is 內部');
  // A channel that holds 機密 is a channel made as 機密 (the old default); the test sets it the way an old channel has it.
  await sql`update channels set data_level = 'confidential' where id = ${channel.id}`.execute(world.admin);
  const defaults = (await sql<{ table_name: string; column_default: string }>`select table_name, column_default
    from information_schema.columns where column_name = 'data_level' and table_name in ('channels', 'work_items', 'sources')
    order by table_name`.execute(world.admin)).rows;
  assert.deepEqual(defaults.map((row) => [row.table_name, row.column_default.includes("'confidential'")]),
    [['channels', false], ['sources', true], ['work_items', true]]);
  const message = messageRecord.parse(await t.ok(t.call('a', '/channels/' + channel.id + '/messages', { topic: 't', body: '內容' }), 201));
  const mine = await t.personal('i');
  const plain = (await t.askDm('i', mine.id, '沒有附參考')).task;
  const referring = (await t.askDm('i', mine.id, '附一則訊息', { context: { message_ids: [message.id] } })).task;
  assert.ok(plain && referring);
  assert.deepEqual([(await t.taskRow(plain.id)).data_level, (await t.taskRow(referring.id)).data_level], ['internal', 'confidential']);
});

void test('(427) references the asker cannot read are dropped without an error', async () => {
  const t = await world.tenant({ a: 'core', member: 'inner', stranger: 'inner' });
  const channel = await t.channel('a', 'private', ['member']);
  const message = messageRecord.parse(await t.ok(t.call('a', '/channels/' + channel.id + '/messages', { topic: 't', body: '機密內容 S6P08' }), 201));
  const context = { channel_id: channel.id, message_ids: [message.id] };
  for (const who of ['stranger', 'member'] as const) {
    const agent = await t.personal(who);
    const asked = await t.askDm(who, agent.id, '整理', { context });
    assert.ok(asked.task);
    const kept = asked.task.handoff.context;
    const claimed = await (await t.bridge(who)).claim();
    assert.equal(claimed?.task_id, asked.task.id);
    if (who === 'stranger') {
      assert.deepEqual([kept.channel_id, kept.message_ids], [undefined, []]);
      assert.ok(!JSON.stringify([asked, claimed]).includes('S6P08'));
    } else {
      assert.deepEqual([kept.channel_id, kept.message_ids], [channel.id, [message.id]]);
      assert.ok(JSON.stringify(claimed).includes('S6P08'));
    }
  }
});

async function staffCards() {
  const t = await world.tenant({ kai: 'core', ben: 'core' });
  const capability = { summary: '活動企劃與行銷文案', skills: ['活動企劃'], examples: [] };
  const first = await t.company('ben', { position: 'outer', extra: { name: '活動 Agent', capability } });
  const second = await t.company('ben', { position: 'outer', extra: { name: '場地 Agent', capability } });
  const bridge = await t.bridge('kai');
  const accounts = [{ engine: 'claude', account: 'personal', models: ['sonnet'] }, { engine: 'claude', account: 'company', models: ['sonnet'] }];
  const plans = async () => staffPlanList.parse(await t.ok(t.call('kai', '/staff/plans'), 200)).items;
  const makeCard = async () => {
    // Before each request: 10 seconds after its last word the Bridge counts as offline (bridgeOnlineMs).
    const beaten = await bridge.send('/heartbeat', { accounts, running_task_ids: [], features: ['staff_plan_v1'] });
    assert.equal(beaten.status, 200, beaten.text);
    const asked = await t.askStaff('kai', '幫我整理這週的活動企劃，交給適合的同事', { action_level: 'A2' });
    assert.equal(asked.routing, 'planning');
    const job = claimResponse.parse((await bridge.send('/claim', {})).json).task;
    assert.ok(job?.staff_plan);
    const text = JSON.stringify({ targets: [first, second].map((agent) => ({ agentId: agent.id, instructions: '整理重點' })) });
    const done = await bridge.send('/tasks/' + job.task_id + '/complete',
      { status: 'succeeded', text, summary: text, engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(done.status, 204, done.text);
    const plan = (await plans()).find((item) => item.request_id === asked.message.request_id);
    assert.equal(plan?.status, 'proposed');
    return { id: plan.id, requestId: plan.request_id };
  };
  world.orchestrator.staffPlan.enabled = true;
  try {
    const one = await makeCard();
    const two = await makeCard();
    return { t, first, second, one, two, plans };
  } finally {
    world.orchestrator.staffPlan.enabled = false;
  }
}

void test('checked again on confirm: a revoked Agent is left out; all revoked → 422 NO_TARGET, the card is cancelled', async () => {
  const { t, first, second, one, two, plans } = await staffCards();
  const confirm = (id: string) => t.call('kai', '/staff/plans/' + id + '/confirm', {});
  const statusOf = async (id: string) => (await plans()).find((item) => item.id === id)?.status;
  const sentTo = async (requestId: string) => (await sql<{ agent_id: string }>`select agent_id from agent_tasks
    where tenant_id = ${t.tenantId} and request_id = ${requestId} and origin <> 'staff_plan'`.execute(world.admin)).rows.map((row) => row.agent_id);
  const said = async (requestId: string) => (await t.staffThread('kai'))
    .filter((item) => item.role === 'staff' && item.request_id === requestId).map((item) => item.body).join('\n');
  // The permission service cannot answer: 503, and the card stays open.
  world.failing.add('useLevel');
  try {
    const down = await confirm(one.id);
    assert.equal(down.status, 503, down.text);
  } finally {
    world.failing.delete('useLevel');
  }
  assert.equal(await statusOf(one.id), 'proposed');
  const exclude = async (agent: { id: string }) => {
    await t.ok(t.call('ben', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.kai }] }, 'PATCH'), 200);
    await t.until(async () => !(await t.usable('kai')).some((item) => item.id === agent.id), 'the exclusion to apply');
  };
  await exclude(second);
  const partly = staffPlanConfirmResult.parse(await t.ok(confirm(one.id), 200));
  assert.deepEqual(await sentTo(one.requestId), [first.id]);
  assert.deepEqual(partly.plan.items.map((item) => item.agent_id), [first.id]);
  assert.match(await said(one.requestId), /有 1 個對象沒派（你目前不能用）。/);
  assert.ok(!(await said(one.requestId)).includes('場地'), 'the Agent left out is not named');
  await exclude(first);
  const none = await confirm(two.id);
  assert.equal(none.status, 422, none.text);
  assert.equal((none.json as { error: { code: string } }).error.code, 'NO_TARGET');
  assert.equal(await statusOf(two.id), 'cancelled');
  assert.deepEqual(await sentTo(two.requestId), []);
  assert.ok((await said(two.requestId)).includes('你目前不能用這些 Agent，這張確認卡沒有派出。'));
});

void test('10: another person\'s card is 404 to read, confirm or cancel, even for core; the card and its owner are unaffected', async () => {
  const { t, one, plans } = await staffCards();
  for (const call of [t.call('ben', '/staff/plans/' + one.id), t.call('ben', '/staff/plans/' + one.id + '/confirm', {}),
    t.call('ben', '/staff/plans/' + one.id + '/cancel', {})]) {
    const refused = await call;
    assert.equal(refused.status, 404, refused.text);
    assert.ok(!refused.text.includes(one.requestId));
  }
  assert.deepEqual(staffPlanList.parse(await t.ok(t.call('ben', '/staff/plans'), 200)).items, []);
  assert.equal((await plans()).find((item) => item.id === one.id)?.status, 'proposed');
  await t.ok(t.call('kai', '/staff/plans/' + one.id + '/confirm', {}), 200);
});
