import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit, maskedText } from '@brain-ripple/audit';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { bridgeTask, dispatchTargetsMax, dispatchTargetSummaryMax, eventsResponse } from '@brain-ripple/contracts/bridge';
import { memoryBridgeSaveResult } from '@brain-ripple/contracts/memory';
import type { Tier } from '@brain-ripple/contracts/members';
import { executeWithEngines } from '../../bridge/src/engine.ts';
import { fakeEngines } from '../../bridge/src/fake.ts';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const inner = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz();
/** The Agents the permission service does not answer about right now. */
const silent = new Set<string>();
const authz: Authz = Object.assign(Object.create(inner) as Authz, {
  useLevel: (...args: Parameters<Authz['useLevel']>) =>
    silent.has(args[2]) ? Promise.reject(new AuthzUnavailable()) : inner.useLevel(...args),
});
const sync = new TestAuthzSync(db, authz, () => undefined);
const pepper = 'test-pepper-' + randomUUID();
const tenantOf = new Map<string, string>();
const access = new AgentAccess(sync);
const orchestrator = new Orchestrator(db, audit, access, {});
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, agentAccess: access, orchestrator, bridgeTokenPepper: pepper, claimWaitMs: 200 });
const server = await new Promise<Server>((resolve) => {
  const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
});
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('no test port');
const base = 'http://127.0.0.1:' + String(address.port);
const runners: ReturnType<typeof startBridge>[] = [];
after(async () => {
  await Promise.all(runners.map((runner) => runner.stop()));
  server.closeAllConnections();
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  await db.destroy();
  await admin.destroy();
});

type Level = 'public' | 'internal' | 'confidential' | 'secret';
interface AgentOptions { position?: Tier; kind?: 'team' | 'personal'; runtime?: 'bridge' | 'cloud'; summary?: string }
interface TaskOptions { level?: Level; kbLevel?: Level; workItem?: string; channel?: string; says?: string;
  /** The person's message that started a channel task; none is there without it. */
  startedBy?: string }

