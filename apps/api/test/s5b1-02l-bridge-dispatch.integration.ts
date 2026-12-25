import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { claimResponse, eventsResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { dispatchAutoCaps, maxDispatchUnconfirmed } from '@brain-ripple/contracts/policy';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
import { notificationSentence } from '../src/notifications.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { TestAuthzSync } from './fga-test.ts';
import { clearOfTheHour } from './hour-edge.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
// A flush only answers whether everything arrived, so a red fixture did not say why it had not. Each workspace's last error
// from the permission service is kept for that message; the caller still gets every error, as before.
const lastFailure = new Map<string, unknown>();
function noted<T extends object>(inner: T): T {
  return new Proxy(inner, {
    get: (target, name) => {
      const value: unknown = Reflect.get(target, name);
      if (typeof value !== 'function') return value;
      return async (tenantId: string, ...rest: unknown[]) => {
        try {
          return await (Reflect.apply(value, target, [tenantId, ...rest]) as Promise<unknown>);
        } catch (error) {
          lastFailure.set(tenantId, error);
          throw error;
        }
      };
    },
  });
}
const sync = new TestAuthzSync(db,
  noted(fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz()), () => undefined);

/** Only plain words, short numbers and codes like ECONNRESET: the text can also hold an address, an id or what was sent. */
const plainWords = (text: string) => text.split(/\s+/)
  .map((word) => /^(?:[A-Za-z]{1,30}[:,.]?|\d{1,6}|E[A-Z_]{2,30})$/.test(word) ? word : '...').join(' ').slice(0, 200);

/** An error and what caused it, each with its name, HTTP status, code and the plain words of its message. */
function describeError(error: unknown) {
  const layers: string[] = [];
  for (let layer = error; layer instanceof Error && layers.length < 4; layer = layer.cause) {
    const status = 'statusCode' in layer && typeof layer.statusCode === 'number' ? ' HTTP ' + String(layer.statusCode) : '';
    const codes = ['code' in layer ? layer.code : undefined, 'apiErrorCode' in layer ? layer.apiErrorCode : undefined]
      .flatMap((code) => typeof code === 'string' && /^[A-Za-z_]{1,60}$/.test(code) ? [' ' + code] : []).join('');
    layers.push(layer.name + status + codes + ': ' + plainWords(layer.message));
  }
  return layers.join(' < ') || 'something that is not an Error';
}
const pepper = 'test-pepper-' + randomUUID();
const tenantOf = new Map<string, string>();
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, bridgeTokenPepper: pepper });
after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Level = 'public' | 'internal' | 'confidential' | 'secret';
interface Card {
  id: string; status: string; version: number; work_item_id: string; dispatcher_id: string; assignee_id: string; origin_user_id: string;
  parent_task_id: string | null; parent_work_item_id: string | null; data_level: Level; auto: boolean; reviewer_kind: string | null;
  reviewer_id: string | null; reason: string; redo_count: number; submitted_at: Date | null; auto_accept_at: Date | null;
}

