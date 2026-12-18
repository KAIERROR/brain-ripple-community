import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { eventsResponse } from '@brain-ripple/contracts/bridge';
import { taskRemovedCardsNotice, taskRemovedHandoffSentNotice, taskRemovedLabel } from '@brain-ripple/contracts/dm';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { DispatchTasks } from '../src/dispatch-tasks.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { outputRemovedNotice } from '../src/task-removal.ts';
import { TestAuthzSync } from './fga-test.ts';
import { clearAlreadyRemoved, removeAsBefore, rolledBack, tablesWith as scan } from './removed-text.ts';

const { core } = defaultTierLabels;

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz(),
  () => undefined);
const pepper = 'test-pepper-' + randomUUID();
const tenantOf = new Map<string, string>();
const access = new AgentAccess(sync);
const orchestrator = new Orchestrator(db, audit, access, {});
const tasks = new DispatchTasks(db, audit, { sync, access, orchestrator }, { log: () => undefined });
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, agentAccess: access, orchestrator, bridgeTokenPepper: pepper, claimWaitMs: 0 });
after(async () => {
  await db.destroy();
  await admin.destroy();
});

interface Card {
  id: string; status: string; version: number; work_item_id: string; reason: string; expected_output: string; updated_at: Date;
}
type Db = typeof admin | DbTransaction;

/** A fake text that is easy to find again and belongs to one test. */
const fake = (label: string) => 'FAKE-PII-' + label + '-' + randomUUID().slice(0, 8);
const user = (id: string) => ({ kind: 'user', id });
const bot = (id: string) => ({ kind: 'agent', id });
const on = (type: string, card: Card, extra: object = {}) => ({ type, card_id: card.id, expected_version: card.version, ...extra });
/** What an Agent wrote on a card it sends out. */
const words = (label: string) => ({ title: fake(label + '-title'), reason: fake(label + '-reason'), expected_output: fake(label + '-output') });