/** A workspace of fake people in the inner circle. `boss` asks and owns the Bridge. */
async function fixture(names: string[]) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_cardtools_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_cardtools_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Dispatch tools fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Dispatch tools fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${'agt_' + randomUUID()}, ${tenantId}, 'staff', '幕僚', ${id}, 'test', 'cloud', '{"engine":"claude","model":""}',
          '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}')`.execute(tx);
    }
  });
  const push = async (object: { type: 'tenant' | 'agent'; id: string }) => {
    await sync.markPendingCommitted(tenantId, object);
    assert.equal(await sync.flush(tenantId, [object]), true);
  };
  await push({ type: 'tenant', id: tenantId });
  const agent = async (owner: string, { position = 'inner', kind = 'team', runtime = 'bridge', summary = 'test' }: AgentOptions = {}) => {
    const id = 'agt_' + randomUUID();
    const channel = kind === 'team' ? 'chn_' + randomUUID() : null;
    if (channel) await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, ${kind}, ${'派工 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', ${runtime}, '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', ${JSON.stringify({ summary, skills: [], examples: [] })}::jsonb, ${channel},
        ${kind === 'team' ? position : null})`.execute(admin);
    await push({ type: 'agent', id });
    return id;
  };
  /** Lets `who` hand work to an Agent placed above them. */
  const lend = async (id: string, who: string) => {
    await sql`insert into agent_grants (tenant_id, agent_id, subject, subject_id, level)
      values (${tenantId}, ${id}, 'user', ${ids[who]}, 'assign')`.execute(admin);
    await push({ type: 'agent', id });
  };
  /** Takes every use of an Agent from `who`. */
  const exclude = async (id: string, who: string) => {
    await sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id) values (${tenantId}, ${id}, 'user', ${ids[who]})`.execute(admin);
    await push({ type: 'agent', id });
  };
  const demote = async (who: string, to: Tier = 'outer') => {
    await sql`update member_tiers set tier = ${to}, updated_at = now() - interval '10 days'
      where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(admin);
    await push({ type: 'tenant', id: tenantId });
  };
  const item = async (owner: string, level: Level = 'internal') => {
    const id = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${id}, ${tenantId}, '上層工作', '', ${ids[owner]}, 'open', ${ids[owner]}, ${level})`.execute(admin);
    return id;
  };
  const bridges = new Map<string, { id: string; token: string }>();
  const bridgeOf = async (name: string) => {
    const had = bridges.get(name);
    if (had) return had;
    const id = 'brg_' + randomUUID().slice(0, 12);
    const token = createHash('sha256').update(id).digest('base64url');
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
      values (${id}, ${tenantId}, ${ids[name]}, 'test', ${bridgeTokenHash(pepper, token)}, now())`.execute(admin);
    bridges.set(name, { id, token });
    return { id, token };
  };
  /** A task of `agentId` that `asker` asked and no Bridge has yet. */
  const task = async (agentId: string, asker: string, options: TaskOptions = {}) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    const level = options.level ?? 'internal';
    const says = options.says ?? '派工測試';
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        version: 1, id: 'hnd_' + id.slice(4), tenant_id: tenantId, origin_user_id: ids[asker],
        chain: [{ kind: 'user', id: ids[asker] }, { kind: 'agent', id: agentId }], hop: 1, to_agent_id: agentId, action_level: 'A1',
        data_level: level, task: { title: '派工測試', instructions: says, expected_output: '' },
        context: { message_ids: [], source_ids: [], ...(options.workItem && { work_item_id: options.workItem }) },
        entry: options.channel ? { kind: 'channel', channel_id: options.channel, topic: '測試', message_id: options.startedBy ?? 'msg_test' }
          : { kind: 'agent_dm', agent_id: agentId },
        parent_task_id: null, request_id: 'req_' + id.slice(4), created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, kb_level, request_id)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, 'waiting_bridge', 'bridge', ${level},
        ${options.kbLevel ?? null}, ${'req_' + id.slice(4)})`.execute(admin);
    if (options.startedBy) await sql`update agent_tasks set work_origin = 'channel' where id = ${id}`.execute(admin);
    return id;
  };
  const bridgeCall = async (who: string, path: string, body: object) => {
    const response = await app.request('/api/bridge' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + (await bridgeOf(who)).token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
  };
  /** Sends one event as `who`'s Bridge; its result. */
  const send = async (who: string, taskId: string, event: object) => {
    const answer = await bridgeCall(who, '/tasks/' + taskId + '/events', { events: [event] });
    assert.equal(answer.status, 200, answer.text);
    return eventsResponse.parse(answer.json).results[0];
  };
  /** The same, and it must be done. */
  const does = async (who: string, taskId: string, event: object) => {
    const result = await send(who, taskId, event);
    assert.ok(result.outcome !== 'denied', result.reason);
    return result;
  };
  /** The last claim as the server sent it, before the contract drops what it does not know. */
  let lastClaim: unknown;
  const claimed = () => lastClaim;
  /** The next task `who`'s Bridge is given: it must be `taskId`. */
  const claim = async (who: string, taskId: string) => {
    const beat = await bridgeCall(who, '/heartbeat', {
      accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] });
    assert.equal(beat.status, 200, beat.text);
    const answer = await bridgeCall(who, '/claim', {});
    assert.equal(answer.status, 200, answer.text);
    lastClaim = (answer.json as { task: unknown }).task;
    const given = bridgeTask.parse(lastClaim);
    assert.equal(given.task_id, taskId);
    return given;
  };
  /** As after a Bridge that went away: the task waits for one again. */
  const release = async (taskId: string) => {
    await sql`update agent_tasks set status = 'waiting_bridge', claimed_by_bridge = null where id = ${taskId}`.execute(admin);
  };
  const sendCard = async (who: string, taskId: string, to: string, extra: object = {}) => {
    const result = await does(who, taskId, { type: 'dispatch_request', to: { kind: 'agent', id: to }, title: '整理名單', reason: '請幫忙整理',
      expected_output: '一份名單', ...extra });
    assert.ok(result.card_id);
    return result.card_id;
  };
  const card = async (id: string) => (await sql<{ status: string; version: number; redo_count: number }>`select status, version, redo_count
    from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  /** The card's own task, whose Bridge is `who`'s: claimed there. */
  const cardTask = async (who: string, id: string) => {
    const { rows } = await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId} and dispatch_card_id = ${id}
      order by created_at desc, id desc limit 1`.execute(admin);
    return claim(who, rows[0].id);
  };
  /** `who`'s Bridge saves a note from the task, with the tools the run used: [status, why it waits for its owner]. */
  const remember = async (who: string, taskId: string, toolsUsed?: string[]) => {
    const answer = await bridgeCall(who, '/tasks/' + taskId + '/memories/save',
      { body: '記住 ' + randomUUID(), ...(toolsUsed && { tools_used: toolsUsed }) });
    assert.equal(answer.status, 200, answer.text);
    const got = memoryBridgeSaveResult.parse(answer.json);
    if (got.outcome !== 'saved') return [got.outcome, got.reason];
    const { rows } = await sql<{ status: string; external: string[] }>`select status, external from agent_memories
      where tenant_id = ${tenantId} and id = ${got.id}`.execute(admin);
    assert.equal(rows[0].status, got.status);
    return [got.status, rows[0].external];
  };
  return { tenantId, ids, agent, lend, exclude, demote, item, task, send, does, claim, claimed, release, sendCard, card, cardTask, bridgeOf, remember };
}

const listed = (task: { dispatch_targets?: { items: { id: string }[] } | undefined }) =>
  (task.dispatch_targets?.items ?? []).map((item) => item.id).sort();

void test('a claimed task lists only the Agents its asker may hand work to, and only for this task\'s level', async () => {
  const f = await fixture(['boss', 'other']);
  const lead = await f.agent('boss');
  const team = await f.agent('boss', { summary: '說'.repeat(280) });
  const personal = await f.agent('boss', { kind: 'personal' });
  const outer = await f.agent('boss', { position: 'outer' });
  const lent = await f.agent('other', { position: 'core' });
  await f.lend(lent, 'boss');
  // Never listed: no use at all, questions only, another person's own Agent, and one that runs in the cloud.
  await f.exclude(await f.agent('other'), 'boss');
  await f.agent('other', { position: 'core' });
  await f.agent('other', { kind: 'personal' });
  await f.agent('boss', { runtime: 'cloud' });
  const open = await f.claim('boss', await f.task(lead, 'boss', { level: 'public' }));
  assert.deepEqual(listed(open), [team, personal, outer, lent].sort());
  assert.equal(open.dispatch_targets?.more, false);
  const item = open.dispatch_targets.items.find(({ id }) => id === team);
  assert.equal(item?.kind, 'team');
  assert.equal(item.name, '派工 ' + team.slice(4, 12));
  assert.ok(item.summary.length <= dispatchTargetSummaryMax && item.summary.startsWith('說說'), 'the description is cut');
  // Confidential work: not the Agent whose position stops below it, also when only what the task has read is confidential.
  assert.deepEqual(listed(await f.claim('boss', await f.task(lead, 'boss', { level: 'confidential' }))), [team, personal, lent].sort());
  assert.deepEqual(listed(await f.claim('boss', await f.task(lead, 'boss', { level: 'public', kbLevel: 'confidential' }))),
    [team, personal, lent].sort());
});

/** A description that `keyOf` lengthens over its cut ends in front of that key. */
async function listedInFrontOf(keyOf: (claimsWith: string) => string) {
  const f = await fixture(['boss']);
  const lead = await f.agent('boss');
  const said = '說'.repeat(dispatchTargetSummaryMax - 10);
  const worker = await f.agent('boss', { summary: said + keyOf((await f.bridgeOf('boss')).token) + '說'.repeat(50) });
  const given = await f.claim('boss', await f.task(lead, 'boss'));
  assert.deepEqual(given.dispatch_targets?.items.map(({ id, summary }) => ({ id, summary })), [{ id: worker, summary: said }]);
}

void test("an Agent's description in the list ends in front of a key that crosses its limit", () =>
  listedInFrontOf(() => 'AKIA' + 'ABCDEFGHIJ012345'));

void test("an Agent's description in the list ends in front of the token its Bridge claims with", () => listedInFrontOf((token) => token));

void test('work that answers in a channel gets no list', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const channel = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${channel}, ${f.tenantId}, ${'room-' + channel.slice(4, 12)}, '', 'private', ${f.ids.boss})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values (${f.tenantId}, ${channel}, ${f.ids.boss}, 'member')
    on conflict do nothing`.execute(admin);
  const said = await f.claim('boss', await f.task(lead, 'boss', { channel }));
  assert.equal(said.dispatch_targets, undefined);
  assert.deepEqual(listed(await f.claim('boss', await f.task(lead, 'boss'))), [worker], 'the same Agent, asked in private');
});