/** A workspace of fake people (inner unless `tiers` says otherwise). `boss` asks; their Agents do the dispatching. */
async function fixture(names: string[], tiers: Record<string, Tier> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b102l_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b102l_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-02l fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-02l fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tiers[name] ?? 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${'agt_' + randomUUID()}, ${tenantId}, 'staff', '幕僚', ${id}, 'test', 'cloud', '{"engine":"claude","model":""}',
          '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}')`.execute(tx);
    }
  });
  const push = async (object: { type: 'tenant' | 'agent'; id: string }) => {
    await sync.markPendingCommitted(tenantId, object);
    lastFailure.delete(tenantId);
    const started = performance.now();
    const arrived = await sync.flush(tenantId, [object]);
    const took = String(Math.round(performance.now() - started));
    assert.equal(arrived, true, 'The push of the ' + object.type + ' was not confirmed after ' + took + ' ms: '
      + (lastFailure.has(tenantId) ? describeError(lastFailure.get(tenantId)) : 'not an error from the permission service'));
  };
  await push({ type: 'tenant', id: tenantId });
  const tier = async (name: string, to: Tier) => {
    await sql`update member_tiers set tier = ${to}, updated_at = now() - interval '10 days'
      where tenant_id = ${tenantId} and user_id = ${ids[name]}`.execute(admin);
    await push({ type: 'tenant', id: tenantId });
  };
  const agent = async (owner: string, position: Tier = 'inner', kind: 'team' | 'personal' = 'team') => {
    const id = 'agt_' + randomUUID();
    const channel = kind === 'team' ? 'chn_' + randomUUID() : null;
    if (channel) await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, ${kind}, ${'派工 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, ${kind === 'team' ? position : null})`.execute(admin);
    await push({ type: 'agent', id });
    return id;
  };
  const position = async (id: string, to: Tier) => {
    await sql`update agents set position_tier = ${to} where id = ${id}`.execute(admin);
    await push({ type: 'agent', id });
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
  /** A running task of `agentId` that `asker` asked, claimed by the asker's Bridge. */
  const task = async (agentId: string, asker: string, options: { level?: Level; workItem?: string; localTouched?: boolean } = {}) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    const bridge = await bridgeOf(asker);
    const level = options.level ?? 'internal';
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        version: 1, id: 'hnd_' + id.slice(4), tenant_id: tenantId, origin_user_id: ids[asker],
        chain: [{ kind: 'user', id: ids[asker] }, { kind: 'agent', id: agentId }], hop: 1, to_agent_id: agentId, action_level: 'A0',
        data_level: level, task: { title: '派工測試', instructions: '派工測試', expected_output: '' },
        context: { message_ids: [], source_ids: [], ...(options.workItem && { work_item_id: options.workItem }) },
        entry: { kind: 'agent_dm', agent_id: agentId }, parent_task_id: null, request_id: 'req_' + id.slice(4),
        created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
        claimed_by_bridge, local_touched)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, 'running', 'bridge', ${level},
        ${'req_' + id.slice(4)}, ${bridge.id}, ${options.localTouched ?? false})`.execute(admin);
    return id;
  };
  const bridgeCall = async (who: string, path: string, body: object) => {
    const response = await app.request('/api/bridge' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + (await bridgeOf(who)).token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
  };
  /** Sends one batch as `who`'s Bridge; the result of each event. */
  const send = async (who: string, taskId: string, ...events: object[]) => {
    const answer = await bridgeCall(who, '/tasks/' + taskId + '/events', { events });
    assert.equal(answer.status, 200, answer.text);
    return eventsResponse.parse(answer.json).results;
  };
  /** One event's answer as [outcome, reason]. */
  const said = async (who: string, taskId: string, event: object) => {
    const [result] = await send(who, taskId, event);
    return [result.outcome, result.reason];
  };
  const updates = async (who: string) => {
    const answer = await bridgeCall(who, '/heartbeat', {
      accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] });
    assert.equal(answer.status, 200, answer.text);
    return heartbeatResponse.parse(answer.json).dispatch_updates ?? [];
  };
  const card = async (id: string) => (await sql<Card>`select * from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const total = async () => Number((await sql<{ n: string }>`select (select count(*) from dispatch_cards where tenant_id = ${tenantId})
    + (select count(*) from work_items where tenant_id = ${tenantId}) as n`.execute(admin)).rows[0].n);
  const audits = async (action: string, objectId?: string) => (await sql<{ metadata: Record<string, unknown> }>`select metadata from audit_records
    where tenant_id = ${tenantId} and action = ${action} and (${objectId ?? null}::text is null or object_id = ${objectId ?? null})
    order by seq`.execute(admin)).rows.map((row) => row.metadata);
  /** Who was told `kind` about card `id`, each time: [name, category, delivery, staff message], by name. */
  const told = async (id: string, kind: 'dispatch.stopped' | 'dispatch.submitted') => (await sql<{ recipient_id: string; category: string;
    delivery: string; body: string | null }>`select n.recipient_id, n.category, n.delivery, s.body from notifications n
      left join staff_messages s on s.tenant_id = n.tenant_id and s.owner_id = n.recipient_id and s.notification_id = n.id
    where n.tenant_id = ${tenantId} and n.object_id = ${id} and n.kind = ${kind}`.execute(admin)).rows
    .map((row) => [names.find((name) => ids[name] === row.recipient_id), row.category, row.delivery, row.body])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const as = (name: string, work: Parameters<typeof withSession>[2]) => withSession(db, { tenantId, userId: ids[name] }, work);
  /** A person's route, as `who`. */
  const call = async (who: string, path: string, body: object) => {
    const response = await app.request('/api' + path, { method: 'POST',
      headers: { cookie: ids[who], 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  /** The Agent dispatches; the card's id. */
  const dispatch = async (who: string, taskId: string, to: { kind: string; id: string }, extra: object = {}) => {
    const [result] = await send(who, taskId, request(to, extra));
    assert.equal(result.outcome, 'created', result.reason);
    assert.ok(result.card_id);
    return result.card_id;
  };
  return { tenantId, ids, tier, position, agent, item, task, send, said, updates, card, total, audits, told, as, call, dispatch, bridgeCall };
}

const request = (to: { kind: string; id: string }, extra: object = {}) =>
  ({ type: 'dispatch_request', to, title: '整理名單', reason: '請幫忙整理', expected_output: '一份名單', ...extra });
const user = (id: string) => ({ kind: 'user', id });
const bot = (id: string) => ({ kind: 'agent', id });
const on = (type: string, card: Card, extra: object = {}) => ({ type, card_id: card.id, expected_version: card.version, ...extra });

void test('dispatch_request opens a work item and its card together, as the task\'s Agent for its asker', async () => {
  const f = await fixture(['boss', 'doer']);
  const agent = await f.agent('boss');
  const parent = await f.item('boss');
  const task = await f.task(agent, 'boss', { workItem: parent });
  // Names another Agent and asker: not fields of the event, so they count for nothing.
  const [result] = await f.send('boss', task, request(user(f.ids.doer), { agent_id: 'agt_someone', origin_user_id: f.ids.doer }));
  assert.equal(result.outcome, 'created');
  const card = await f.card(result.card_id ?? '');
  assert.deepEqual([card.status, card.dispatcher_id, card.assignee_id, card.origin_user_id, card.parent_task_id, card.parent_work_item_id,
    card.data_level, card.auto], ['pending', agent, f.ids.doer, f.ids.boss, task, parent, 'internal', true]);
  const item = (await sql<{ title: string; description: string; owner_id: string; data_level: string; created_by: string }>`select * from work_items
    where tenant_id = ${f.tenantId} and id = ${card.work_item_id}`.execute(admin)).rows[0];
  assert.deepEqual([item.title, item.owner_id, item.data_level, item.created_by], ['整理名單', f.ids.doer, 'internal', f.ids.boss]);
  assert.deepEqual([card.reason, item.description], ['請幫忙整理', '']);
  const events = (await sql<{ type: string; actor_kind: string; actor_id: string }>`select type, actor_kind, actor_id from dispatch_card_events
    where tenant_id = ${f.tenantId} and card_id = ${card.id}`.execute(admin)).rows;
  assert.deepEqual(events, [{ type: 'created', actor_kind: 'agent', actor_id: agent }]);
  assert.equal((await f.audits('work_item.created', card.work_item_id)).length, 1);
});

void test('the new work is never below what the task has read, and may be above', async () => {
  const f = await fixture(['boss', 'doer']);
  const agent = await f.agent('boss');
  const task = await f.task(agent, 'boss', { level: 'confidential' });
  assert.equal((await f.card(await f.dispatch('boss', task, user(f.ids.doer), { data_level: 'public' }))).data_level, 'confidential');
  const low = await f.task(agent, 'boss');
  assert.equal((await f.card(await f.dispatch('boss', low, user(f.ids.doer), { data_level: 'confidential' }))).data_level, 'confidential');
  // What it read in the knowledge base counts too.
  await sql`update agent_tasks set kb_level = 'confidential' where id = ${low}`.execute(admin);
  assert.equal((await f.card(await f.dispatch('boss', low, user(f.ids.doer)))).data_level, 'confidential');
});

void test('dispatch_request is refused, with nothing written, when anyone may not hold the work', async () => {
  const f = await fixture(['boss', 'doer', 'outer'], { outer: 'outer' });
  const other = await fixture(['stranger']);
  const agent = await f.agent('boss');
  const task = await f.task(agent, 'boss');
  const before = await f.total();
  assert.deepEqual(await f.said('boss', task, request(user(other.ids.stranger))), ['denied', 'target_cannot_read'], 'another company');
  assert.deepEqual(await f.said('boss', task, request(bot(await other.agent('stranger')))), ['denied', 'target_cannot_read'], 'its Agent');
  assert.deepEqual(await f.said('boss', task, request(user(f.ids.outer), { data_level: 'confidential' })), ['denied', 'target_cannot_read'], 'a person below the level');
  assert.deepEqual(await f.said('boss', task, request(bot(await f.agent('doer', 'outer')), { data_level: 'confidential' })),
    ['denied', 'target_cannot_read'], 'an Agent whose position is below the level');
  assert.deepEqual(await f.said('boss', task, request(bot(await f.agent('doer', 'inner', 'personal')))), ['denied', 'target_cannot_read'],
    "another person's own Agent");
  assert.deepEqual(await f.said('boss', task, request(bot(agent))), ['denied', 'not_allowed'], 'itself');
  assert.deepEqual(await f.said('boss', task, request(user(f.ids.doer), { title: ' ' })), ['denied', 'invalid']);
  // The asker may not read what the event asks for.
  assert.deepEqual(await f.said('boss', task, request(user(f.ids.doer), { data_level: 'secret' })), ['denied', 'not_allowed']);
  // The dispatching Agent's own position is below it.
  const low = await f.task(await f.agent('boss', 'outer'), 'boss');
  assert.deepEqual(await f.said('boss', low, request(user(f.ids.doer), { data_level: 'confidential' })), ['denied', 'not_allowed']);
  assert.equal(await f.total(), before, 'no work item and no card');
  // One refused event leaves the rest of the batch standing.
  const results = await f.send('boss', task, request(bot(agent)), request(user(f.ids.doer)));
  assert.deepEqual(results.map((result) => [result.index, result.outcome]), [[0, 'denied'], [1, 'created']]);
});

void test('what the asker may read is asked of the permission service, not only of the database', async () => {
  const f = await fixture(['boss', 'doer']);
  // Their own personal Agents: how much those may read is the asker's own level, and nothing else.
  const [lead, worker] = [await f.agent('boss', 'inner', 'personal'), await f.agent('boss', 'inner', 'personal')];
  const [leadTask, workTask] = [await f.task(lead, 'boss'), await f.task(worker, 'boss')];
  const high = { data_level: 'confidential' };
  const [id, back] = [await f.dispatch('boss', leadTask, bot(worker), high), await f.dispatch('boss', await f.task(lead, 'boss', { level: 'confidential' }), bot(worker))];
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_return', await f.card(back), { return_code: 'other', reason: '換人' })), ['allowed', undefined]);
  const parent = await f.item('boss', 'confidential');
  await f.dispatch('boss', await f.task(lead, 'boss', { workItem: parent }), bot(worker));
  const note = { type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: 1, note: '進度' };
  assert.deepEqual(await f.said('boss', leadTask, note), ['denied', 'not_found'], 'no rollup yet: nothing is filed under it');
  const before = await f.total();
  // OpenFGA says outer; the database is put back to inner without telling it, so only the API's own questions are left.
  // The background retry would read the database again in between and put OpenFGA back to inner.
  await sync.withRetryPaused(async () => {
    await f.tier('boss', 'outer');
    await sql`update member_tiers set tier = 'inner' where tenant_id = ${f.tenantId} and user_id = ${f.ids.boss}`.execute(admin);
    assert.deepEqual(await f.said('boss', leadTask, request(user(f.ids.doer), high)), ['denied', 'not_allowed'], 'new work');
    assert.deepEqual(await f.said('boss', leadTask, note), ['denied', 'parent_not_allowed'], 'a parent above them');
    assert.deepEqual(await f.said('boss', workTask, on('dispatch_accept', await f.card(id))), ['denied', 'not_found'], 'a card above them');
    assert.deepEqual(await f.updates('boss'), [], 'nor its news');
    assert.equal(await f.total(), before);
  });
  await f.tier('boss', 'inner');
  assert.deepEqual((await f.updates('boss')).map((update) => update.card_id), [back]);
});

void test('an Agent whose position went down after it was given a card acts on it no more', async () => {
  const f = await fixture(['boss']);
  const [lead, team] = [await f.agent('boss'), await f.agent('boss')];
  const given = await f.dispatch('boss', await f.task(lead, 'boss'), bot(team), { data_level: 'confidential' });
  const teamTask = await f.task(team, 'boss');
  await f.position(team, 'outer');
  assert.deepEqual(await f.said('boss', teamTask, on('dispatch_accept', await f.card(given))), ['denied', 'not_found'], 'a card above the Agent');
  await f.position(team, 'inner');
  assert.deepEqual(await f.said('boss', teamTask, on('dispatch_accept', await f.card(given))), ['allowed', undefined]);
});

void test('an asker who may only ask an Agent cannot have work dispatched to it', async () => {
  const f = await fixture(['lead', 'boss'], { boss: 'outer' });
  const own = await f.agent('boss', 'outer', 'personal');
  const askOnly = await f.agent('lead', 'inner');
  const task = await f.task(own, 'boss');
  assert.deepEqual(await f.said('boss', task, request(bot(askOnly))), ['denied', 'target_cannot_read']);
});

void test('a card hangs only under a parent work item the asker may change and the Agent may read', async () => {
  const f = await fixture(['boss', 'doer', 'lead'], { boss: 'outer' });
  const agent = await f.agent('boss', 'outer', 'personal');
  const refused = async (parent: string, why: string) => {
    const before = await f.total();
    assert.deepEqual(await f.said('boss', await f.task(agent, 'boss', { workItem: parent }), request(user(f.ids.doer))),
      ['denied', 'parent_not_allowed'], why);
    assert.equal(await f.total(), before, why);
  };
  // Read, but somebody else's, and the asker is not one who changes others' work.
  await refused(await f.item('lead'), "someone else's work");
  // Nor their own: outer and guest change no work (see the next test).
  await refused(await f.item('boss'), 'their own work');
  // Inner changes it, also someone else's.
  await f.tier('boss', 'inner');
  const theirs = await f.item('lead');
  assert.equal((await f.card(await f.dispatch('boss', await f.task(agent, 'boss', { workItem: theirs }), user(f.ids.doer)))).parent_work_item_id, theirs);
  // The asker may change and read it, the Agent may not read it.
  const g = await fixture(['boss', 'doer']);
  const lowAgent = await g.agent('boss', 'outer');
  const high = await g.item('boss', 'confidential');
  const before = await g.total();
  const [result] = eventsResponse.parse((await g.bridgeCall('boss', '/tasks/' + await g.task(lowAgent, 'boss', { workItem: high }) + '/events',
    { events: [request(user(g.ids.doer))] })).json).results;
  assert.deepEqual([result.outcome, result.reason], ['denied', 'parent_not_allowed']);
  assert.equal(await g.total(), before);
});

void test('an outer or guest owner neither hangs a card under their own work nor writes its note through the Bridge; inner does', async () => {
  const f = await fixture(['owen', 'gwen', 'ivan']);
  const note = (parent: string) => ({ type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: 1, note: '進度' });
  const rollup = async (parent: string) => (await sql<{ note: string | null; version: number }>`select note, version from dispatch_rollups
    where tenant_id = ${f.tenantId} and parent_work_item_id = ${parent}`.execute(admin)).rows[0];
  /** How many audit records say a work item, and a card, was opened. */
  const opened = async () => [(await f.audits('work_item.created')).length, (await f.audits('dispatch.created')).length];
  /** `who`'s own work at `level`, a card their Agent hung under it while they were inner, and its rollup. */
  const ownWork = async (who: string, level: Level) => {
    const agent = await f.agent(who, 'inner', 'personal');
    const parent = await f.item(who, level);
    await f.dispatch(who, await f.task(agent, who, { level, workItem: parent }), user(f.ids[who]));
    await sql`insert into dispatch_rollups (id, tenant_id, parent_work_item_id)
      values (${'drl_' + randomUUID()}, ${f.tenantId}, ${parent})`.execute(admin);
    return { agent, parent };
  };
  for (const [who, tier, level] of [['owen', 'outer', 'internal'], ['gwen', 'guest', 'public']] as const) {
    const { agent, parent } = await ownWork(who, level);
    await f.tier(who, tier);
    const [before, audited] = [await f.total(), await opened()];
    assert.deepEqual(await f.said(who, await f.task(agent, who, { level, workItem: parent }), request(user(f.ids[who]))),
      ['denied', 'parent_not_allowed'], who + ': a card under it');
    assert.equal(await f.total(), before, who + ': no work item and no card');
    assert.deepEqual(await opened(), audited, who + ': no audit record of either');
    assert.deepEqual(await f.said(who, await f.task(agent, who, { level }), note(parent)), ['denied', 'parent_not_allowed'], who + ': its note');
    assert.deepEqual(await rollup(parent), { note: null, version: 1 }, who + ': the note is as it was');
  }
  assert.deepEqual(await f.audits('dispatch.rollup_noted'), []);
  // Control: an inner owner does both.
  const { agent, parent } = await ownWork('ivan', 'internal');
  const card = await f.card(await f.dispatch('ivan', await f.task(agent, 'ivan', { workItem: parent }), user(f.ids.ivan)));
  assert.equal(card.parent_work_item_id, parent);
  assert.deepEqual(await f.said('ivan', await f.task(agent, 'ivan'), note(parent)), ['allowed', undefined]);
  assert.deepEqual(await rollup(parent), { note: '進度', version: 2 });
});

void test('an outer or guest asker still opens a card from a task without a work item', async () => {
  const f = await fixture(['owen', 'gwen', 'doer'], { owen: 'outer', gwen: 'guest' });
  for (const [who, level] of [['owen', 'internal'], ['gwen', 'public']] as const) {
    const agent = await f.agent(who, 'inner', 'personal');
    const task = await f.task(agent, who, { level });
    const card = await f.card(await f.dispatch(who, task, user(f.ids.doer)));
    assert.deepEqual([card.status, card.dispatcher_id, card.assignee_id, card.origin_user_id, card.parent_task_id, card.parent_work_item_id,
      card.data_level], ['pending', agent, f.ids.doer, f.ids[who], task, null, level], who);
  }
});

void test('over an automatic cap the card waits for the asker', async () => {
  await clearOfTheHour();
  const f = await fixture(['boss', 'doer']);
  const agent = await f.agent('boss');
  const task = await f.task(agent, 'boss');
  const results = await f.send('boss', task, ...Array.from({ length: dispatchAutoCaps.perAssigneePerDay + 1 }, () => request(user(f.ids.doer))));
  assert.deepEqual(results.map((result) => result.outcome),
    [...Array.from({ length: dispatchAutoCaps.perAssigneePerDay }, () => 'created'), 'needs_confirm']);
  assert.equal((await f.card(results.at(-1)?.card_id ?? '')).status, 'needs_confirm');
});

void test('until the asker confirms, the work is theirs; confirming hands it to the executor', async () => {
  await clearOfTheHour();
  const f = await fixture(['boss', 'doer', 'other']);
  const task = await f.task(await f.agent('boss'), 'boss');
  const theirs = await f.agent('other');
  await f.send('boss', task, ...Array.from({ length: dispatchAutoCaps.perHour }, () => request(user(f.ids.doer))));
  const owner = async (id: string) => (await sql<{ owner_id: string }>`select w.owner_id from work_items w join dispatch_cards c
    on c.tenant_id = w.tenant_id and c.work_item_id = w.id where c.tenant_id = ${f.tenantId} and c.id = ${id}`.execute(admin)).rows[0].owner_id;
  for (const [to, person] of [[user(f.ids.doer), 'doer'], [bot(theirs), 'other']] as const) {
    const [waiting] = await f.send('boss', task, request(to));
    assert.equal(waiting.outcome, 'needs_confirm', waiting.reason);
    const id = waiting.card_id ?? '';
    assert.equal(await owner(id), f.ids.boss, 'not yet theirs');
    const confirmed = await f.call('boss', '/dispatch-cards/' + id + '/confirm', { expected_version: (await f.card(id)).version });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual([(await f.card(id)).status, await owner(id)], ['pending', f.ids[person]], 'a person, or the Agent\'s owner');
  }
});

void test('an Agent cannot pile up dispatches for the asker to confirm', async () => {
  await clearOfTheHour();
  const f = await fixture(['boss', 'doer']);
  const task = await f.task(await f.agent('boss'), 'boss');
  const batch = (count: number) => f.send('boss', task, ...Array.from({ length: count }, () => request(user(f.ids.doer))));
  await batch(dispatchAutoCaps.perAssigneePerDay);
  const waiting = await batch(maxDispatchUnconfirmed);
  assert.ok(waiting.every((result) => result.outcome === 'needs_confirm'));
  const before = await f.total();
  const [over] = await batch(1);
  assert.deepEqual([over.outcome, over.reason], ['denied', 'too_many_waiting']);
  assert.equal(await f.total(), before, 'no work item and no card');
  const id = waiting[0].card_id ?? '';
  const confirmed = await f.call('boss', '/dispatch-cards/' + id + '/confirm', { expected_version: (await f.card(id)).version });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal((await batch(1))[0].outcome, 'needs_confirm', 'one confirmed, room for one');
});

void test('a run that used local files opens no work, not even for the asker or their own Agent', async () => {
  const f = await fixture(['boss', 'doer']);
  const [mine, helper] = [await f.agent('boss', 'inner', 'personal'), await f.agent('boss', 'inner', 'personal')];
  const local = await f.task(mine, 'boss', { localTouched: true });
  const before = await f.total();
  for (const to of [user(f.ids.doer), user(f.ids.boss), bot(helper)]) {
    assert.deepEqual(await f.said('boss', local, request(to)), ['denied', 'local_only']);
  }
  assert.equal(await f.total(), before);
  assert.equal((await f.audits('task.local_refused', local)).length, 3);
});

void test('what a local run wrote on a card goes to nobody but the asker, through no other run', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, helper, second] = [await f.agent('boss', 'inner', 'personal'), await f.agent('boss', 'inner', 'personal'), await f.agent('boss', 'inner', 'personal')];
  const [leadTask, secondTask] = [await f.task(lead, 'boss'), await f.task(second, 'boss')];
  const id = await f.dispatch('boss', leadTask, bot(helper));
  const other = await f.dispatch('boss', leadTask, bot(helper));
  const local = await f.task(helper, 'boss', { localTouched: true });
  assert.deepEqual(await f.said('boss', local, on('dispatch_return', await f.card(id), { return_code: 'other', reason: '本機內容' })),
    ['allowed', undefined], 'the asker\'s own Agents only');
  // The dispatching run read no local file itself and was told nothing yet: the card still does not leave.
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_redispatch', await f.card(id), { to: user(f.ids.doer) })), ['denied', 'local_only']);
  assert.equal((await f.card(id)).status, 'returned');
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_redispatch', await f.card(id), { to: bot(second) })), ['allowed', undefined]);
  assert.deepEqual(await f.said('boss', secondTask, on('dispatch_transfer', await f.card(id), { to: user(f.ids.doer), reason: '他比較熟' })),
    ['denied', 'local_only'], 'nor by a transfer');
  // Told what the local run wrote, the dispatching run is one that used local files.
  assert.deepEqual(await f.said('boss', local, on('dispatch_return', await f.card(other), { return_code: 'other', reason: '本機內容' })), ['allowed', undefined]);
  const touched = async () => (await sql<{ local_touched: boolean }>`select local_touched from agent_tasks where id = ${leadTask}`.execute(admin)).rows[0].local_touched;
  assert.equal(await touched(), false);
  assert.ok((await f.updates('boss')).some((update) => update.task_id === leadTask && update.note === '本機內容'));
  assert.equal(await touched(), true);
  assert.deepEqual(await f.said('boss', leadTask, request(user(f.ids.doer))), ['denied', 'local_only']);
});

void test('an executing Agent accepts, submits and returns its card; the dispatching Agent hears, reviews and sends on', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const [leadTask, workTask] = [await f.task(lead, 'boss'), await f.task(worker, 'boss')];
  const id = await f.dispatch('boss', leadTask, bot(worker));
  assert.deepEqual(await f.updates('boss'), [], 'nothing to say yet');
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_accept', await f.card(id))), ['allowed', undefined]);
  assert.equal((await f.card(id)).status, 'in_progress');
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_submit', await f.card(id), { summary: '做好了' })), ['allowed', undefined]);
  const submitted = await f.card(id);
  assert.deepEqual([submitted.status, submitted.reviewer_kind, submitted.reviewer_id], ['submitted', 'agent', lead]);
  const [update, ...more] = await f.updates('boss');
  assert.equal(more.length, 0);
  assert.deepEqual([update.task_id, update.card_id, update.kind, update.version, update.title, update.note],
    [leadTask, id, 'review_needed', submitted.version, '整理名單', '做好了']);
  assert.deepEqual(await f.updates('boss'), [], 'told once');
  // redo needs a reason; then the worker does it again and the lead accepts: filed.
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_review', submitted, { decision: 'redo' })), ['denied', 'reason_required']);
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_review', submitted, { decision: 'redo', note: '少一欄' })), ['allowed', undefined]);
  assert.deepEqual([(await f.card(id)).status, (await f.card(id)).redo_count], ['in_progress', 1]);
  await f.send('boss', workTask, on('dispatch_submit', await f.card(id), { summary: '補好了' }));
  assert.equal((await f.updates('boss')).map((one) => one.kind + ':' + String(one.redo_count)).join(), 'review_needed:1');
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_review', await f.card(id), { decision: 'accept' })), ['allowed', undefined]);
  assert.equal((await f.card(id)).status, 'done');
  assert.ok((await f.audits('dispatch.reviewed', id)).some((metadata) => metadata.refused === 'reason_required'), 'the refused review is audited');
  // Returned: the lead hears why and sends it to a person.
  const back = await f.dispatch('boss', leadTask, bot(worker));
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_return', await f.card(back), { return_code: 'unclear', reason: '看不懂' })), ['allowed', undefined]);
  const [returned] = await f.updates('boss');
  assert.deepEqual([returned.kind, returned.return_code, returned.note, returned.status], ['returned', 'unclear', '看不懂', 'returned']);
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_redispatch', await f.card(back), { to: user(f.ids.doer) })), ['allowed', undefined]);
  assert.deepEqual([(await f.card(back)).status, (await f.card(back)).assignee_id], ['pending', f.ids.doer]);
  // A person cannot read it any more: not sent there.
  const third = await f.dispatch('boss', await f.task(lead, 'boss', { level: 'confidential' }), bot(worker));
  const workHigh = await f.task(worker, 'boss', { level: 'confidential' });
  await f.send('boss', workHigh, on('dispatch_return', await f.card(third), { return_code: 'other', reason: '換人' }));
  await f.tier('doer', 'outer');
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_redispatch', await f.card(third), { to: user(f.ids.doer) })), ['denied', 'target_cannot_read']);
});