/** A workspace of fake people: `core` removes, `boss` asks (their Agents dispatch and work), `doer` is a colleague. */
async function fixture() {
  const names = ['core', 'boss', 'doer'] as const;
  type Name = typeof names[number];
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_cardtext_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_cardtext_' + name + '_' + suffix])) as Record<Name, string>;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'dispatch text fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'dispatch text fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      const tier: Tier = name === 'core' ? 'core' : 'inner';
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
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
  /** A team Agent of `boss`. */
  const agent = async (runtime: 'bridge' | 'cloud' = 'bridge') => {
    const id = 'agt_' + randomUUID();
    const channel = 'chn_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids.boss})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, 'team', ${'派工 ' + id.slice(4, 12)}, ${ids.boss}, 'test', ${runtime}, '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'inner')`.execute(admin);
    await push({ type: 'agent', id });
    return id;
  };
  const item = async (title = '上層工作') => {
    const id = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${id}, ${tenantId}, ${title}, '', ${ids.boss}, 'open', ${ids.boss}, 'internal')`.execute(admin);
    return id;
  };
  const bridgeId = 'brg_' + randomUUID().slice(0, 12);
  const token = createHash('sha256').update(bridgeId).digest('base64url');
  await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
    values (${bridgeId}, ${tenantId}, ${ids.boss}, 'test', ${bridgeTokenHash(pepper, token)}, now())`.execute(admin);
  /** A running task of `agentId` that `boss` asked, on the Bridge of `boss`. */
  const task = async (agentId: string, workItem?: string) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids.boss}, ${agentId}, 1, ${JSON.stringify({
        version: 1, id: 'hnd_' + id.slice(4), tenant_id: tenantId, origin_user_id: ids.boss,
        chain: [{ kind: 'user', id: ids.boss }, { kind: 'agent', id: agentId }], hop: 1, to_agent_id: agentId, action_level: 'A1',
        data_level: 'internal', task: { title: '派工測試', instructions: '派工測試', expected_output: '' },
        context: { message_ids: [], source_ids: [], ...(workItem && { work_item_id: workItem }) },
        entry: { kind: 'agent_dm', agent_id: agentId }, parent_task_id: null, request_id: 'req_' + id.slice(4),
        created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
        claimed_by_bridge)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids.boss}, 'running', 'bridge', 'internal',
        ${'req_' + id.slice(4)}, ${bridgeId})`.execute(admin);
    return id;
  };
  const bridgeCall = async (path: string, body: object) => {
    const response = await app.request('/api/bridge' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
  };
  /** One event of a running task, which must go through; the id of the card it made, if any. */
  const act = async (taskId: string, event: object) => {
    const answer = await bridgeCall('/tasks/' + taskId + '/events', { events: [event] });
    assert.equal(answer.status, 200, answer.text);
    const [result] = eventsResponse.parse(answer.json).results;
    assert.ok(result.outcome === 'allowed' || result.outcome === 'created', result.outcome + ' ' + String(result.reason));
    return result.card_id ?? '';
  };
  const dispatch = (taskId: string, to: { kind: string; id: string }, text: ReturnType<typeof words>) =>
    act(taskId, { type: 'dispatch_request', to, ...text });
  /** The Bridge reports the end of a task. */
  const finish = async (taskId: string, text = '結束') => {
    const answer = await bridgeCall('/tasks/' + taskId + '/complete',
      { status: 'succeeded', text, summary: text, engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(answer.status, 204, answer.text);
  };
  /** The tasks a card opened, oldest first. */
  const cardTasks = async (id: string) => (await sql<{ id: string; status: string; title: string; expected: string }>`select t.id, t.status,
      h.body->'task'->>'title' as title, h.body->'task'->>'expected_output' as expected
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${tenantId} and t.dispatch_card_id = ${id} order by t.created_at, t.id`.execute(admin)).rows;
  /** The Bridge runs the last task of the card; its id. */
  const start = async (id: string) => {
    const { id: work } = (await cardTasks(id)).at(-1) ?? { id: '' };
    await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId} where id = ${work}`.execute(admin);
    return work;
  };
  const card = async (id: string) =>
    (await sql<Card>`select * from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const titleOf = async (id: string) => (await sql<{ title: string }>`select w.title from dispatch_cards c
    join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id where c.tenant_id = ${tenantId} and c.id = ${id}`.execute(admin)).rows[0].title;
  /** The notes on a card, oldest first: what happened, by what kind of actor, the words. */
  const notes = async (id: string) => (await sql<{ type: string; actor_kind: string; note: string }>`select type, actor_kind, note
    from dispatch_card_events where tenant_id = ${tenantId} and card_id = ${id} and note is not null
    order by occurred_at, id`.execute(admin)).rows.map((row) => [row.type, row.actor_kind, row.note]);
  const told = async () => (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
    and owner_id = ${ids.boss} and body like '派工卡%' order by created_at, id`.execute(admin)).rows.map((row) => row.body);
  const audits = async (action: string, objectId: string) => (await sql<{ metadata: Record<string, unknown> }>`select metadata
    from audit_records where tenant_id = ${tenantId} and action = ${action} and object_id = ${objectId} order by seq`.execute(admin))
    .rows.map((row) => row.metadata);
  const call = async (who: Name, method: 'GET' | 'POST' | 'PUT', path: string, body?: object) => {
    const response = await app.request('/api' + path, { method,
      headers: { cookie: ids[who], 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.equal(response.status, 200, method + ' ' + path + ' ' + text);
    return text;
  };
  /** One step of `who` on a card, on the card as it is now. */
  const step = async (who: Name, id: string, path: string, body: object = {}) =>
    call(who, 'POST', '/dispatch-cards/' + id + '/' + path, { expected_version: (await card(id)).version, ...body });
  /** A core member removes the output of a finished task. */
  const remove = (taskId: string) => call('core', 'POST', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  /** Everything `boss` reads about these cards and their work, as one string. */
  const read = async (cards: string[], more: string[] = []) => {
    const pages = [];
    for (const path of ['/dispatch-cards?box=mine', '/dispatch-cards?box=waiting', '/dispatch-cards?box=sent', '/work-items', '/tasks',
      '/staff/messages', ...cards.map((id) => '/dispatch-cards/' + id), ...more]) pages.push(await call('boss', 'GET', path));
    return pages.join('\n');
  };
  const tablesWith = (text: string, from: Db = admin) => scan(from, tenantId, text);
  /** None of these texts is left, in the database or in what `boss` reads. */
  const gone = async (texts: string[], cards: string[], more: string[] = []) => {
    const pages = await read(cards, more);
    for (const text of texts) {
      assert.deepEqual(await tablesWith(text), [], text);
      assert.ok(!pages.includes(text), text + ' is still read');
    }
  };
  return { tenantId, ids, agent, item, task, act, dispatch, finish, cardTasks, start, card, titleOf, notes, told, audits, call, step, remove,
    read, tablesWith, gone, settle: (id: string) => tasks.settle({ tenantId, userId: ids.boss }, id) };
}

const label = taskRemovedLabel;

void test('removing the output of the task that sent a card out clears its title, reason and expected output everywhere', async () => {
  const f = await fixture();
  const from = await f.task(await f.agent());
  const [text, waiting] = [words('sent'), words('waiting')];
  const id = await f.dispatch(from, bot(await f.agent()), text);
  // A demo Agent gets no task: the asker is told so, with the title of the card.
  const unstarted = await f.dispatch(from, bot(await f.agent('cloud')), waiting);
  await f.settle(unstarted);
  // The other one ended without handing in: told again, with the title.
  const work = await f.start(id);
  await f.finish(work);
  await f.settle(id);
  await f.finish(from);
  const notices = await f.told();
  assert.equal(notices.length, 2);
  for (const one of [text.title, waiting.title]) assert.ok(notices.some((body) => body.includes('「' + one + '」')), one);
  const had = await f.tablesWith(text.title);
  for (const name of ['handoffs', 'staff_messages', 'work_items']) assert.ok(had.includes(name), name + ' has the title first');
  const pages = await f.read([id, unstarted], ['/tasks/' + work]);
  for (const one of Object.values(text)) assert.ok(pages.includes(one), one + ' is read first');
  const before = [await f.card(id), await f.card(unstarted)];

  await f.remove(from);
  await f.gone([...Object.values(text), ...Object.values(waiting)], [id, unstarted], ['/tasks/' + work]);
  // Only the words: who decided, the status, the times and the version stay. An open card is not cancelled.
  assert.deepEqual([await f.card(id), await f.card(unstarted)], before.map((card) => ({ ...card, reason: label, expected_output: label })));
  assert.deepEqual([before[0].status, await f.titleOf(id), await f.titleOf(unstarted)], ['pending', label, label]);
  assert.deepEqual((await f.cardTasks(id)).map((task) => [task.id, task.status, task.title, task.expected]), [[work, 'succeeded', label, label]]);
  // The rest of each notice stays.
  assert.deepEqual(await f.told(), notices.map((body) => body.replace(text.title, label).replace(waiting.title, label)));
  const last = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId} and owner_id = ${f.ids.boss}
    and task_id = ${from} order by created_at desc, id desc limit 1`.execute(admin)).rows[0].body;
  assert.equal(last, outputRemovedNotice('personal_data', core) + taskRemovedCardsNotice(core));
  const [record] = await f.audits('task.output_removed', from);
  assert.deepEqual([record.card_count, record.handoff_count, record.sent_to_open_task], [2, 1, false]);
  assert.ok(!JSON.stringify(record).includes('FAKE-PII'));
});

void test('a card whose work is still running is cleared too, and the asker is told that it was sent already', async () => {
  const f = await fixture();
  const from = await f.task(await f.agent());
  const text = words('running');
  const id = await f.dispatch(from, bot(await f.agent()), text);
  const work = await f.start(id);
  await sql`update agent_tasks set first_claimed_at = now() where id = ${work}`.execute(admin);
  await f.finish(from);
  await f.remove(from);
  await f.gone(Object.values(text), [id], ['/tasks/' + work]);
  assert.deepEqual([(await f.card(id)).status, (await f.cardTasks(id)).map((task) => task.status)], ['pending', ['running']]);
  const last = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId} and owner_id = ${f.ids.boss}
    and task_id = ${from} order by created_at desc, id desc limit 1`.execute(admin)).rows[0].body;
  assert.equal(last, outputRemovedNotice('personal_data', core) + taskRemovedCardsNotice(core) + taskRemovedHandoffSentNotice(core));
  // What comes after has the label, not the old title.
  await f.finish(work);
  await f.settle(id);
  assert.ok((await f.told()).at(-1)?.startsWith('派工卡「' + label + '」'));
});

void test('what a person wrote, what another Agent wrote and other cards stay', async () => {
  const f = await fixture();
  const [lead, worker] = [await f.agent(), await f.agent()];
  const [from, other] = [await f.task(lead), await f.task(lead)];
  const text = words('cleared');
  const [agentNote, personNote, redoNote] = [fake('agent-note'), fake('person-note'), fake('redo-note')];
  const id = await f.dispatch(from, bot(worker), text);
  await f.act(await f.start(id), on('dispatch_return', await f.card(id), { return_code: 'unclear', reason: agentNote }));
  await f.act(from, on('dispatch_redispatch', await f.card(id), { to: user(f.ids.doer) }));
  await f.step('doer', id, 'return', { return_code: 'no_time', reason: personNote });
  // The same Agent's card from another task, with its note on it.
  const theirs = words('other');
  const second = await f.dispatch(other, bot(worker), theirs);
  const secondWork = await f.start(second);
  await f.act(secondWork, on('dispatch_accept', await f.card(second)));
  await f.act(secondWork, on('dispatch_submit', await f.card(second), { summary: '做好了' }));
  await f.act(other, on('dispatch_review', await f.card(second), { decision: 'redo', note: redoNote }));
  const untouched = [await f.card(second), await f.notes(second)];

  await f.finish(from);
  await f.remove(from);
  await f.gone(Object.values(text), [id]);
  assert.deepEqual(await f.notes(id), [['returned', 'agent', agentNote], ['returned', 'user', personNote]]);
  const pages = await f.read([id, second]);
  for (const one of [agentNote, personNote, redoNote, ...Object.values(theirs)]) assert.ok(pages.includes(one), one + ' stays');
  assert.deepEqual([await f.card(second), await f.notes(second)], untouched);
  assert.equal(await f.titleOf(second), theirs.title);
});

void test('a card a person sent out keeps its title, reason and expected output when its work is removed', async () => {
  const f = await fixture();
  const worker = await f.agent();
  const text = words('by-person');
  const id = 'dsp_' + randomUUID().slice(0, 12);
  await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
      origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${id}, ${f.tenantId}, ${await f.item(text.title)}, 'user', ${f.ids.boss}, 'agent', ${worker}, ${f.ids.boss}, 'internal',
      ${text.reason}, ${text.expected_output}, 'pending', ${sql`array[${'agent:' + worker}]`}, false)`.execute(admin);
  await f.settle(id);
  const work = await f.start(id);
  const summary = fake('handed-in');
  await f.act(work, on('dispatch_accept', await f.card(id)));
  await f.act(work, on('dispatch_submit', await f.card(id), { summary }));
  await f.finish(work);
  assert.ok((await f.tablesWith(summary)).includes('dispatch_card_events'));

  await f.remove(work);
  await f.gone([summary], [id], ['/tasks/' + work]);
  const card = await f.card(id);
  assert.deepEqual([await f.titleOf(id), card.reason, card.expected_output, card.status],
    [text.title, text.reason, text.expected_output, 'submitted']);
  assert.deepEqual(await f.notes(id), [['submitted', 'agent', label]]);
  const last = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId} and owner_id = ${f.ids.boss}
    and task_id = ${work} order by created_at desc, id desc limit 1`.execute(admin)).rows[0].body;
  assert.equal(last, outputRemovedNotice('personal_data', core), 'it sent no card out');
});

void test('notes an Agent wrote on cards go with its task: work handed in, sent back, returned, a transfer', async () => {
  const f = await fixture();
  const [from, worker] = [await f.task(await f.agent()), await f.agent()];
  // One task of the worker writes on three cards that are not its own: only its events say which.
  const writer = await f.task(worker);
  const [first, again, sentBack, returned, moved] = [fake('first'), fake('again'), fake('sent-back'), fake('returned'), fake('moved')];
  const [reviewed, back, transfer] = [await f.dispatch(from, bot(worker), words('reviewed')), await f.dispatch(from, bot(worker), words('back')),
    await f.dispatch(from, bot(worker), words('transfer'))];
  await f.act(writer, on('dispatch_accept', await f.card(reviewed)));
  await f.act(writer, on('dispatch_submit', await f.card(reviewed), { summary: first }));
  await f.act(from, on('dispatch_review', await f.card(reviewed), { decision: 'redo', note: sentBack }));
  // Handed in again by another run of the same Agent: nothing tells the two apart, so both go.
  await f.act(await f.task(worker), on('dispatch_submit', await f.card(reviewed), { summary: again }));
  await f.act(writer, on('dispatch_return', await f.card(back), { return_code: 'other', reason: returned }));
  await f.act(writer, on('dispatch_transfer', await f.card(transfer), { to: user(f.ids.doer), reason: moved }));
  const held = await f.tablesWith(moved);
  assert.ok(held.includes('dispatch_card_events') && held.includes('dispatch_transfer_requests'), held.join());
  const cards = [reviewed, back, transfer];
  const before = await Promise.all(cards.map((id) => f.card(id)));

  await f.finish(writer);
  await f.remove(writer);
  await f.gone([first, returned, moved], cards);
  assert.deepEqual(await f.tablesWith(again), ['task_events'], 'only the other run still has its own words');
  assert.deepEqual(await Promise.all(cards.map((id) => f.card(id))), before, 'the cards themselves stay as they are');
  assert.deepEqual([await f.notes(reviewed), await f.notes(back), await f.notes(transfer)], [
    [['submitted', 'agent', label], ['redo', 'agent', sentBack], ['submitted', 'agent', label]],
    [['returned', 'agent', label]], [['transfer_requested', 'agent', label]]]);
  const asked = (await sql<{ reason: string; status: string }>`select reason, status from dispatch_transfer_requests
    where tenant_id = ${f.tenantId} and card_id = ${transfer}`.execute(admin)).rows;
  assert.deepEqual(asked, [{ reason: label, status: 'pending' }], 'the question still waits');

  // The reason the work was sent back is the dispatching Agent's, and goes with that one's task.
  await f.finish(from);
  await f.remove(from);
  await f.gone([sentBack], cards);
});

void test('the copy of accepted work goes with it, unless a person handed in last', async () => {
  const f = await fixture();
  const [from, worker] = [await f.task(await f.agent()), await f.agent()];
  const writer = await f.task(worker);
  const [byAgent, early, byPerson] = [fake('agent-result'), fake('early'), fake('person-result')];
  const id = await f.dispatch(from, bot(worker), words('accepted'));
  await f.act(writer, on('dispatch_accept', await f.card(id)));
  await f.act(writer, on('dispatch_submit', await f.card(id), { summary: byAgent }));
  await f.act(from, on('dispatch_review', await f.card(id), { decision: 'accept' }));
  // Here the Agent's work was sent back, and the asker did it themselves.
  const taken = await f.dispatch(from, bot(worker), words('taken'));
  await f.act(writer, on('dispatch_accept', await f.card(taken)));
  await f.act(writer, on('dispatch_submit', await f.card(taken), { summary: early }));
  await f.act(from, on('dispatch_review', await f.card(taken), { decision: 'redo', note: '再改' }));
  await f.act(writer, on('dispatch_return', await f.card(taken), { return_code: 'other', reason: '換人' }));
  await f.act(from, on('dispatch_redispatch', await f.card(taken), { to: user(f.ids.boss) }));
  await f.step('boss', taken, 'accept');
  await f.step('boss', taken, 'submit', { summary: byPerson });
  const results = async () => (await sql<{ card_id: string; summary: string }>`select * from dispatch_results
    where tenant_id = ${f.tenantId} order by accepted_at, id`.execute(admin)).rows;
  const before = await results();
  assert.deepEqual(before.map((row) => [row.card_id, row.summary]), [[id, byAgent], [taken, byPerson]]);
  const paths = ['/dispatch-cards/' + id + '/result', '/dispatch-cards/' + taken + '/result'];
  assert.ok((await f.read([], paths)).includes(byAgent));

  await f.finish(writer);
  await f.remove(writer);
  await f.gone([byAgent, early], [id, taken], paths);
  assert.deepEqual(await results(), [{ ...before[0], summary: label }, before[1]]);
  assert.ok((await f.read([], paths)).includes(byPerson));
  assert.ok((await f.notes(taken)).some(([type, kind, note]) => type === 'self_completed' && kind === 'user' && note === byPerson));
});

void test('a note an Agent wrote on a parent work item goes with its task; one a person wrote over it stays', async () => {
  const f = await fixture();
  const [lead, worker] = [await f.agent(), await f.agent()];
  const note = async (of: 'agent' | 'user', parent: string, taskId: string, text: string) => {
    const { version } = (await sql<{ version: number }>`select version from dispatch_rollups where tenant_id = ${f.tenantId}
      and parent_work_item_id = ${parent}`.execute(admin)).rows[0];
    if (of === 'agent') await f.act(taskId, { type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: version, note: text });
    else await f.call('boss', 'PUT', '/work-items/' + parent + '/rollup/note', { expected_version: version, note: text });
  };
  const parents: string[] = [];
  const froms: string[] = [];
  for (const name of ['first', 'second']) {
    const parent = await f.item();
    const from = await f.task(lead, parent);
    const id = await f.dispatch(from, bot(worker), words(name));
    const work = await f.start(id);
    await f.act(work, on('dispatch_accept', await f.card(id)));
    await f.act(work, on('dispatch_submit', await f.card(id), { summary: '做好了' }));
    await f.act(from, on('dispatch_review', await f.card(id), { decision: 'accept' }));
    parents.push(parent);
    froms.push(from);
  }
  const [agents, persons] = [fake('agent-note'), fake('person-note')];
  await note('agent', parents[0], froms[0], agents);
  await note('agent', parents[1], froms[1], '三件都完成');
  await note('user', parents[1], froms[1], persons);
  const paths = parents.map((id) => '/work-items/' + id + '/rollup');
  assert.ok((await f.read([], paths)).includes(agents));
  for (const from of froms) {
    await f.finish(from);
    await f.remove(from);
  }
  await f.gone([agents], [], paths);
  const rows = (await sql<{ note: string; note_by_kind: string }>`select note, note_by_kind from dispatch_rollups
    where tenant_id = ${f.tenantId} order by created_at, id`.execute(admin)).rows;
  assert.deepEqual(rows.map((row) => [row.note, row.note_by_kind]), [[label, 'agent'], [persons, 'user']]);
  assert.ok((await f.read([], paths)).includes(persons));
});

void test('an accepted result changes for nobody but the removal, not even for the owner of the table', async () => {
  const f = await fixture();
  const [from, worker] = [await f.task(await f.agent()), await f.agent()];
  const id = await f.dispatch(from, bot(worker), words('frozen'));
  const work = await f.start(id);
  await f.act(work, on('dispatch_accept', await f.card(id)));
  await f.act(work, on('dispatch_submit', await f.card(id), { summary: fake('kept') }));
  await f.act(from, on('dispatch_review', await f.card(id), { decision: 'accept' }));
  const row = async () => (await sql`select * from dispatch_results where tenant_id = ${f.tenantId} and card_id = ${id}`.execute(admin)).rows;
  const before = await row();
  assert.equal(before.length, 1);
  const declare = `DECLARE v_label text := '${label}'; p_tenant text := '${f.tenantId}'; v_accepted text[] := ARRAY['${id}'];`;
  const update = 'UPDATE dispatch_results SET summary = v_label WHERE tenant_id = p_tenant AND card_id = ANY (v_accepted)';
  const frame = '"\nPL/pgSQL function br_clear_task_copies(text,text,jsonb) line 1 at SQL statement';
  const tries: Record<string, string[]> = {
    'the label, by hand': [`update dispatch_results set summary = '${label}' where card_id = '${id}'`],
    'the same statement, from somewhere else': [`DO $x$ ${declare} BEGIN ${update}; END $x$`],
    'a comment that looks like the call stack': [`DO $x$ ${declare} BEGIN ${update.replace('UPDATE ', 'UPDATE /*' + frame + '*/ ')}; END $x$`],
    'the statement with such a comment after it': [`DO $x$ ${declare} BEGIN ${update} /*${frame}*/; END $x$`],
    'a function of the same name in another schema': [`CREATE FUNCTION pg_temp.br_clear_task_copies(a text, b text, c jsonb) RETURNS void
      LANGUAGE plpgsql AS $x$ ${declare} BEGIN ${update}; END $x$`, `select pg_temp.br_clear_task_copies('', '', '{}')`],
    'the helper, for a task that still has its output': [`select br_clear_task_copies('${f.tenantId}', '${work}',
      '{"cards": ["${id}"], "sent_out": [], "rollups": [], "tasks": []}')`],
    'another column': [`update dispatch_results set accepted_by_id = 'x' where card_id = '${id}'`],
    'delete': [`delete from dispatch_results where card_id = '${id}'`],
    'truncate': ['truncate dispatch_results'],
  };
  for (const [name, statements] of Object.entries(tries)) {
    await assert.rejects(admin.transaction().execute(async (tx) => {
      for (const statement of statements) await sql.raw(statement).execute(tx);
    }), { code: '42501' }, name);
  }
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.boss }, (tx) =>
    sql`update dispatch_results set summary = ${label} where card_id = ${id}`.execute(tx)), { code: '42501' });
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.core }, (tx) =>
    sql`select br_clear_task_copies(${f.tenantId}, ${work}, '{}'::jsonb)`.execute(tx)), { code: '42501' });
  assert.deepEqual(await row(), before);
});

void test('outputs removed before this was added are cleared by the migration, and a second run changes nothing', async () => {
  const f = await fixture();
  const [from, worker] = [await f.task(await f.agent()), await f.agent()];
  const text = words('old');
  const [summary, theirs] = [fake('old-summary'), words('not-removed')];
  const id = await f.dispatch(from, bot(worker), text);
  const work = await f.start(id);
  await f.act(work, on('dispatch_accept', await f.card(id)));
  await f.act(work, on('dispatch_submit', await f.card(id), { summary }));
  await f.act(from, on('dispatch_review', await f.card(id), { decision: 'accept' }));
  // A run that wrote on a card that is not its own: the old removal cleared the events that said which.
  const writer = await f.task(worker);
  const returned = fake('old-return');
  const other = await f.dispatch(await f.task(await f.agent()), bot(worker), theirs);
  await f.act(writer, on('dispatch_return', await f.card(other), { return_code: 'other', reason: returned }));
  const old = [from, work, writer];
  for (const task of old) await f.finish(task);
  const texts = [...Object.values(text), summary, returned];
  await rolledBack(admin, async (tx) => {
    for (const task of old) await removeAsBefore(tx, { tenantId: f.tenantId, userId: f.ids.core }, task);
    for (const one of texts) assert.notDeepEqual(await f.tablesWith(one, tx), [], one + ' was left');
    const rows = async () => (await sql<{ rows: unknown }>`select jsonb_build_array(
        (select jsonb_agg(to_jsonb(c) order by c.id) from dispatch_cards c where c.tenant_id = ${f.tenantId}),
        (select jsonb_agg(to_jsonb(e) order by e.id) from dispatch_card_events e where e.tenant_id = ${f.tenantId}),
        (select jsonb_agg(to_jsonb(r) order by r.id) from dispatch_results r where r.tenant_id = ${f.tenantId}),
        (select jsonb_agg(to_jsonb(w) order by w.id) from work_items w where w.tenant_id = ${f.tenantId}),
        (select jsonb_agg(to_jsonb(h) order by h.id) from handoffs h where h.tenant_id = ${f.tenantId}),
        (select jsonb_agg(to_jsonb(m) order by m.id) from staff_messages m where m.tenant_id = ${f.tenantId})) as rows`.execute(tx)).rows[0].rows;
    await clearAlreadyRemoved(tx);
    for (const one of texts) assert.deepEqual(await f.tablesWith(one, tx), [], one);
    for (const one of Object.values(theirs)) assert.notDeepEqual(await f.tablesWith(one, tx), [], one + ' stays');
    const cleared = await rows();
    await clearAlreadyRemoved(tx);
    assert.deepEqual(await rows(), cleared);
  });
});

void test('what a removal does not clear: the results of work the card opened, and words a person copied', async () => {
  const f = await fixture();
  const [from, worker] = [await f.task(await f.agent()), await f.agent()];
  const id = await f.dispatch(from, bot(worker), words('parent'));
  const answer = fake('answer');
  await f.finish(await f.start(id), answer);
  const quoted = words('quoted');
  const second = await f.dispatch(from, user(f.ids.doer), quoted);
  await f.step('doer', second, 'return', { return_code: 'unclear', reason: '看不懂：' + quoted.title });
  await f.finish(from);
  await f.remove(from);
  // The notice and the page say so: a core member removes that work by itself.
  assert.ok((await f.tablesWith(answer)).includes('agent_tasks'));
  assert.deepEqual(await f.tablesWith(quoted.title), ['dispatch_card_events']);

  // Every column of these tables that can hold words. A new one must be put on one side or the other.
  const columns = (await sql<{ name: string }>`select table_name || '.' || column_name as name from information_schema.columns
    where table_schema = 'public' and data_type in ('text', 'jsonb') and table_name in ('dispatch_cards', 'dispatch_card_events',
      'dispatch_transfer_requests', 'dispatch_results', 'dispatch_rollups', 'staff_plans')
      and column_name !~ '(^id|_id|kind|status|level|type)$' order by 1`.execute(admin)).rows.map((row) => row.name);
  const cleared = ['dispatch_card_events.note', 'dispatch_cards.expected_output', 'dispatch_cards.reason', 'dispatch_results.summary',
    'dispatch_rollups.note', 'dispatch_transfer_requests.reason', 'staff_plans.items', 'staff_plans.summary'];
  const fixed = ['dispatch_card_events.return_code', 'dispatch_cards.status_before_request', 'staff_plans.fallback_reason', 'staff_plans.input'];
  assert.deepEqual([...columns].sort(), [...cleared, ...fixed].sort());
});

void test('a task that lost part of its events still clears every card it wrote on, but not one of another asker', async () => {
  const f = await fixture();
  const [from, worker] = [await f.task(await f.agent()), await f.agent()];
  const writer = await f.task(worker);
  const [kept, lost] = [await f.dispatch(from, bot(worker), words('named')), await f.dispatch(from, bot(worker), words('unnamed'))];
  const [byEvents, byTime] = [fake('named-result'), fake('unnamed-result')];
  for (const [id, summary] of [[kept, byEvents], [lost, byTime]]) {
    await f.act(writer, on('dispatch_accept', await f.card(id)));
    await f.act(writer, on('dispatch_submit', await f.card(id), { summary }));
  }
  // The same Agent, at the same time, on a card another person asked for.
  const theirs = 'dsp_' + randomUUID().slice(0, 12);
  await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
      origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${theirs}, ${f.tenantId}, ${await f.item()}, 'user', ${f.ids.doer}, 'agent', ${worker}, ${f.ids.doer}, 'internal',
      '別人的派工', '一份摘要', 'pending', ${sql`array[${'agent:' + worker}]`}, false)`.execute(admin);
  const other = fake('other-asker');
  await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, return_code, note)
    values (${'dce_' + randomUUID()}, ${f.tenantId}, ${theirs}, 'returned', 'agent', ${worker}, 'other', ${other})`.execute(admin);
  const untouched = await f.notes(theirs);
  await f.finish(writer);
  // More than 30 days old: the events that named one of the two cards were deleted, the others are still there.
  await sql`update agent_tasks set created_at = now() - interval '31 days' where tenant_id = ${f.tenantId} and id = ${writer}`.execute(admin);
  await sql`delete from task_events where tenant_id = ${f.tenantId} and task_id = ${writer}
    and payload->>'card_id' = ${lost}`.execute(admin);
  const named = (await sql<{ card: string }>`select distinct payload->>'card_id' as card from task_events
    where tenant_id = ${f.tenantId} and task_id = ${writer} and payload ? 'card_id'`.execute(admin)).rows.map((row) => row.card);
  assert.deepEqual(named, [kept]);

  await f.remove(writer);
  await f.gone([byEvents, byTime], [kept, lost]);
  assert.deepEqual([await f.notes(kept), await f.notes(lost)], [[['submitted', 'agent', label]], [['submitted', 'agent', label]]]);
  assert.deepEqual(await f.notes(theirs), untouched);
  assert.deepEqual(await f.tablesWith(other), ['dispatch_card_events']);
});