void test('at most 50 Agents, and the list says when it is not complete', async () => {
  const f = await fixture(['boss']);
  const lead = await f.agent('boss');
  for (let n = 0; n < dispatchTargetsMax; n += 1) await f.agent('boss', { kind: 'personal' });
  const full = await f.claim('boss', await f.task(lead, 'boss'));
  assert.deepEqual([full.dispatch_targets?.items.length, full.dispatch_targets?.more], [dispatchTargetsMax, false]);
  await f.agent('boss', { kind: 'personal' });
  const over = await f.claim('boss', await f.task(lead, 'boss'));
  assert.deepEqual([over.dispatch_targets?.items.length, over.dispatch_targets?.more], [dispatchTargetsMax, true]);
});

void test('the server leaves out whom the asker may not hand work to: no trace of them in the claim, not even a count', async () => {
  const f = await fixture(['boss', 'other']);
  const lead = await f.agent('boss');
  const [team, personal] = [await f.agent('boss'), await f.agent('boss', { kind: 'personal' })];
  // Not for this confidential work: positions that stop below it, one the asker may not use, one only for questions,
  // and another person's own Agent.
  const notUsed = await f.agent('other');
  await f.exclude(notUsed, 'boss');
  const left = [await f.agent('boss', { position: 'outer' }), await f.agent('boss', { position: 'outer' }), notUsed,
    await f.agent('other', { position: 'core' }), await f.agent('other', { kind: 'personal' })];
  const given = await f.claim('boss', await f.task(lead, 'boss', { level: 'confidential' }));
  assert.deepEqual(listed(given), [team, personal].sort());
  assert.equal(given.dispatch_targets?.more, false, 'those left out do not make the list look cut');
  const sent = f.claimed() as { dispatch_targets: { items: object[] } };
  assert.deepEqual(Object.keys(sent.dispatch_targets).sort(), ['items', 'more']);
  for (const item of sent.dispatch_targets.items) assert.deepEqual(Object.keys(item).sort(), ['id', 'kind', 'name', 'summary']);
  const text = JSON.stringify(sent);
  for (const id of left) assert.ok(!text.includes(id), 'named nowhere in the claim');
});