void test('an Agent asks for a transfer; the asker decides and the dispatching Agent hears the answer', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const [leadTask, workTask] = [await f.task(lead, 'boss'), await f.task(worker, 'boss')];
  const id = await f.dispatch('boss', leadTask, bot(worker));
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_transfer', await f.card(id), { to: user(f.ids.doer), reason: '他比較熟' })), ['allowed', undefined]);
  assert.equal((await f.card(id)).status, 'transfer_pending', 'a person target: the asker decides (B7)');
  const card = await f.card(id);
  const transfer = (await sql<{ id: string }>`select id from dispatch_transfer_requests where tenant_id = ${f.tenantId} and card_id = ${id}`.execute(admin)).rows[0].id;
  const decided = await f.call('boss', '/dispatch-cards/' + id + '/transfer-requests/' + transfer + '/decide', { expected_version: card.version, approve: true });
  assert.equal(decided.status, 200, decided.text);
  const [update] = await f.updates('boss');
  assert.deepEqual([update.kind, update.assignee], ['transfer_approved', user(f.ids.doer)]);
  // Target below the card's level: refused, and the card stays with the worker.
  const high = await f.dispatch('boss', await f.task(lead, 'boss', { level: 'confidential' }), bot(worker));
  await f.tier('doer', 'outer');
  assert.deepEqual(await f.said('boss', await f.task(worker, 'boss', { level: 'confidential' }),
    on('dispatch_transfer', await f.card(high), { to: user(f.ids.doer), reason: '他比較熟' })), ['denied', 'target_cannot_read']);
  assert.equal((await f.card(high)).status, 'pending');
});

void test('an Agent acts only on its own part of a card, for the same asker, and never reviews its own work', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, worker, third] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss')];
  const [leadTask, workTask, otherTask] = [await f.task(lead, 'boss'), await f.task(worker, 'boss'), await f.task(third, 'boss')];
  const id = await f.dispatch('boss', leadTask, bot(worker));
  const card = await f.card(id);
  for (const event of [on('dispatch_accept', card), on('dispatch_return', card, { return_code: 'other', reason: 'x' }),
    on('dispatch_review', card, { decision: 'accept' }), { ...on('dispatch_accept', card), agent_id: worker }]) {
    assert.deepEqual(await f.said('boss', otherTask, event), ['denied', 'not_found'], 'an Agent with no part in the card');
  }
  assert.deepEqual(await f.said('boss', leadTask, { ...on('dispatch_accept', card), card_id: 'dsp_' + randomUUID() }), ['denied', 'not_found'], 'the same answer');
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_accept', card)), ['denied', 'not_allowed'], 'the dispatcher does not accept for the executor');
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_redispatch', card, { to: user(f.ids.doer) })), ['denied', 'not_allowed'], 'the executor does not send it on');
  assert.deepEqual(await f.said('boss', workTask, { ...on('dispatch_accept', card), expected_version: card.version + 1 }), ['denied', 'card_changed']);
  await f.send('boss', workTask, on('dispatch_accept', card));
  await f.send('boss', workTask, on('dispatch_submit', await f.card(id), { summary: '好了' }));
  const submitted = await f.card(id);
  assert.deepEqual(await f.said('boss', workTask, on('dispatch_review', submitted, { decision: 'accept' })), ['denied', 'not_allowed'], 'R-1');
  assert.deepEqual(await f.audits('dispatch.reviewed', id), [{ refused: 'not_found' }, { refused: 'not_reviewer' }]);
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_review', submitted, { decision: 'ask_origin' })), ['allowed', undefined]);
  assert.deepEqual([(await f.card(id)).reviewer_kind, (await f.card(id)).reviewer_id], ['user', f.ids.boss]);
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_review', await f.card(id), { decision: 'accept' })), ['denied', 'not_allowed'], 'handed over');
  // Another asker's card, dispatched by the same Agent: no part of this task.
  const shared = await f.task(lead, 'doer');
  const theirs = await f.card(await f.dispatch('doer', shared, user(f.ids.boss)));
  assert.deepEqual(await f.said('boss', leadTask, on('dispatch_redispatch', theirs, { to: user(f.ids.doer) })), ['denied', 'not_found']);
});