void test('the permission service away for one Agent: the work runs, without a list', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const id = await f.task(lead, 'boss');
  silent.add(worker);
  try {
    assert.equal((await f.claim('boss', id)).dispatch_targets, undefined);
  } finally {
    silent.delete(worker);
  }
  await f.release(id);
  assert.deepEqual(listed(await f.claim('boss', id)), [worker]);
});

void test('the list is a hint: an Agent taken away after the claim gets no card', async () => {
  const f = await fixture(['boss', 'other']);
  const [lead, lent] = [await f.agent('boss'), await f.agent('other')];
  const id = await f.task(lead, 'boss');
  assert.deepEqual(listed(await f.claim('boss', id)), [lent]);
  await f.exclude(lent, 'boss');
  const result = await f.send('boss', id, { type: 'dispatch_request', to: { kind: 'agent', id: lent }, title: '整理', reason: '整理',
    expected_output: '名單' });
  assert.deepEqual([result.outcome, result.reason, result.card_id], ['denied', 'target_cannot_read', undefined]);
});

void test('a task claimed again is told the cards it already sent, and no others', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const [mine, another] = [await f.task(lead, 'boss', { level: 'public' }), await f.task(lead, 'boss', { level: 'public' })];
  // The Bridge takes the oldest first.
  assert.equal((await f.claim('boss', mine)).dispatched, undefined);
  await f.claim('boss', another);
  const sent = await f.sendCard('boss', mine, worker);
  const work = await f.cardTask('boss', sent);
  assert.deepEqual(work.dispatch_card, { id: sent, version: 1 });
  await f.does('boss', work.task_id, { type: 'dispatch_accept', card_id: sent, expected_version: 1 });
  await f.does('boss', work.task_id, { type: 'dispatch_submit', card_id: sent, expected_version: 2, summary: '名單好了' });
  await f.sendCard('boss', another, worker);
  // Above the level the task runs at: the asker may read it, this run may not.
  const high = await f.sendCard('boss', mine, worker, { data_level: 'confidential' });
  await f.release(mine);
  await sql`update agent_tasks set status = 'cancelled' where dispatch_card_id = ${high}`.execute(admin);
  const again = await f.claim('boss', mine);
  assert.equal(again.dispatched?.length, 1, JSON.stringify(again.dispatched?.map((card) => card.card_id)));
  const [card] = again.dispatched;
  assert.deepEqual(card, { card_id: sent, status: 'submitted', version: (await f.card(sent)).version, title: '整理名單',
    assignee: { kind: 'agent', id: worker }, return_code: null, redo_count: 0, note: '名單好了' });
});