void test('words from above a card\'s level, or from a local run, stay off the card', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const leadTask = await f.task(lead, 'boss');
  const id = await f.dispatch('boss', leadTask, bot(worker));
  const high = await f.task(worker, 'boss', { level: 'confidential' });
  assert.deepEqual(await f.said('boss', high, on('dispatch_return', await f.card(id), { return_code: 'other', reason: '機密內容' })), ['denied', 'level_above_card']);
  assert.deepEqual(await f.said('boss', high, on('dispatch_accept', await f.card(id))), ['allowed', undefined], 'no words: fine');
  assert.deepEqual(await f.said('boss', high, on('dispatch_submit', await f.card(id), { summary: '機密內容' })), ['denied', 'level_above_card']);
  // K-2: this run read local files; a team Agent's card and another person are not the asker's own.
  const local = await f.task(worker, 'boss', { localTouched: true });
  assert.deepEqual(await f.said('boss', local, on('dispatch_submit', await f.card(id), { summary: '本機內容' })), ['denied', 'local_only']);
  assert.equal((await f.card(id)).status, 'in_progress');
});

void test('only an Agent that dispatched work under a parent writes its rollup note', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, third] = [await f.agent('boss'), await f.agent('boss')];
  const parent = await f.item('boss');
  const leadTask = await f.task(lead, 'boss', { workItem: parent });
  const card = await f.card(await f.dispatch('boss', leadTask, user(f.ids.boss)));
  const note = (text: string, version = 1) => ({ type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: version, note: text });
  // The asker does it themselves; filing the result opens the rollup.
  for (const [step, body] of [['accept', {}], ['submit', { summary: '好了' }]] as const) {
    const answer = await f.call('boss', '/dispatch-cards/' + card.id + '/' + step, { expected_version: (await f.card(card.id)).version, ...body });
    assert.equal(answer.status, 200, answer.text);
  }
  if ((await f.card(card.id)).status === 'submitted') {
    const reviewed = await f.said('boss', leadTask, on('dispatch_review', await f.card(card.id), { decision: 'accept' }));
    if (reviewed[0] !== 'allowed') {
      const answer = await f.call('boss', '/dispatch-cards/' + card.id + '/review', { expected_version: (await f.card(card.id)).version, accept: true });
      assert.equal(answer.status, 200, answer.text);
    }
  }
  const rollup = async () => (await sql<{ note: string | null; note_by_kind: string | null; note_by_id: string | null; version: number }>`select *
    from dispatch_rollups where tenant_id = ${f.tenantId} and parent_work_item_id = ${parent}`.execute(admin)).rows[0];
  const version = (await rollup()).version;
  assert.deepEqual(await f.said('boss', await f.task(third, 'boss'), note('不是我派的', version)), ['denied', 'not_found']);
  assert.deepEqual(await f.said('boss', await f.task(lead, 'boss', { level: 'confidential' }), note('機密內容', version)), ['denied', 'level_above_card']);
  assert.deepEqual(await f.said('boss', await f.task(lead, 'boss', { localTouched: true }), note('本機內容', version)), ['denied', 'local_only']);
  assert.deepEqual(await f.said('boss', leadTask, note('三件都完成', version)), ['allowed', undefined]);
  const now = await rollup();
  assert.deepEqual([now.note, now.note_by_kind, now.note_by_id], ['三件都完成', 'agent', lead]);
});

void test('dispatch_updates carries no card above the task, none of another task, and none the asker may not read', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const low = await f.task(lead, 'boss');
  const give = async (id: string, task: string) => {
    assert.deepEqual(await f.said('boss', task, on('dispatch_return', await f.card(id), { return_code: 'other', reason: '換人' })), ['allowed', undefined]);
  };
  const above = await f.dispatch('boss', low, bot(worker), { data_level: 'confidential' });
  const workHigh = await f.task(worker, 'boss', { level: 'internal' });
  await give(above, workHigh);
  assert.deepEqual(await f.updates('boss'), [], 'above the task: not said');
  const high = await f.task(lead, 'boss', { level: 'confidential' });
  const hidden = await f.dispatch('boss', high, bot(worker));
  await give(hidden, await f.task(worker, 'boss', { level: 'confidential' }));
  await f.tier('boss', 'outer');
  assert.deepEqual(await f.updates('boss'), [], 'the asker no longer reads it');
  await f.tier('boss', 'inner');
  assert.deepEqual((await f.updates('boss')).map((update) => [update.task_id, update.card_id]), [[high, hidden]]);
  // The person's own Bridge only: another person's hears nothing.
  assert.deepEqual(await f.updates('doer'), []);
});

void test('cancelling the task stops its unfinished dispatched cards', async () => {
  const f = await fixture(['boss', 'doer']);
  const agent = await f.agent('boss');
  const task = await f.task(agent, 'boss');
  const id = await f.dispatch('boss', task, user(f.ids.doer));
  const cancelled = await f.call('boss', '/tasks/' + task + '/cancel', {});
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal((await f.card(id)).status, 'stopped');
  assert.deepEqual((await f.audits('dispatch.stopped', id)), [{ status: 'pending', upstream: true }]);
  // One already finished stays finished, and so does a card of another task.
  const [first, second] = [await f.task(agent, 'boss'), await f.task(agent, 'boss')];
  const [done, other] = [await f.dispatch('boss', first, user(f.ids.boss)), await f.dispatch('boss', second, user(f.ids.doer))];
  for (const [step, body] of [['accept', {}], ['submit', { summary: '好了' }]] as const) {
    const answer = await f.call('boss', '/dispatch-cards/' + done + '/' + step, { expected_version: (await f.card(done)).version, ...body });
    assert.equal(answer.status, 200, answer.text);
  }
  assert.equal((await f.card(done)).status, 'done');
  assert.equal((await f.call('boss', '/tasks/' + first + '/cancel', {})).status, 200);
  assert.deepEqual([(await f.card(done)).status, (await f.card(other)).status], ['done', 'pending']);
});

void test('an emergency stop stops every unfinished dispatched card, whoever asked', async () => {
  const f = await fixture(['boss', 'chief', 'doer'], { chief: 'core' });
  const id = await f.dispatch('boss', await f.task(await f.agent('boss'), 'boss'), user(f.ids.doer));
  const stopped = await f.call('chief', '/stop', { scope: 'tenant' });
  assert.equal(stopped.status, 200, stopped.text);
  assert.equal((await f.card(id)).status, 'stopped');
});

const unfinishedCards = async (f: Awaited<ReturnType<typeof fixture>>, task: string) => {
  const step = async (who: string, id: string, name: string, body: object = {}) => {
    const answer = await f.call(who, '/dispatch-cards/' + id + '/' + name, { expected_version: (await f.card(id)).version, ...body });
    assert.equal(answer.status, 200, answer.text);
  };
  const [waiting, begun] = [await f.dispatch('boss', task, user(f.ids.boss)), await f.dispatch('boss', task, user(f.ids.boss))];
  const handedIn = await f.dispatch('boss', task, user(f.ids.doer));
  await step('boss', begun, 'accept');
  await step('doer', handedIn, 'accept');
  await step('doer', handedIn, 'submit', { summary: '好了' });
  const before = await f.card(handedIn);
  assert.ok(before.submitted_at && before.auto_accept_at, 'the 72 hours run');
  return [[waiting, 'pending'], [begun, 'in_progress'], [handedIn, 'submitted']] as const;
};
/** Each is stopped, in the asker's name, with one event and one audit record, and has no deadline left. */
const allStopped = async (f: Awaited<ReturnType<typeof fixture>>, cards: readonly (readonly [string, string])[]) => {
  for (const [id, was] of cards) {
    const card = await f.card(id);
    assert.deepEqual([card.status, card.submitted_at, card.auto_accept_at], ['stopped', null, null], was);
    const events = (await sql<{ actor_kind: string; actor_id: string }>`select actor_kind, actor_id from dispatch_card_events
      where tenant_id = ${f.tenantId} and card_id = ${id} and type = 'stopped'`.execute(admin)).rows;
    assert.deepEqual(events, [{ actor_kind: 'user', actor_id: f.ids.boss }], was);
    assert.deepEqual(await f.audits('dispatch.stopped', id), [{ status: was, upstream: true }]);
  }
};

void test('cancelling the task also stops the cards its Agent gave the asker', async () => {
  const f = await fixture(['boss', 'doer']);
  const task = await f.task(await f.agent('boss'), 'boss');
  const cards = await unfinishedCards(f, task);
  const cancelled = await f.call('boss', '/tasks/' + task + '/cancel', {});
  assert.equal(cancelled.status, 200, cancelled.text);
  await allStopped(f, cards);
});

void test('an emergency stop goes through when an Agent gave the asker a card, and stops that card', async () => {
  const f = await fixture(['boss', 'chief', 'doer'], { chief: 'core' });
  const cards = await unfinishedCards(f, await f.task(await f.agent('boss'), 'boss'));
  const stopped = await f.call('chief', '/stop', { scope: 'tenant' });
  assert.equal(stopped.status, 200, stopped.text);
  await allStopped(f, cards);
});

/** One stop notice for `name`: at once, the fixed sentence only, with no word of the card or of why it stopped. */
const stopNotice = (name: string) => [name, 'done', 'now', notificationSentence('dispatch.stopped')];

void test('cancelling the task tells the person doing each card once, and not the asker who cancelled it', async () => {
  const f = await fixture(['boss', 'doer']);
  const task = await f.task(await f.agent('boss'), 'boss');
  const [theirs, own] = [await f.dispatch('boss', task, user(f.ids.doer)), await f.dispatch('boss', task, user(f.ids.boss))];
  const cancelled = await f.call('boss', '/tasks/' + task + '/cancel', {});
  assert.equal(cancelled.status, 200, cancelled.text);
  await allStopped(f, [[theirs, 'pending'], [own, 'pending']]);
  assert.deepEqual(await f.told(theirs, 'dispatch.stopped'), [stopNotice('doer')]);
  assert.deepEqual(await f.told(own, 'dispatch.stopped'), [], 'the asker stopped it themself');
});

void test('an emergency stop of one\'s own work tells the person doing each card once', async () => {
  const f = await fixture(['boss', 'doer'], { boss: 'core' });
  const task = await f.task(await f.agent('boss'), 'boss');
  const [theirs, own] = [await f.dispatch('boss', task, user(f.ids.doer)), await f.dispatch('boss', task, user(f.ids.boss))];
  const stopped = await f.call('boss', '/stop', { scope: 'mine' });
  assert.equal(stopped.status, 200, stopped.text);
  await allStopped(f, [[theirs, 'pending'], [own, 'pending']]);
  assert.deepEqual(await f.told(theirs, 'dispatch.stopped'), [stopNotice('doer')]);
  assert.deepEqual(await f.told(own, 'dispatch.stopped'), [], 'the asker stopped it themself');
});

void test('an emergency stop of the workspace tells every person doing a card once, the asker too, but not who pressed it', async () => {
  const f = await fixture(['boss', 'chief', 'doer', 'peer'], { chief: 'core' });
  const task = await f.task(await f.agent('boss'), 'boss');
  const cards = { doer: await f.dispatch('boss', task, user(f.ids.doer)), boss: await f.dispatch('boss', task, user(f.ids.boss)),
    chief: await f.dispatch('boss', task, user(f.ids.chief)) };
  const another = await f.dispatch('peer', await f.task(await f.agent('peer'), 'peer'), user(f.ids.doer));
  const stopped = await f.call('chief', '/stop', { scope: 'tenant' });
  assert.equal(stopped.status, 200, stopped.text);
  await allStopped(f, Object.values(cards).map((id) => [id, 'pending'] as const));
  assert.equal((await f.card(another)).status, 'stopped');
  assert.deepEqual(await f.told(cards.doer, 'dispatch.stopped'), [stopNotice('doer')]);
  assert.deepEqual(await f.told(cards.boss, 'dispatch.stopped'), [stopNotice('boss')], 'the asker did not press it');
  assert.deepEqual(await f.told(cards.chief, 'dispatch.stopped'), [], 'who pressed it knows');
  assert.deepEqual(await f.told(another, 'dispatch.stopped'), [stopNotice('doer')], 'each asker\'s cards');
});