void test('a task claimed again inherits local-file and restricted-document protections from a card it reads', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss', { kind: 'personal' }), await f.agent('boss', { kind: 'personal' })];
  const protections = async (id: string) => (await sql<{ local_touched: boolean; limited_touched: boolean }>`
    select local_touched, limited_touched from agent_tasks where id = ${id}`.execute(admin)).rows[0];
  for (const source of [
    { local_touched: true, limited_touched: false },
    { local_touched: false, limited_touched: true },
    { local_touched: false, limited_touched: false },
  ]) {
    const parent = await f.task(lead, 'boss');
    await f.claim('boss', parent);
    const sent = await f.sendCard('boss', parent, worker);
    const work = await f.cardTask('boss', sent);
    await sql`update agent_tasks set local_touched = ${source.local_touched}, limited_touched = ${source.limited_touched}
      where id = ${work.task_id}`.execute(admin);
    await f.does('boss', work.task_id, { type: 'dispatch_accept', card_id: sent, expected_version: 1 });
    await f.does('boss', work.task_id, { type: 'dispatch_submit', card_id: sent, expected_version: 2, summary: '檔案裡的內容' });
    await f.release(parent);
    assert.deepEqual(await protections(parent), { local_touched: false, limited_touched: false }, 'told nothing yet');
    assert.equal((await f.claim('boss', parent)).dispatched?.[0].note, '檔案裡的內容');
    assert.deepEqual(await protections(parent), source);
  }
});