void test('a stop goes through and tells no Agent, nobody who can no longer read the card, and nobody before the asker confirmed it', async () => {
  const f = await fixture(['boss', 'chief', 'doer', 'late', 'lowered', 'peer'], { chief: 'core' });
  const task = await f.task(await f.agent('boss'), 'boss');
  const [byAgent, unread, read] = [await f.dispatch('boss', task, bot(await f.agent('boss'))),
    await f.dispatch('boss', task, user(f.ids.lowered)), await f.dispatch('boss', task, user(f.ids.doer))];
  // The cards above use up the hour's cap. Should a new hour begin meanwhile, at most one more cap goes out by itself, so
  // sending that many more than `count` leaves at least `count` waiting for the asker.
  const held = async (from: string, to: string, count: number) => {
    const results = await f.send('boss', from, ...Array.from({ length: dispatchAutoCaps.perHour + count }, () => request(user(to))));
    const ids = results.flatMap((result) => result.outcome === 'needs_confirm' && result.card_id ? [result.card_id] : []);
    assert.ok(ids.length >= count, JSON.stringify(results));
    return ids.slice(0, count);
  };
  const [waiting] = await held(task, f.ids.late, 1);
  await f.tier('lowered', 'guest');
  const cancelled = await f.call('boss', '/tasks/' + task + '/cancel', {});
  assert.equal(cancelled.status, 200, cancelled.text);
  await allStopped(f, [[byAgent, 'pending'], [unread, 'pending'], [read, 'pending'], [waiting, 'needs_confirm']]);
  for (const id of [byAgent, unread, waiting]) assert.deepEqual(await f.told(id, 'dispatch.stopped'), []);
  assert.deepEqual(await f.told(read, 'dispatch.stopped'), [stopNotice('doer')], 'the others are told all the same');

  // The asker is the person doing the card and someone else stops it: `peer` takes over work of `boss` that failed in a channel.
  const made = async (who: string, path: string, body: object) => {
    const answer = await f.call(who, path, body);
    assert.equal(answer.status, 201, path + ' ' + answer.text);
    return JSON.parse(answer.text) as unknown;
  };
  const room = channelRecord.parse(await made('chief', '/channels', { name: 'stop-notice-room', visibility: 'public', data_level: 'public',
    member_ids: [f.ids.boss, f.ids.peer] })).id;
  const helper = agentDetail.parse(await made('chief', '/agents', { kind: 'team', name: '公司助理', home_channel_id: room, position: 'outer',
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '整理', skills: [], examples: [] } })).id;
  for (const who of ['boss', 'peer']) {
    const beat = await f.bridgeCall(who, '/heartbeat', { accounts: [{ engine: 'claude', account: 'company', models: ['sonnet'] }],
      running_task_ids: [] });
    assert.equal(beat.status, 200, beat.text);
  }
  await made('boss', '/channels/' + room + '/messages', { topic: '名單', body: '@[公司助理](' + helper + ') 整理名單' });
  const claimed = await f.bridgeCall('boss', '/claim', {});
  assert.equal(claimed.status, 200, claimed.text);
  const asked = claimResponse.parse(claimed.json).task?.task_id;
  assert.ok(asked, 'the asker\'s Bridge has the work');
  // Two cards that wait for the asker, who confirms one.
  const [confirmed, unconfirmed] = await held(asked, f.ids.boss, 2);
  const confirm = await f.call('boss', '/dispatch-cards/' + confirmed + '/confirm', { expected_version: (await f.card(confirmed)).version });
  assert.equal(confirm.status, 200, confirm.text);
  const failed = await f.bridgeCall('boss', '/tasks/' + asked + '/complete', { status: 'failed', text: '沒有完成', summary: '',
    engine: 'claude', account: 'company', model_used: 'sonnet' });
  assert.equal(failed.status, 204, failed.text);
  const line = (await sql<{ id: string | null }>`select result_message_id as id from agent_tasks where tenant_id = ${f.tenantId}
    and id = ${asked}`.execute(admin)).rows[0].id;
  assert.ok(line, 'the channel has a line about the failed work');
  await made('peer', '/channels/' + room + '/messages/' + line + '/take-over', {});
  await allStopped(f, [[confirmed, 'pending'], [unconfirmed, 'needs_confirm']]);
  assert.deepEqual(await f.told(confirmed, 'dispatch.stopped'), [stopNotice('boss')], 'the asker did not stop the card they confirmed');
  assert.deepEqual(await f.told(unconfirmed, 'dispatch.stopped'), [], 'the asker had not confirmed this card');
});

// ---- What a stop does to the automatic caps ----
type Company = Awaited<ReturnType<typeof fixture>>;
/** The cap a new automatic card from boss to `to` would be over now, or null. */
const capFor = async (f: Company, to: string) => (await withSession(db, { tenantId: f.tenantId, userId: f.ids.boss }, (tx) =>
  sql<{ hit: string | null }>`select br_dispatch_cap_hit(${f.tenantId}, ${f.ids.boss}, 'user', ${f.ids[to]}) as hit`.execute(tx))).rows[0].hit;
/** As the owner: `n` more of boss's automatic cards to `to`, sent at the start of today in Taipei. */
const sentEarlierToday = async (f: Company, to: string, n: number) => {
  for (let index = 0; index < n; index += 1) {
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
        origin_user_id, data_level, reason, expected_output, status, handler_ids, auto, created_at)
      values (${'dsp_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${await f.item('boss')}, 'user', ${f.ids.boss}, 'user', ${f.ids[to]},
        ${f.ids.boss}, 'internal', '早上派的', '一份摘要', 'pending', ${sql`array[${'user:' + f.ids[to]}]`}, true,
        date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei')`.execute(admin);
  }
};
const firstTaipeiHour = () => new Date(Date.now() + 8 * 3_600_000).getUTCHours() === 0;
const press = async (f: Company, who: string, path: string, body: object) => {
  const answer = await f.call(who, path, body);
  assert.equal(answer.status, 200, answer.text);
};
/** Each way the cards of a running task are stopped with it. */
const stopsWithTask: [string, (f: Company, task: string) => Promise<void>][] = [
  ['the task is cancelled', (f, task) => press(f, 'boss', '/tasks/' + task + '/cancel', {})],
  ['an emergency stop of their own work', (f) => press(f, 'boss', '/stop', { scope: 'mine' })],
  ['an emergency stop of the workspace', (f) => press(f, 'chief', '/stop', { scope: 'tenant' })],
];
/** boss's Agent sends doer all the hour allows and one more, which waits for boss. */
const fullHour = async () => {
  await clearOfTheHour();
  const f = await fixture(['boss', 'chief', 'doer', 'other'], { boss: 'core', chief: 'core' });
  const task = await f.task(await f.agent('boss'), 'boss');
  const results = await f.send('boss', task, ...Array.from({ length: dispatchAutoCaps.perHour + 1 }, () => request(user(f.ids.doer))));
  assert.deepEqual(results.map((result) => result.outcome), ['created', 'created', 'created', 'needs_confirm']);
  const ids = results.map((result) => result.card_id ?? '');
  return { f, task, sent: ids.slice(0, -1), waiting: ids[ids.length - 1] };
};

void test('a card stopped while it waited for the asker takes no slot, whichever stop ended it', async () => {
  const afterItsTask: typeof stopsWithTask[number] = ['an emergency stop after the task ended', async (f, task) => {
    await sql`update agent_tasks set status = 'succeeded', finished_at = now() where id = ${task}`.execute(admin);
    await press(f, 'boss', '/stop', { scope: 'mine' });
  }];
  for (const [way, stop] of [...stopsWithTask, afterItsTask]) {
    const { f, task, sent, waiting } = await fullHour();
    await stop(f, task);
    assert.equal((await f.card(waiting)).status, 'stopped', way);
    // One of the three was sent yesterday: two count today, for the hour and for doer.
    await sql`update dispatch_cards set created_at = created_at - interval '1 day' where tenant_id = ${f.tenantId}
      and id = ${sent[0]}`.execute(admin);
    assert.deepEqual([await capFor(f, 'other'), await capFor(f, 'doer')], [null, null], way);
    const next = await f.task(await f.agent('boss'), 'boss');
    const again = await f.send('boss', next, request(user(f.ids.doer)), request(user(f.ids.doer)));
    assert.deepEqual(again.map((result) => result.outcome), ['created', 'needs_confirm'], way);
    // Three sent today and six more: nine of ten.
    await sentEarlierToday(f, 'chief', 6);
    assert.equal(await capFor(f, 'other'), 'hour', way);
    await sentEarlierToday(f, 'chief', 1);
    assert.equal(await capFor(f, 'other'), 'day', way);
  }
});

void test('an automatic card sent without waiting and then stopped keeps its slot, whichever stop ended it', async () => {
  for (const [way, stop] of stopsWithTask) {
    const { f, task, sent } = await fullHour();
    await stop(f, task);
    for (const id of sent) assert.equal((await f.card(id)).status, 'stopped', way);
    const [again] = await f.send('boss', await f.task(await f.agent('boss'), 'boss'), request(user(f.ids.other)));
    assert.equal(again.outcome, 'needs_confirm', way);
    assert.equal(await capFor(f, 'other'), 'hour', way);
    // The same three, sent at the start of the day.
    await sql`update dispatch_cards set created_at = date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei'
      where tenant_id = ${f.tenantId} and id = any(${sent}::text[])`.execute(admin);
    assert.equal(await capFor(f, 'doer'), firstTaipeiHour() ? 'hour' : 'assignee', way);
    await sentEarlierToday(f, 'chief', 7);
    assert.equal(await capFor(f, 'other'), 'day', way);
  }
});

void test('an Agent that leaves its review to the asker tells the asker once, at once, and the 72 hours run on', async () => {
  const f = await fixture(['boss', 'doer']);
  const lead = await f.agent('boss');
  const task = await f.task(lead, 'boss');
  const id = await f.dispatch('boss', task, user(f.ids.doer));
  for (const [step, body] of [['accept', {}], ['submit', { summary: '好了' }]] as const) {
    const answer = await f.call('doer', '/dispatch-cards/' + id + '/' + step, { expected_version: (await f.card(id)).version, ...body });
    assert.equal(answer.status, 200, answer.text);
  }
  const submitted = await f.card(id);
  assert.deepEqual([submitted.reviewer_kind, submitted.reviewer_id], ['agent', lead]);
  assert.ok(submitted.auto_accept_at, 'the 72 hours run');
  assert.deepEqual(await f.told(id, 'dispatch.submitted'), [], 'the Agent reviews: no person to tell');
  const handOver = on('dispatch_review', submitted, { decision: 'ask_origin' });
  assert.deepEqual(await f.said('boss', task, handOver), ['allowed', undefined]);
  const once = [['boss', 'needs_person', 'now', notificationSentence('dispatch.submitted')]];
  assert.deepEqual(await f.told(id, 'dispatch.submitted'), once);
  // The same request again, and a new one at the card's version now: neither hands it over a second time.
  for (const again of [handOver, on('dispatch_review', await f.card(id), { decision: 'ask_origin' })]) {
    assert.equal((await f.said('boss', task, again))[0], 'denied');
  }
  assert.deepEqual(await f.told(id, 'dispatch.submitted'), once);
  const left = await f.card(id);
  assert.deepEqual([left.reviewer_kind, left.reviewer_id, left.auto_accept_at], ['user', f.ids.boss, submitted.auto_accept_at]);
});

void test('an update of a task that ended is not given to the Agent\'s other task, nor marked as told', async () => {
  const f = await fixture(['boss', 'doer']);
  const [lead, worker] = [await f.agent('boss'), await f.agent('boss')];
  const [ended, running] = [await f.task(lead, 'boss'), await f.task(lead, 'boss')];
  const id = await f.dispatch('boss', ended, bot(worker));
  await sql`update agent_tasks set status = 'succeeded', finished_at = now() where id = ${ended}`.execute(admin);
  assert.deepEqual(await f.said('boss', await f.task(worker, 'boss'), on('dispatch_return', await f.card(id), { return_code: 'other', reason: '換人' })),
    ['allowed', undefined]);
  assert.deepEqual(await f.updates('boss'), []);
  const told = await sql`select 1 from task_events where tenant_id = ${f.tenantId} and type = 'dispatch_update'
    and task_id in (${ended}, ${running})`.execute(admin);
  assert.equal(told.rows.length, 0, 'not told is not marked as told');
  assert.equal((await f.card(id)).status, 'returned', 'the card itself says what happened');
});

void test("an Agent asked by someone other than its owner does not act as a card's executor", async () => {
  const f = await fixture(['boss', 'lead']);
  // lead's team Agent carries out boss's card; boss asks it, so its executor's events would be written by boss (143: its owner's).
  const team = await f.agent('lead');
  const id = 'dsp_' + randomUUID().slice(0, 12);
  await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
      origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${id}, ${f.tenantId}, ${await f.item('boss')}, 'user', ${f.ids.boss}, 'agent', ${team}, ${f.ids.boss}, 'internal',
      '請幫忙整理', '一份摘要', 'pending', ${sql`array[${'agent:' + team}]`}, false)`.execute(admin);
  const before = await f.card(id);
  const asked = await f.task(team, 'boss');
  assert.deepEqual(await f.said('boss', asked, on('dispatch_accept', before)), ['denied', 'not_allowed']);
  assert.deepEqual(await f.said('boss', asked, { ...on('dispatch_accept', before), expected_version: before.version + 1 }),
    ['denied', 'not_allowed']);
  const steps = [
    on('dispatch_return', before, { return_code: 'other', reason: '換人' }),
    on('dispatch_transfer', before, { to: user(f.ids.lead), reason: '他比較熟' }),
    on('dispatch_submit', before, { summary: '做好了' }),
  ];
  for (const step of steps) {
    assert.deepEqual(await f.said('boss', asked, { ...step, expected_version: before.version + 1 }), ['denied', 'not_allowed'], step.type);
  }
  assert.deepEqual([(await f.card(id)).status, (await f.card(id)).version], ['pending', before.version]);
});

void test('a dispatch event the database refuses is answered not_allowed, not a failed batch', async () => {
  const f = await fixture(['boss', 'doer', 'third']);
  // boss's Agent dispatches doer's work inside doer's task; 143 lets it redispatch only while that task runs.
  const lead = await f.agent('boss');
  const first = await f.task(lead, 'doer');
  const [sentId, keptId] = [await f.dispatch('doer', first, user(f.ids.boss)), await f.dispatch('doer', first, user(f.ids.boss))];
  // Only a returned card is sent on: boss hands both back.
  for (const id of [sentId, keptId]) {
    const back = await f.call('boss', '/dispatch-cards/' + id + '/return', { expected_version: (await f.card(id)).version, return_code: 'other', reason: '換人' });
    assert.equal(back.status, 200, back.text);
  }
  const [sent, kept] = [await f.card(sentId), await f.card(keptId)];
  assert.deepEqual(await f.said('doer', first, on('dispatch_redispatch', sent, { to: user(f.ids.third) })), ['allowed', undefined]);
  await sql`update agent_tasks set status = 'succeeded' where tenant_id = ${f.tenantId} and id = ${first}`.execute(admin);
  // The API still sees the dispatching Agent of doer's card; the database does not, once that task ended.
  const later = await f.task(lead, 'doer');
  assert.deepEqual(await f.said('doer', later, on('dispatch_redispatch', kept, { to: user(f.ids.third) })), ['denied', 'not_allowed']);
  const after = await f.card(kept.id);
  assert.deepEqual([after.status, after.assignee_id, after.version], ['returned', kept.assignee_id, kept.version]);
});