void test('a channel task told words from a run that used local files asks nothing in the channel, and opens no card', async (t) => {
  const f = await fixture(['boss']);
  // All three are the asker's own: a run with local files writes on no other card.
  const personal = () => f.agent('boss', { kind: 'personal' });
  const [lead, worker, asked] = [await personal(), await personal(), await personal()];
  const channel = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by, agent_auto_speak)
    values (${channel}, ${f.tenantId}, ${'room-' + channel.slice(4, 12)}, '', 'public', ${f.ids.boss}, true)`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values (${f.tenantId}, ${channel}, ${f.ids.boss}, 'member')
    on conflict do nothing`.execute(admin);
  // Only work a person's own message started may ask, and only with the switch on: then local files are all that refuses.
  const startedBy = 'msg_' + randomUUID();
  await admin.transaction().execute(async (tx) => {
    await sql`update channels set last_seq = last_seq + 1 where tenant_id = ${f.tenantId} and id = ${channel}`.execute(tx);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      select ${startedBy}, ${f.tenantId}, id, last_seq, '測試', '請問一下其他 Agent', ${f.ids.boss}, 'user'
      from channels where tenant_id = ${f.tenantId} and id = ${channel}`.execute(tx);
  });
  t.after(() => { Object.assign(orchestrator, { agentQuestions: false }); });
  Object.assign(orchestrator, { agentQuestions: true });
  const touched = async (id: string) => (await sql<{ local_touched: boolean }>`select local_touched from agent_tasks
    where id = ${id}`.execute(admin)).rows[0].local_touched;
  const shown = async () => (await sql`select id, seq, kind, body from messages where tenant_id = ${f.tenantId}
    and channel_id = ${channel} order by seq`.execute(admin)).rows;
  const counts = async () => (await sql`select subject_kind, subject_id, window_kind, count from agent_usage_counters
    where tenant_id = ${f.tenantId} order by 1, 2, 3`.execute(admin)).rows;
  const ask = (id: string, body: string) => f.send('boss', id, { type: 'agent_message', to_agent_ids: [asked], body });

  const parent = await f.task(lead, 'boss', { channel, startedBy });
  await f.claim('boss', parent);
  const sent = await f.sendCard('boss', parent, worker);
  const work = await f.cardTask('boss', sent);
  await sql`update agent_tasks set local_touched = true where id = ${work.task_id}`.execute(admin);
  await f.does('boss', work.task_id, { type: 'dispatch_accept', card_id: sent, expected_version: 1 });
  await f.does('boss', work.task_id, { type: 'dispatch_submit', card_id: sent, expected_version: 2, summary: '檔案裡的內容' });
  await f.release(parent);
  assert.equal(await touched(parent), false, 'told nothing yet');
  assert.equal((await f.claim('boss', parent)).dispatched?.[0].note, '檔案裡的內容');
  assert.equal(await touched(parent), true, 'the server marks it from the card');

  const [before, counted] = [await shown(), await counts()];
  // One the server would post at once, and one it would hold for the owner's confirmation.
  for (const body of ['請問目前進度如何？', '合約金額是 NT$3,200,000']) {
    const answer = await ask(parent, body);
    assert.deepEqual(await shown(), before, 'nothing new in the channel: ' + body);
    assert.deepEqual(answer, { index: 0, outcome: 'denied', error_kind: 'permission' });
    assert.deepEqual((await sql`select id from decision_cards where task_id = ${parent}`.execute(admin)).rows, [], 'no confirm card');
    assert.deepEqual(await counts(), counted, 'nothing counted');
  }
  // The same Agent, channel and question from a run without local files is posted.
  const plain = await f.task(lead, 'boss', { channel, startedBy });
  await f.claim('boss', plain);
  assert.equal((await ask(plain, '請問目前進度如何？')).outcome, 'posted');
});

void test('a task claimed again is marked when a card it reads has words given by a local run', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss', { kind: 'personal' }), await f.agent('boss', { kind: 'personal' })];
  const marks = async (id: string) => (await sql<{ local_touched: boolean; local_notes_read: boolean }>`
    select local_touched, local_notes_read from agent_tasks where id = ${id}`.execute(admin)).rows[0];
  for (const marked of [false, true]) {
    const parent = await f.task(lead, 'boss');
    await f.claim('boss', parent);
    const sent = await f.sendCard('boss', parent, worker);
    const work = await f.cardTask('boss', sent);
    await sql`update agent_tasks set local_notes_read = ${marked} where id = ${work.task_id}`.execute(admin);
    await f.does('boss', work.task_id, { type: 'dispatch_accept', card_id: sent, expected_version: 1 });
    await f.does('boss', work.task_id, { type: 'dispatch_submit', card_id: sent, expected_version: 2, summary: '筆記裡的內容' });
    await f.release(parent);
    assert.deepEqual(await marks(parent), { local_touched: false, local_notes_read: false }, 'told nothing yet');
    assert.equal((await f.claim('boss', parent)).dispatched?.[0].note, '筆記裡的內容');
    assert.deepEqual(await marks(parent), { local_touched: false, local_notes_read: marked });
  }
});

void test('the asker no longer reads a card\'s level: the task claimed again is not told about it', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss', { kind: 'personal' }), await f.agent('boss', { kind: 'personal' })];
  const id = await f.task(lead, 'boss', { level: 'confidential' });
  await f.claim('boss', id);
  const sent = await f.sendCard('boss', id, worker);
  await sql`update agent_tasks set status = 'cancelled' where dispatch_card_id = ${sent}`.execute(admin);
  await f.release(id);
  assert.deepEqual((await f.claim('boss', id)).dispatched?.map((card) => card.card_id), [sent]);
  await f.release(id);
  await f.demote('boss');
  assert.equal((await f.claim('boss', id)).dispatched, undefined, 'the database hides it');
  await f.release(id);
  // The database is put back without telling the permission service, so only the API's own question is left.
  await sql`update member_tiers set tier = 'inner' where tenant_id = ${f.tenantId} and user_id = ${f.ids.boss}`.execute(admin);
  assert.equal((await f.claim('boss', id)).dispatched, undefined, 'and the permission service says no');
});

void test('a note saved after reading the cards waits for its owner, also when the task was claimed again', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss', { kind: 'personal' }), await f.agent('boss', { kind: 'personal' })];
  const id = await f.task(lead, 'boss');
  await sql`update agent_tasks set work_origin = 'agent_dm' where id = ${id}`.execute(admin);
  await f.claim('boss', id);
  const save = 'mcp__memory__memory_save';
  assert.deepEqual(await f.remember('boss', id, [save]), ['active', []], 'nothing read from a card yet');
  const sent = await f.sendCard('boss', id, worker);
  const work = await f.cardTask('boss', sent);
  await f.does('boss', work.task_id, { type: 'dispatch_accept', card_id: sent, expected_version: 1 });
  await f.does('boss', work.task_id, { type: 'dispatch_submit', card_id: sent, expected_version: 2, summary: '外面讀到的內容' });
  const list = 'mcp__dispatch__dispatch_list';
  assert.deepEqual(await f.remember('boss', id, [list, save]), ['pending', ['tool:' + list]]);
  await f.release(id);
  assert.equal((await f.claim('boss', id)).dispatched?.[0].note, '外面讀到的內容', 'the claim brings the words again');
  assert.deepEqual(await f.remember('boss', id, [list, save]), ['pending', ['tool:' + list]], 'claimed again');
  assert.deepEqual(await f.remember('boss', id), ['pending', ['no_tool_record']], 'a Bridge that cannot say what the run used');
});

void test('the note on the parent work: the claim and each answer tell the version the next one needs', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const parent = await f.item('boss');
  const id = await f.task(lead, 'boss', { workItem: parent });
  const given = await f.claim('boss', id);
  assert.deepEqual(given.dispatch_parent, { work_item_id: parent, version: 1 });
  const sent = await f.sendCard('boss', id, worker);
  const work = await f.cardTask('boss', sent);
  await f.does('boss', work.task_id, { type: 'dispatch_accept', card_id: sent, expected_version: 1 });
  await f.does('boss', work.task_id, { type: 'dispatch_submit', card_id: sent, expected_version: 2, summary: '名單好了' });
  await f.does('boss', id, { type: 'dispatch_review', card_id: sent, expected_version: 3, decision: 'accept' });
  const note = (version: number | undefined, text: string) =>
    f.does('boss', id, { type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: version, note: text });
  const first = await note(given.dispatch_parent.version, '第一次彙整');
  const second = await note(first.version, '第二次彙整');
  assert.ok((second.version ?? 0) > (first.version ?? 0));
  await f.release(id);
  assert.deepEqual((await f.claim('boss', id)).dispatch_parent, { work_item_id: parent, version: second.version });
});

void test('a claim names the parent work for its note only while the asker is inner or core', async () => {
  const f = await fixture(['owen', 'gwen']);
  for (const [who, tier, level] of [['owen', 'outer', 'internal'], ['gwen', 'guest', 'public']] as const) {
    const parent = await f.item(who, level);
    const id = await f.task(await f.agent(who, { kind: 'personal' }), who, { level, workItem: parent });
    assert.deepEqual((await f.claim(who, id)).dispatch_parent, { work_item_id: parent, version: 1 }, who + ': while inner');
    await f.release(id);
    await f.demote(who, tier);
    // The task is still theirs to run.
    assert.equal((await f.claim(who, id)).dispatch_parent, undefined, who + ': ' + tier);
  }
});

// Made up here, in pieces, so that no scanner takes them for real keys.
void test('a card an Agent sends with a key in it is stored without the key, also when a character nobody sees is inside it', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const id = await f.task(lead, 'boss');
  await f.claim('boss', id);
  const [head, tail] = ['AKIA' + 'ABCD'.repeat(2), 'ABCD'.repeat(2)];
  const family = '👨\u200d👩\u200d👧';
  const stored = async (key: string) => {
    const sent = await f.sendCard('boss', id, worker, { title: '部署 ' + key + ' 名單', reason: '用 ' + key + ' 登入 ' + family,
      expected_output: '附上 ' + key + ' 的結果' });
    return (await sql<{ title: string; reason: string; expected_output: string }>`select w.title, c.reason, c.expected_output
      from dispatch_cards c join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
      where c.tenant_id = ${f.tenantId} and c.id = ${sent}`.execute(admin)).rows[0];
  };
  const masked = { title: `部署 ${maskedText} 名單`, reason: `用 ${maskedText} 登入 ${family}`, expected_output: `附上 ${maskedText} 的結果` };
  assert.deepEqual(await stored(head + '\u200b' + tail), masked);
  assert.deepEqual(await stored(head + tail), masked);
});

void test('one whole round by the real runner: sent, accepted, handed in, sent back, handed in again, accepted', async () => {
  const f = await fixture(['boss']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const id = await f.task(lead, 'boss', { says: `[派工 ${worker}] [重做]` });
  runners.push(startBridge({ apiUrl: base, token: (await f.bridgeOf('boss')).token, heartbeatMs: 200, log: () => undefined,
    accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], execute: executeWithEngines(fakeEngines(['claude:personal:sonnet'])) }));
  const until = Date.now() + 60_000;
  let status = '';
  while (Date.now() < until) {
    status = (await sql<{ status: string }>`select status from agent_tasks where id = ${id}`.execute(admin)).rows[0].status;
    if (!['waiting_bridge', 'queued', 'running'].includes(status)) break;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  const cards = (await sql<{ id: string; status: string; redo_count: number }>`select id, status, redo_count from dispatch_cards
    where tenant_id = ${f.tenantId}`.execute(admin)).rows;
  const steps = (await sql<{ type: string }>`select e.type from dispatch_card_events e where e.tenant_id = ${f.tenantId}
    order by e.occurred_at, e.id`.execute(admin)).rows.map((row) => row.type);
  assert.equal(status, 'succeeded', JSON.stringify(steps));
  assert.deepEqual(cards.map((card) => [card.status, card.redo_count]), [['done', 1]], JSON.stringify(steps));
  // The redo opened a second task for the worker, and both ended.
  const work = (await sql<{ status: string }>`select status from agent_tasks where dispatch_card_id = ${cards[0].id}`.execute(admin)).rows;
  assert.deepEqual(work.map((row) => row.status), ['succeeded', 'succeeded']);
});
