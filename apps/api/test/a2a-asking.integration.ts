// Which tasks may ask other Agents, and which Agents they are told of: the switch, the one check (askRefusal) at the claim,
// at every question sent and at the approval of a held one, the list of a claim, and the count a posted question answers
// with. A refusal is shown to be the rule under test: the same task may ask before and after the one thing changed here,
// and the check names that thing. Claims are read from the JSON a Bridge gets. Shared world: dm-world.ts. Fake data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { decisionCardList, decisionCardRecord, decisionCardReleaseResult } from '@brain-ripple/contracts/a2a';
import { askableAgentsMax, bridgeTaskA2a, claimResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeTaskA2a } from '@brain-ripple/contracts/bridge';
import { channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { workOrigin } from '@brain-ripple/contracts/memory';
import { askRefusal } from '../src/a2a-asking.ts';
import type { AskingTask, AskRefusal, AskUse } from '../src/a2a-asking.ts';
import { withSession } from '../src/db.ts';
import { readTaskRow } from '../src/orchestration.ts';
import {
  db, admin, tenantId, people, orchestrator, access, call, bridgeCall, agent, rawBridge, events, complete, fixtures, send,
  heartbeat, auditFor, unique, startWorld, speech, waitUntil, run,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { clearOfTheHour } from './hour-edge.ts';

interface Bridge { id: string; token: string }
const bridges = new Map<Who, Bridge>();
const bridgeOf = async (who: Who) => {
  const known = bridges.get(who);
  if (known) return known;
  const { token } = await rawBridge(who);
  const id = (await sql<{ id: string }>`select id from bridges where tenant_id = ${tenantId} and owner_id = ${people[who].id}
    and revoked_at is null`.execute(admin)).rows[0].id;
  const made = { id, token };
  bridges.set(who, made);
  return made;
};
const sessionOf = (who: Who) => ({ tenantId, userId: people[who].id });

type Agent = Awaited<ReturnType<typeof agent>>;
let bobsOwn: Agent;
let hanksOwn: Agent;
let erinsOwn: Agent;
let carolsSecond: Agent;
let erinsSecond: Agent;
let ivansOwn: Agent;
/** An inner company Agent that Carol, Erin and Ivan (outer) may assign. */
let company: Agent;
/** The same for Carol alone and for Erin alone, each the person responsible for it. */
let carolsLed: Agent;
let erinsLed: Agent;
/** A finished task, for Agent messages written here. */
let doneTask = '';

/** A channel with these members, made by Alice: public and internal unless the test says otherwise. */
async function channel(members: Who[], visibility: 'public' | 'private' = 'public') {
  const made = await call('alice', '/channels', { name: unique('a2a-asking'), visibility, data_level: 'internal',
    member_ids: members.map((member) => people[member].id) });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return channelRecord.parse(made.json).id;
}
const autoSpeak = (room: string, on: boolean) => sql`update channels set agent_auto_speak = ${on}
  where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
const say = async (who: Who, room: string) => {
  const posted = await call(who, '/channels/' + room + '/messages', { topic: '測試', body: '請問一下其他 Agent' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  return messageRecord.parse(posted.json).id;
};
const freshCounts = () => sql`delete from agent_usage_counters where tenant_id = ${tenantId}`.execute(admin);
const countsKept = async () => Number((await sql<{ n: string }>`select count(*) as n from agent_usage_counters
  where tenant_id = ${tenantId}`.execute(admin)).rows[0].n);

/** An Agent message in a channel, written here: this Agent spoke there. It asks for no reply. */
async function spoke(room: string, who: Who, agentId: string) {
  const id = 'msg_' + randomUUID();
  await sql`with place as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}
      returning last_seq)
    insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id, task_id,
      expects_reply, depth)
    select ${id}, ${tenantId}, ${room}, last_seq, '測試', '假資料', ${people[who].id}, 'agent_message', ${agentId},
      ${people[who].id}, ${doneTask}, false, 1::smallint from place`.execute(admin);
  return id;
}

/**
 * What one claim says of Agent questions, and the job. a2a is checked against the strict contract on the JSON itself,
 * and no claim, whatever it leaves out, names a mark or gives a reason for it.
 */
async function claimed(token: string, taskId: string) {
  const job = await waitUntil(async () => {
    const { json } = await bridgeCall(token, '/claim', {});
    const { task } = json as { task?: Record<string, unknown> | null };
    return task?.task_id === taskId ? task : undefined;
  }, 10_000, 'claim ' + taskId);
  const text = JSON.stringify(job);
  for (const mark of ['limited_source', 'limited_touched', 'local_touched']) assert.ok(!text.includes(mark), mark);
  assert.doesNotMatch(text, /"(?:\w*_)?reason"\s*:/);
  return { a2a: 'a2a' in job ? bridgeTaskA2a.parse(job.a2a) : undefined, job: claimResponse.parse({ task: job }).task };
}
const idsOf = (a2a: BridgeTaskA2a | undefined) => {
  assert.ok(a2a?.role === 'ask');
  return a2a.agents.map((row) => row.id);
};
const inOrder = (...agents: { id: string }[]) => agents.map((row) => row.id).sort();

interface Asker { id: string; token: string; who: Who; bridgeId: string; root: string; a2a: BridgeTaskA2a | undefined }
/** A running channel task of this person's Agent, started by their own message there. Every count starts from nothing. */
async function asking(room: string, who: Who = 'carol', agentId: string = fixtures.carolsOwn.id): Promise<Asker> {
  await freshCounts();
  const session = sessionOf(who);
  const root = await say(who, room);
  const { id } = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: room, topic: '測試', message_id: root },
    context: { message_ids: [], source_ids: [] }, workOrigin: 'channel',
  }));
  const bridge = await bridgeOf(who);
  return { id, token: bridge.token, who, bridgeId: bridge.id, root, a2a: (await claimed(bridge.token, id)).a2a };
}
/** As after a Bridge that went away: the task waits for one, and the same one claims it again. */
async function claimedAgain(asker: Asker) {
  await sql`update agent_tasks set status = 'waiting_bridge', claimed_by_bridge = null
    where tenant_id = ${tenantId} and id = ${asker.id}`.execute(admin);
  return claimed(asker.token, asker.id);
}
const finish = (asker: Asker) => complete(asker.token, asker.id, '好');

/** The check itself, on the task as it is now with these values instead. Null: it may ask. */
const checked = (asker: Asker, over: Partial<Omit<AskingTask, 'handoff'>> & { handoff?: Partial<AskingTask['handoff']> } = {},
  { bridgeId = asker.bridgeId, on = true, use = { kind: 'claim' } }: { bridgeId?: string | null; on?: boolean; use?: AskUse } = {}) =>
  withSession(db, sessionOf(asker.who), async (tx) => {
    const row = await readTaskRow(tx, sessionOf(asker.who), asker.id);
    assert.ok(row);
    return askRefusal({ agentQuestions: on }, tx, sessionOf(asker.who),
      { ...row, ...over, handoff: { ...row.handoff, ...over.handoff } }, bridgeId, use);
  });

const write = async (asker: { id: string; token: string }, to: string[], body = '你的 Agent 知道這件事嗎？') =>
  (await events(asker.token, asker.id, [{ type: 'agent_message', to_agent_ids: to, body, expects_reply: to.length > 0 }]))[0];
const ask = async (asker: { id: string; token: string }, code: string, itemId: string, to: string[]) =>
  (await events(asker.token, asker.id, [{ type: 'agent_ask', ask: code, work_item_id: itemId, to_agent_ids: to }]))[0];
const denied = (kind: string) => ({ index: 0, outcome: 'denied', error_kind: kind });
async function item() {
  const id = 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level, updated_at)
    values (${id}, ${tenantId}, '整理名單', '假資料', ${people.bob.id}, 'in_progress', ${people.bob.id}, 'internal', now())`
    .execute(admin);
  return id;
}

const said = async (room: string) => (await sql<{ id: string }>`select id from messages where channel_id = ${room}
  and kind = 'agent_message' order by seq`.execute(admin)).rows.map((row) => row.id);
const replyTasks = async (askerId: string) => (await sql<{ id: string }>`select t.id from agent_tasks t
  join messages m on m.tenant_id = t.tenant_id and m.id = t.a2a_message_id where m.task_id = ${askerId}`.execute(admin)).rows;
const refusals = (taskId: string) => auditFor(taskId)
  .filter((entry) => entry.action === 'a2a.dispatched' || entry.action === 'a2a.asked')
  .map((entry) => entry.metadata as { decision: string; reason: string | null; agent_id?: string | null })
  .map(({ decision, reason, agent_id }) => [decision, reason, agent_id ?? null]);

/**
 * What the database itself answers to a message to Bob's Agent, without the checks the API makes first. Nothing is kept.
 */
async function pastApi(asker: Asker) {
  const kept: { refused?: string; message_id?: string }[] = [];
  const undo = new Error('taken back');
  await withSession(db, sessionOf(asker.who), async (tx) => {
    const row = await readTaskRow(tx, sessionOf(asker.who), asker.id);
    assert.ok(row);
    kept.push(await orchestrator.postAgentMessage(tx, sessionOf(asker.who), row,
      { body: '假資料', expectsReply: true, targets: [bobsOwn.id], companyAllowed: [] }));
    throw undo;
  }).catch((error: unknown) => { if (error !== undo) throw error; });
  return kept[0];
}

/**
 * A message with a target, one without and a fixed question, where Agents may speak by themselves and where they may not:
 * all refused with this reason, before any Agent asked is looked at (the record names none, nothing is counted), no
 * message and no task for the other side. Where Agents may speak, the database would take it: only this check refuses.
 */
async function sendsNothing(asker: Asker, room: string, kind: 'permission' | 'guest_present' | 'agent_paused') {
  const work = await item();
  const before = await said(room);
  for (const speak of [true, false]) {
    await autoSpeak(room, speak);
    await freshCounts();
    const seen = refusals(asker.id).length;
    const label = 'Agents may speak by themselves: ' + String(speak);
    assert.deepEqual(await write(asker, [bobsOwn.id]), denied(kind), label);
    assert.deepEqual(await write(asker, []), denied(kind), 'no target; ' + label);
    assert.deepEqual(await ask(asker, 'ask_status', work, [bobsOwn.id]), denied(kind), 'a fixed question; ' + label);
    assert.deepEqual(refusals(asker.id).slice(seen), [1, 2, 3].map(() => ['refused', kind, null]), label);
    assert.equal(await countsKept(), 0, label);
    assert.deepEqual(await said(room), before, label);
    assert.deepEqual(await replyTasks(asker.id), [], label);
  }
  await autoSpeak(room, true);
  const past = await pastApi(asker);
  if (kind === 'permission') assert.ok(past.message_id, JSON.stringify(past));
  else assert.equal(past.refused, kind);
  await autoSpeak(room, false);
}

/**
 * One thing changed, and nothing else: the check names it (`why`), a claim gives the task no part, and it sends nothing.
 * Before the change and after it is undone the same task may ask.
 */
async function onlyThis(asker: Asker, room: string, why: AskRefusal, kind: 'permission' | 'guest_present' | 'agent_paused',
  change: () => Promise<unknown>, undo: () => Promise<unknown>) {
  assert.equal(asker.a2a?.role, 'ask');
  assert.equal(await checked(asker), null);
  await change();
  try {
    assert.equal(await checked(asker), why);
    assert.equal((await claimedAgain(asker)).a2a, undefined);
    await sendsNothing(asker, room, kind);
  } finally {
    await undo();
  }
  assert.equal(await checked(asker), null);
  assert.equal((await claimedAgain(asker)).a2a?.role, 'ask');
  await freshCounts();
  const sent = await write(asker, [bobsOwn.id]);
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  await finish(asker);
}
const setOrigin = (asker: Asker, origin: string) => sql`update agent_tasks set origin = ${origin}
  where tenant_id = ${tenantId} and id = ${asker.id}`.execute(admin);
const setWorkOrigin = (asker: Asker, from: string) => sql`update agent_tasks set work_origin = ${from}
  where tenant_id = ${tenantId} and id = ${asker.id}`.execute(admin);
const setParent = (asker: Asker, parent: string | null) => sql`update handoffs set parent_task_id = ${parent}::text,
    body = jsonb_set(body, '{parent_task_id}', coalesce(to_jsonb(${parent}::text), 'null'::jsonb))
  where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where tenant_id = ${tenantId}
    and id = ${asker.id})`.execute(admin);
const setRoot = (asker: Asker, messageId: string) => sql`update handoffs
  set body = jsonb_set(body, '{entry,message_id}', to_jsonb(${messageId}::text))
  where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where tenant_id = ${tenantId}
    and id = ${asker.id})`.execute(admin);
const turn = (on: boolean) => Object.assign(orchestrator, { agentQuestions: on });
const marksOf = async (taskId: string) => (await sql<{ limited_touched: boolean; local_touched: boolean }>`
  select limited_touched, local_touched from agent_tasks where id = ${taskId}`.execute(admin)).rows[0];
const staffOf = async (who: Who) => (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId}
  and owner_id = ${people[who].id} and kind = 'staff'`.execute(admin)).rows[0];

beforeEach(() => clearOfTheHour());
// A test that failed may leave a task waiting, which the next claim would get first, or the switch off.
beforeEach(async () => {
  turn(true);
  Object.assign(speech, { gate: null, real: false });
  await sql`update agent_tasks set status = 'cancelled' where tenant_id = ${tenantId}
    and status in ('queued', 'waiting_bridge')
    and origin_user_id in (${sql.join(Object.values(people).map((person) => person.id))})`.execute(admin);
});

void test('setup: personal Agents, and company Agents an outer member may give work to', async () => {
  await startWorld();
  bobsOwn = await agent('bob', 'personal');
  hanksOwn = await agent('hank', 'personal');
  erinsOwn = await agent('erin', 'personal');
  carolsSecond = await agent('carol', 'personal');
  erinsSecond = await agent('erin', 'personal');
  ivansOwn = await agent('ivan', 'personal');
  const assign = (...who: Who[]) => who.map((name) => ({ subject: 'user', user_id: people[name].id, level: 'assign' }));
  company = await agent('alice', 'team', assign('carol', 'erin', 'ivan'), 'inner');
  carolsLed = await agent('alice', 'team', assign('carol'), 'inner');
  erinsLed = await agent('alice', 'team', assign('erin'), 'inner');
  await sql`update agents set accept_agent_questions = true where tenant_id = ${tenantId}
    and owner_id in (${sql.join(Object.values(people).map((person) => person.id))})`.execute(admin);
  for (const [led, who] of [[carolsLed, 'carol'], [erinsLed, 'erin']] as const) {
    await sql`update agents set owner_id = ${people[who].id} where tenant_id = ${tenantId} and id = ${led.id}`.execute(admin);
  }
  // The lists below as if the company Agents other test files left here were gone, and Erin and Hank had no 幕僚: what is
  // left of their lists is what the test names.
  const made = new Set([company, carolsLed, erinsLed, fixtures.team].map((row) => row.id));
  const withoutStaff = new Set<string>([people.erin.id, people.hank.id]);
  const usable = access.usable.bind(access);
  access.usable = async (...args) => (await usable(...args)).filter((row) =>
    row.kind === 'team' ? made.has(row.id) : row.kind !== 'staff' || !withoutStaff.has(row.owner_id));
  const first = await asking(await channel(['carol']));
  doneTask = first.id;
  await finish(first);
});

// ---- Who may ask -----------------------------------------------------------------------------------------------------

void test('the check is an allow list: every other value, an unknown one and a missing one refuse, each by its own name', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  assert.equal(await checked(asker), null);
  assert.equal(await checked(asker, {}, { on: false }), 'switch_off');
  for (const origin of ['schedule', 'staff_plan', 'a2a', 'not_known_yet', '']) {
    assert.equal(await checked(asker, { origin: origin as AskingTask['origin'] }), 'origin', origin);
  }
  for (const from of [...workOrigin.options, 'not_known_yet', '']) {
    assert.equal(await checked(asker, { work_origin: from as AskingTask['work_origin'] }),
      from === 'channel' ? null : 'work_origin', from);
  }
  assert.equal(await checked(asker, { handoff: { parent_task_id: doneTask } }), 'handed_on');
  const entries: AskingTask['handoff']['entry'][] = [undefined, { kind: 'agent_dm', agent_id: fixtures.carolsOwn.id },
    { kind: 'dispatch', card_id: 'dsp_' + randomUUID() }];
  for (const entry of entries) assert.equal(await checked(asker, { handoff: { entry } }), 'entry', entry?.kind ?? 'none');
  await finish(asker);
});

void test('only on the Bridge of the person who started the task: another person\'s, a removed or a missing one refuses', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  assert.equal(await checked(asker), null);
  const bobs = await bridgeOf('bob');
  for (const bridgeId of [bobs.id, 'brg_' + randomUUID(), null]) {
    assert.equal(await checked(asker, {}, { bridgeId }), 'bridge', String(bridgeId));
  }
  const gone = await rawBridge('carol');
  await gone.retire();
  const removed = (await sql<{ id: string }>`select id from bridges where tenant_id = ${tenantId}
    and owner_id = ${people.carol.id} and revoked_at is not null`.execute(admin)).rows;
  assert.equal(removed.length, 1);
  assert.equal(await checked(asker, {}, { bridgeId: removed[0].id }), 'bridge');
  await finish(asker);
});

void test('work a schedule started asks nobody, in a channel where Agents may speak too', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  await onlyThis(asker, room, 'origin', 'permission', () => setOrigin(asker, 'schedule'), () => setOrigin(asker, 'person'));
});

void test('work that came from a schedule, a webhook, a private conversation or a handoff asks nobody', async () => {
  for (const from of ['schedule', 'webhook', 'agent_dm', 'handoff']) {
    const room = await channel(['carol', 'bob']);
    const asker = await asking(room);
    await onlyThis(asker, room, 'work_origin', 'permission', () => setWorkOrigin(asker, from),
      () => setWorkOrigin(asker, 'channel'));
  }
});

void test('a task another task handed on asks nobody', async () => {
  const room = await channel(['carol', 'bob']);
  const parent = await asking(room);
  await finish(parent);
  const asker = await asking(room);
  await onlyThis(asker, room, 'handed_on', 'permission', () => setParent(asker, parent.id), () => setParent(asker, null));
});

void test('a task that did not start from its person\'s own message asks nobody: another person\'s, or their own Agent\'s', async () => {
  for (const other of [(room: string) => say('bob', room), (room: string) => spoke(room, 'carol', carolsSecond.id)]) {
    const room = await channel(['carol', 'bob']);
    const written = await other(room);
    const asker = await asking(room);
    await onlyThis(asker, room, 'entry_message', 'permission', () => setRoot(asker, written), () => setRoot(asker, asker.root));
  }
});

void test('a task whose first message was removed asks nobody', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  const another = await say('carol', room);
  await onlyThis(asker, room, 'entry_message', 'permission',
    () => sql`update messages set body = '', deleted_at = now(), deleted_by = 'author' where tenant_id = ${tenantId}
      and id = ${asker.root}`.execute(admin),
    () => setRoot(asker, another));
});

void test('a guest in the channel: the task asks nobody while the guest is there', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  await onlyThis(asker, room, 'guest', 'guest_present',
    () => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${tenantId}, ${room}, ${people.gina.id}, 'member')`.execute(admin),
    () => sql`delete from channel_members where tenant_id = ${tenantId} and channel_id = ${room}
      and user_id = ${people.gina.id}`.execute(admin));
});

/** This person's Agent is paused by its owner; the answer lifts the pause. */
async function pause(who: Who, agentId: string) {
  const paused = await call(who, '/agent-pauses', { scope: 'owner', agent_id: agentId });
  assert.equal(paused.status, 201, JSON.stringify(paused.json));
  return async () => {
    const lifted = await call(who, '/agent-pauses/' + (paused.json as { id: string }).id, undefined, 'DELETE');
    assert.equal(lifted.status, 204, JSON.stringify(lifted.json));
  };
}

void test('a paused Agent asks nobody', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  let lift = () => Promise.resolve();
  await onlyThis(asker, room, 'paused', 'agent_paused', async () => { lift = await pause('carol', fixtures.carolsOwn.id); },
    () => lift());
});

void test('a private conversation with an Agent: no part in the claim, and nothing it sends goes out', async () => {
  const { task } = await send('carol', fixtures.carolsOwn.id, '幫我問一下其他 Agent');
  const { token } = await bridgeOf('carol');
  assert.equal((await claimed(token, task.id)).a2a, undefined);
  const dm = { id: task.id, token };
  assert.deepEqual(await write(dm, [bobsOwn.id]), denied('permission'));
  assert.deepEqual(await write(dm, []), denied('permission'));
  assert.deepEqual(await ask(dm, 'ask_status', await item(), [bobsOwn.id]), denied('permission'));
  assert.deepEqual((await sql`select id from messages where task_id = ${task.id}`.execute(admin)).rows, []);
  assert.deepEqual(await replyTasks(task.id), []);
  await complete(token, task.id, '好');
});

// ---- The switch --------------------------------------------------------------------------------------------------------

void test('the switch off: the claim gives a task a person started no part', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  assert.equal(asker.a2a?.role, 'ask');
  turn(false);
  assert.equal((await claimedAgain(asker)).a2a, undefined);
  turn(true);
  assert.equal((await claimedAgain(asker)).a2a?.role, 'ask');
  await finish(asker);
});

void test('the switch off: a task a person started sends no question, also one that was told it may ask', async () => {
  const room = await channel(['carol', 'bob']);
  const asker = await asking(room);
  assert.equal(asker.a2a?.role, 'ask');
  turn(false);
  await sendsNothing(asker, room, 'permission');
  turn(true);
  await freshCounts();
  assert.equal((await write(asker, [bobsOwn.id])).outcome, 'posted');
  await finish(asker);
});

const mergedRun = (questionId: string) => waitUntil(async () => (await sql<{ id: string | null }>`select merged_task_id as id
  from agent_ask_groups where tenant_id = ${tenantId} and message_id = ${questionId}`.execute(admin)).rows.at(0)?.id ?? undefined,
10_000, 'the merged run of ' + questionId);

void test('the sum of the replies stays in its own result: it posts nothing, where Agents may speak too; the switch stops only asking', async () => {
  for (const on of [true, false]) {
    const room = await channel(['carol', 'bob']);
    const asker = await asking(room);
    const question = (await write(asker, [bobsOwn.id])).message_id ?? '';
    await finish(asker);
    turn(on);
    const [reply] = await replyTasks(asker.id);
    const bob = await bridgeOf('bob');
    assert.deepEqual((await claimed(bob.token, reply.id)).a2a, { role: 'reply' });
    const [back] = await events(bob.token, reply.id,
      [{ type: 'agent_message', to_agent_ids: [], body: '你要細節嗎？', expects_reply: true }]);
    assert.equal(back.outcome, 'posted', JSON.stringify(back));
    assert.ok(back.message_id);
    assert.ok(!('refused_count' in back));
    await complete(bob.token, reply.id, '好');
    const merged = { id: await mergedRun(question), token: asker.token };
    assert.deepEqual((await claimed(merged.token, merged.id)).a2a, { role: 'merged' });
    const before = await said(room);
    for (const speak of [false, true]) {
      await autoSpeak(room, speak);
      // The reply that asked back is the one a merged run could answer.
      for (const to of [{ reply_to: back.message_id }, {}]) {
        const [answer] = await events(merged.token, merged.id,
          [{ type: 'agent_message', to_agent_ids: [], body: '要，請給細節', ...to }]);
        assert.deepEqual(answer, denied('permission'), 'a merged run answers nothing: ' + JSON.stringify(answer));
      }
      assert.deepEqual(await write(merged, [bobsOwn.id]), denied('permission'));
    }
    assert.deepEqual(auditFor(merged.id).filter((entry) => entry.action === 'a2a.replied')
      .map((entry) => (entry.metadata as { decision: string; reason: string }).reason), [1, 2, 3, 4].map(() => 'permission'));
    assert.deepEqual(await said(room), before);
    await complete(merged.token, merged.id, '好');
  }
});

// ---- A held question: asked again when its owner approves it -------------------------------------------------------------

/** Carol's Agent's question to Bob's, held for its price: the card that waits for Carol. */
async function heldQuestion(room: string) {
  const asker = await asking(room);
  assert.deepEqual(await write(asker, [bobsOwn.id], '請問這張報價是 50 萬嗎？'), { index: 0, outcome: 'confirm_card' });
  const listed = await call('carol', '/decision-cards?status=pending');
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  const card = decisionCardList.parse(listed.json).items.find((row) => row.task_id === asker.id);
  assert.ok(card);
  await freshCounts();
  return { asker, cardId: card.id };
}
/** The approval's answer: why it did not go out (undefined: it did) and the card's status. */
async function approved(cardId: string) {
  const done = await call('carol', '/decision-cards/' + cardId + '/release', { body: '好了嗎？' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const result = decisionCardReleaseResult.parse(done.json);
  return [result.refused, result.card.status];
}
const lastRelease = (cardId: string) => (auditFor(cardId).filter((entry) => entry.action === 'a2a.ask_released').at(-1)
  ?.metadata as { decision: string; reason: string | null } | undefined)?.reason;

void test('the approval asks again who started the task: work no person started here is not sent, where Agents may speak too', async () => {
  const room = await channel(['carol', 'bob']);
  const parent = await asking(room);
  await finish(parent);
  speech.real = true;
  const { asker, cardId } = await heldQuestion(room);
  await autoSpeak(room, true);
  const before = await said(room);
  const changes: [AskRefusal, () => Promise<unknown>, () => Promise<unknown>][] = [
    ['origin', () => setOrigin(asker, 'schedule'), () => setOrigin(asker, 'person')],
    ['work_origin', () => setWorkOrigin(asker, 'webhook'), () => setWorkOrigin(asker, 'channel')],
    ['handed_on', () => setParent(asker, parent.id), () => setParent(asker, null)],
  ];
  for (const [why, change, undo] of changes) {
    await change();
    assert.equal(await checked(asker), why);
    assert.deepEqual(await approved(cardId), ['permission', 'pending'], why);
    assert.equal(lastRelease(cardId), 'permission', why);
    assert.deepEqual(await said(room), before, why);
    assert.deepEqual(await replyTasks(asker.id), [], why);
    await undo();
  }
  // The same card, with nothing changed any more.
  assert.deepEqual(await approved(cardId), [undefined, 'answered']);
  assert.equal((await said(room)).length, before.length + 1);
  await finish(asker);
});

void test('the approval looks at the switch again: turned off while the card waited, the question is not sent', async () => {
  const room = await channel(['carol', 'bob']);
  speech.real = true;
  const { asker, cardId } = await heldQuestion(room);
  const before = await said(room);
  turn(false);
  assert.deepEqual(await approved(cardId), ['permission', 'pending']);
  assert.equal(lastRelease(cardId), 'permission');
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await replyTasks(asker.id), []);
  turn(true);
  assert.deepEqual(await approved(cardId), [undefined, 'answered']);
  assert.equal((await said(room)).length, before.length + 1);
  await finish(asker);
});

/** Which Bridge the task is on, and what it waits for. */
const placeOf = async (taskId: string) => (await sql<{ status: string; claimed_by_bridge: string | null }>`
  select status, claimed_by_bridge from agent_tasks where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin)).rows[0];
/** The Bridge stops answering and the real sweep runs: the task still waits for its owner's decision, on no Bridge. */
async function bridgeOffline(asker: Asker) {
  assert.deepEqual(await placeOf(asker.id), { status: 'awaiting_decision', claimed_by_bridge: asker.bridgeId });
  await sql`update bridges set last_seen_at = now() - interval '1 minute' where tenant_id = ${tenantId}
    and id = ${asker.bridgeId}`.execute(admin);
  await orchestrator.sweepBridges();
  assert.deepEqual(await placeOf(asker.id), { status: 'awaiting_decision', claimed_by_bridge: null });
}

void test('the Bridge went offline while the card waited: the approval still sends the question, once, and the task goes back to the queue', async () => {
  for (const back of [false, true]) {
    const room = await channel(['carol', 'bob']);
    speech.real = true;
    const { asker, cardId } = await heldQuestion(room);
    const before = await said(room);
    await bridgeOffline(asker);
    if (back) {
      // Online again before the approval: that alone does not give it the task back.
      await heartbeat(asker.token, []);
      assert.deepEqual(await placeOf(asker.id), { status: 'awaiting_decision', claimed_by_bridge: null });
    }
    const result = await approved(cardId);
    assert.deepEqual(result, [undefined, 'answered'], 'approved with its Bridge offline: ' + JSON.stringify(result));
    assert.deepEqual(await placeOf(asker.id), { status: back ? 'queued' : 'waiting_bridge', claimed_by_bridge: null });
    assert.equal((await call('carol', '/decision-cards/' + cardId + '/release', { body: '好了嗎？' })).status, 409);
    assert.equal((await said(room)).length, before.length + 1);
    assert.equal((await replyTasks(asker.id)).length, 1);
    // The approved question was its one question: the claim gives it no part again.
    assert.equal((await claimed(asker.token, asker.id)).a2a, undefined);
    await finish(asker);
  }
});

void test('the Bridge was removed while the card waited: the question is not sent, the card stays and its owner can drop it', async () => {
  const room = await channel(['carol', 'bob']);
  speech.real = true;
  const { asker, cardId } = await heldQuestion(room);
  const before = await said(room);
  await bridgeOffline(asker);
  // Offline alone does not refuse; removed does, and nothing else changed.
  const approval: AskUse = { kind: 'release', cardId };
  assert.equal(await checked(asker, {}, { use: approval }), null);
  bridges.delete('carol');
  assert.equal((await call('carol', '/bridges/' + asker.bridgeId, undefined, 'DELETE')).status, 200);
  const result = await approved(cardId);
  assert.deepEqual(result, ['permission', 'pending'], 'approved with its Bridge removed: ' + JSON.stringify(result));
  assert.equal(await checked(asker, {}, { use: approval }), 'bridge');
  assert.equal(lastRelease(cardId), 'permission');
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await replyTasks(asker.id), []);
  assert.deepEqual(await placeOf(asker.id), { status: 'awaiting_decision', claimed_by_bridge: null });
  const dropped = await call('carol', '/decision-cards/' + cardId, { option_id: 'discard' });
  assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
  assert.equal(decisionCardRecord.parse(dropped.json).status, 'answered');
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await placeOf(asker.id), { status: 'waiting_bridge', claimed_by_bridge: null });
  // The next Bridge she pairs takes the task on.
  const next = await bridgeOf('carol');
  await claimed(next.token, asker.id);
  await complete(next.token, asker.id, '好');
});

// ---- The list ------------------------------------------------------------------------------------------------------------

/** Carol's own Agents but the one that asks, then the company Agents she may give work to. */
const carolsList = async () => [...inOrder(carolsSecond, await staffOf('carol')), ...inOrder(company, carolsLed, fixtures.team)];

void test('the list: the asker\'s own Agents, the company\'s they may use, then others that spoke here, each in id order', async () => {
  const room = await channel(['carol', 'bob', 'hank', 'erin']);
  for (const [who, row] of [['hank', hanksOwn], ['bob', bobsOwn], ['erin', erinsOwn], ['bob', bobsOwn]] as const) {
    await spoke(room, who, row.id);
  }
  const asker = await asking(room);
  assert.ok(asker.a2a?.role === 'ask');
  // erinsLed: a company Agent that Carol may only ask, which takes no work from her.
  assert.deepEqual(idsOf(asker.a2a), [...await carolsList(), ...inOrder(bobsOwn, hanksOwn, erinsOwn)]);
  assert.deepEqual(asker.a2a.agents.find((row) => row.id === bobsOwn.id), { id: bobsOwn.id, name: bobsOwn.name });
  await finish(asker);
});

void test('the list never holds the Agent that asks', async () => {
  const room = await channel(['carol', 'bob']);
  for (const [asks, other] of [[fixtures.carolsOwn, carolsSecond], [carolsSecond, fixtures.carolsOwn]]) {
    const asker = await asking(room, 'carol', asks.id);
    const listed = idsOf(asker.a2a);
    assert.deepEqual([listed.includes(asks.id), listed.includes(other.id)], [false, true]);
    await finish(asker);
  }
});

void test('the list does not say whether an Agent takes questions, is paused or has no quota left; the send does', async () => {
  const room = await channel(['carol', 'bob']);
  await spoke(room, 'bob', bobsOwn.id);
  const asker = await asking(room);
  const listed = asker.a2a;
  assert.ok(idsOf(listed).includes(bobsOwn.id));
  const takes = (on: boolean) => sql`update agents set accept_agent_questions = ${on} where tenant_id = ${tenantId}
    and id = ${bobsOwn.id}`.execute(admin);
  await takes(false);
  try {
    assert.deepEqual((await claimedAgain(asker)).a2a, listed, 'takes no questions');
    assert.deepEqual(await write(asker, [bobsOwn.id]), denied('not_accepting'));
  } finally {
    await takes(true);
  }
  const lift = await pause('bob', bobsOwn.id);
  try {
    assert.deepEqual((await claimedAgain(asker)).a2a, listed, 'paused');
    assert.deepEqual(await write(asker, [bobsOwn.id]), denied('agent_paused'));
  } finally {
    await lift();
  }
  await freshCounts();
  const [carol, bob] = [people.carol.id, people.bob.id];
  await sql`insert into agent_usage_counters (tenant_id, subject_kind, subject_id, window_start, window_kind, owner_id, count)
    values (${tenantId}, 'asker_pair', ${carol + '>' + bob}, date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC',
      'hour', ${carol}, 5)`.execute(admin);
  assert.deepEqual((await claimedAgain(asker)).a2a, listed, 'no quota left');
  assert.deepEqual(await write(asker, [bobsOwn.id]), denied('hourly_limit'));
  await finish(asker);
});

void test('someone else\'s Agent that never spoke in this channel is not listed, also one that spoke in another the asker reads', async () => {
  const [room, elsewhere] = [await channel(['carol', 'bob', 'hank']), await channel(['carol', 'hank'])];
  await spoke(room, 'bob', bobsOwn.id);
  await spoke(elsewhere, 'hank', hanksOwn.id);
  const there = await asking(elsewhere);
  assert.deepEqual(idsOf(there.a2a), [...await carolsList(), hanksOwn.id]);
  await finish(there);
  const asker = await asking(room);
  assert.deepEqual(idsOf(asker.a2a), [...await carolsList(), bobsOwn.id]);
  await finish(asker);
});

void test('someone else\'s Agent known here only from a 幕僚 summary of its work did not speak: it is not listed', async () => {
  const room = await channel(['carol', 'bob']);
  const id = 'msg_' + randomUUID();
  await admin.transaction().execute(async (tx) => {
    await sql`update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}`.execute(tx);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      select ${id}, ${tenantId}, ${room}, last_seq, '測試', '幕僚工作狀態已更新。', ${people.bob.id}, 'agent_summary'
      from channels where tenant_id = ${tenantId} and id = ${room}`.execute(tx);
    await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body)
      values (${tenantId}, ${id}, ${bobsOwn.id}, '假資料')`.execute(tx);
  });
  const asker = await asking(room);
  assert.deepEqual(idsOf(asker.a2a), await carolsList());
  await finish(asker);
  // Once it speaks itself, it is.
  await spoke(room, 'bob', bobsOwn.id);
  const after = await asking(room);
  assert.deepEqual(idsOf(after.a2a), [...await carolsList(), bobsOwn.id]);
  await finish(after);
});

void test('someone else\'s 幕僚 is not listed, even where it spoke', async () => {
  const room = await channel(['carol', 'bob']);
  await spoke(room, 'bob', (await staffOf('bob')).id);
  await spoke(room, 'bob', bobsOwn.id);
  const asker = await asking(room);
  assert.deepEqual(idsOf(asker.a2a), [...await carolsList(), bobsOwn.id]);
  await finish(asker);
});

/** More personal Agents like this one, their names in the opposite order of their ids. */
async function more(like: string, count: number) {
  const ids = Array.from({ length: count }, () => 'agt_' + randomUUID());
  for (const [index, id] of [...ids].sort().reverse().entries()) {
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      select ${id}, tenant_id, kind, ${'分身 ' + run + ' ' + String(index).padStart(2, '0')}, owner_id, system_prompt, runtime,
        model, scope, capability from agents where tenant_id = ${tenantId} and id = ${like}`.execute(admin);
  }
  return ids.map((id) => ({ id }));
}

void test('at most 20 Agents, cut after the three groups are in order', async () => {
  const room = await channel(['ivan', 'bob']);
  // 18 of Ivan's own (his 幕僚 too), one company Agent, then five of Bob's: one of those still fits.
  const own = [await staffOf('ivan'), ...await more(ivansOwn.id, askableAgentsMax - 3)];
  const others = await more(bobsOwn.id, 5);
  for (const row of [...others].reverse()) await spoke(room, 'bob', row.id);
  const asker = await asking(room, 'ivan', ivansOwn.id);
  const all = [...inOrder(...own), company.id, ...inOrder(...others)];
  assert.equal(all.length, askableAgentsMax + 4);
  assert.deepEqual(idsOf(asker.a2a), all.slice(0, askableAgentsMax));
  await finish(asker);
});

void test('a name longer than the contract takes is cut, never through a character, and the claim still comes', async () => {
  const room = await channel(['carol', 'bob']);
  const named = (name: string) => sql`update agents set name = ${name} where tenant_id = ${tenantId}
    and id = ${carolsSecond.id}`.execute(admin);
  try {
    // 41 characters here, 81 UTF-16 units there: the 60th unit is the first half of a pair.
    await named('甲' + '😀'.repeat(40));
    const asker = await asking(room);
    assert.ok(asker.a2a?.role === 'ask');
    assert.equal(asker.a2a.agents.find((row) => row.id === carolsSecond.id)?.name, '甲' + '😀'.repeat(29));
    await finish(asker);
  } finally {
    await named(carolsSecond.name);
  }
});

// ---- What the task was given: something not open to the whole company, or this computer's files --------------------------
//
// Erin's Agent asks. Four Agents could be on her list: her own other one, a company Agent she may use, another she is
// responsible for herself, and Bob's, which spoke in the channel. Only the server sets a mark on the asking task.

const erinsFour = () => [erinsSecond.id, ...inOrder(company, erinsLed), bobsOwn.id];
const erinsRoom = async (visibility?: 'private') => {
  const room = await channel(['erin', 'bob'], visibility);
  await spoke(room, 'bob', bobsOwn.id);
  return room;
};

void test('given nothing of the kind, a task in a public channel is told of all four', async () => {
  const asker = await asking(await erinsRoom(), 'erin', erinsOwn.id);
  assert.deepEqual(await marksOf(asker.id), { limited_touched: false, local_touched: false });
  assert.deepEqual(idsOf(asker.a2a), erinsFour());
  await finish(asker);
});

void test('started in a private channel: only the asker\'s own personal Agent is listed, no company Agent, not even their own', async () => {
  const asker = await asking(await erinsRoom('private'), 'erin', erinsOwn.id);
  assert.deepEqual(await marksOf(asker.id), { limited_touched: true, local_touched: false });
  assert.deepEqual(idsOf(asker.a2a), [erinsSecond.id]);
  await finish(asker);
});

/**
 * Erin's running task, told of all four, that a card's words will mark at its next claim: it sent the card to her other
 * Agent, whose own task was given this (the only mark written here) and handed in. The asking task itself has no mark yet.
 */
async function markedByCard(mark: 'limited_touched' | 'local_touched' | 'local_notes_read') {
  const asker = await asking(await erinsRoom(), 'erin', erinsOwn.id);
  assert.deepEqual(idsOf(asker.a2a), erinsFour());
  const [sent] = await events(asker.token, asker.id, [{ type: 'dispatch_request', to: { kind: 'agent', id: erinsSecond.id },
    title: '整理名單', reason: '請幫忙整理', expected_output: '一份名單' }]);
  assert.ok(sent.card_id, JSON.stringify(sent));
  const work = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId}
    and dispatch_card_id = ${sent.card_id} order by created_at desc, id desc limit 1`.execute(admin)).rows[0].id;
  await claimed(asker.token, work);
  await sql`update agent_tasks set ${sql.ref(mark)} = true where tenant_id = ${tenantId} and id = ${work}`.execute(admin);
  for (const event of [{ type: 'dispatch_accept' as const, card_id: sent.card_id, expected_version: 1 },
    { type: 'dispatch_submit' as const, card_id: sent.card_id, expected_version: 2, summary: '名單好了' }]) {
    const [done] = await events(asker.token, work, [event]);
    assert.notEqual(done.outcome, 'denied', JSON.stringify(done));
  }
  await complete(asker.token, work, '好');
  assert.deepEqual(await marksOf(asker.id), { limited_touched: false, local_touched: false });
  return asker;
}

void test('marked during the claim by words from a limited document: that same claim lists only the asker\'s own personal Agent', async () => {
  const asker = await markedByCard('limited_touched');
  const { a2a, job } = await claimedAgain(asker);
  assert.equal(job?.dispatched?.[0].note, '名單好了');
  assert.deepEqual(await marksOf(asker.id), { limited_touched: true, local_touched: false });
  assert.deepEqual(idsOf(a2a), [erinsSecond.id]);
  await finish(asker);
});

void test('marked during the claim by words from this computer\'s files: that same claim gives no part at all', async () => {
  const asker = await markedByCard('local_touched');
  const { a2a, job } = await claimedAgain(asker);
  assert.equal(job?.dispatched?.[0].note, '名單好了');
  assert.deepEqual(await marksOf(asker.id), { limited_touched: false, local_touched: true });
  assert.equal(a2a, undefined);
  await finish(asker);
});

void test('marked during the claim by words of a run that used this computer\'s files: that same claim gives no part at all', async () => {
  const asker = await markedByCard('local_notes_read');
  const { a2a, job } = await claimedAgain(asker);
  assert.equal(job?.dispatched?.[0].note, '名單好了');
  assert.deepEqual(await marksOf(asker.id), { limited_touched: false, local_touched: false });
  assert.equal((await sql<{ read: boolean }>`select local_notes_read as read from agent_tasks where id = ${asker.id}`
    .execute(admin)).rows[0].read, true);
  assert.equal(a2a, undefined);
  await finish(asker);
});

/** Written here, as only a private conversation has the tools that look people up. */
const lookedUp = (taskId: string) => sql`update agent_tasks set people_touched = true
  where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);

/** Sentences the server's own speech check lets through: with it on, only the mark refuses them below. */
const fixedQuestion = '請問目前進度如何？';
const fixedAnswer = '進行中。';

void test('a task that looked people up asks nobody: its next claim gives no list, and a question it sends is refused', async () => {
  speech.real = true;
  const room = await erinsRoom();
  const asker = await asking(room, 'erin', erinsOwn.id);
  assert.deepEqual(idsOf((await claimedAgain(asker)).a2a), erinsFour(), 'not marked yet');
  await lookedUp(asker.id);
  assert.equal(await checked(asker), null, 'nothing else stops it');
  const before = await said(room);
  assert.equal((await claimedAgain(asker)).a2a, undefined);
  assert.deepEqual(await write(asker, [erinsSecond.id], fixedQuestion), denied('permission'));
  assert.deepEqual(await said(room), before);
  await finish(asker);
  // The same question of a task without the mark goes out.
  const other = await asking(room, 'erin', erinsOwn.id);
  assert.equal((await write(other, [erinsSecond.id], fixedQuestion)).outcome, 'posted');
  assert.equal((await said(room)).length, before.length + 1);
  await finish(other);
});

void test('an answer of a task that looked people up: it keeps the part that only reads, and what it sends is refused', async () => {
  speech.real = true;
  const room = await channel(['carol', 'bob']);
  // Both questions first: an answered one gives Carol's Bridge a run of its own.
  const replies: string[] = [];
  for (let asked = 0; asked < 2; asked += 1) {
    const asker = await asking(room);
    assert.equal((await write(asker, [bobsOwn.id], fixedQuestion)).outcome, 'posted');
    await finish(asker);
    replies.push((await replyTasks(asker.id))[0].id);
  }
  const [marked, other] = replies;
  await lookedUp(marked);
  const { token } = await bridgeOf('bob');
  const answer = async (id: string) =>
    (await events(token, id, [{ type: 'agent_message', to_agent_ids: [], body: fixedAnswer, expects_reply: false }]))[0];
  const before = await said(room);
  assert.deepEqual((await claimed(token, marked)).a2a, { role: 'reply' });
  assert.deepEqual(await answer(marked), denied('permission'));
  assert.deepEqual(await said(room), before);
  await complete(token, marked, '好');
  // The same answer of a task without the mark goes out.
  assert.deepEqual((await claimed(token, other)).a2a, { role: 'reply' });
  assert.equal((await answer(other)).outcome, 'posted');
  assert.equal((await said(room)).length, before.length + 1);
  await complete(token, other, '好');
});

void test('nobody left to list: no part, and no word of why, though the task may ask', async () => {
  const room = await channel(['hank', 'bob'], 'private');
  await spoke(room, 'bob', bobsOwn.id);
  const asker = await asking(room, 'hank', hanksOwn.id);
  assert.deepEqual(await marksOf(asker.id), { limited_touched: true, local_touched: false });
  assert.equal(await checked(asker), null);
  assert.equal(asker.a2a, undefined);
  await finish(asker);
});

// ---- What a posted question answers: how many Agents it did not reach -----------------------------------------------------

/** One event's result, read from the JSON. */
async function rawResult(asker: Asker, event: object) {
  const { status, json } = await bridgeCall(asker.token, '/tasks/' + asker.id + '/events', { events: [event] });
  assert.equal(status, 200, JSON.stringify(json));
  return (json as { results: Record<string, unknown>[] }).results[0];
}

void test('a posted question says how many Agents it did not reach, each counted once: never which, never why', async () => {
  const room = await channel(['carol', 'bob', 'hank']);
  const work = await item();
  await sql`update agents set accept_agent_questions = false where tenant_id = ${tenantId} and id = ${hanksOwn.id}`.execute(admin);
  try {
    // Hank's takes no questions, Erin is not in the channel: one or the other, the answer is the same.
    const cases: [string[], number][] = [[[bobsOwn.id], 0], [[bobsOwn.id, bobsOwn.id], 0], [[bobsOwn.id, hanksOwn.id], 1],
      [[erinsOwn.id, bobsOwn.id], 1], [[hanksOwn.id, bobsOwn.id, hanksOwn.id, erinsOwn.id, bobsOwn.id], 2]];
    for (const [to, count] of cases) {
      for (const event of [{ type: 'agent_message', body: '你的 Agent 知道這件事嗎？', expects_reply: true },
        { type: 'agent_ask', ask: 'ask_blocked', work_item_id: work }]) {
        const asker = await asking(room);
        const result = await rawResult(asker, { ...event, to_agent_ids: to });
        assert.deepEqual(result, { index: 0, outcome: 'posted', message_id: result.message_id, refused_count: count },
          event.type + ' ' + String(to.length));
        await finish(asker);
      }
    }
    // Nobody reached: refused, with no count. An answer or a question that waits has none either.
    const asker = await asking(room);
    assert.deepEqual(await rawResult(asker, { type: 'agent_message', body: '你的 Agent 知道這件事嗎？', expects_reply: true,
      to_agent_ids: [hanksOwn.id, hanksOwn.id] }), denied('not_accepting'));
    speech.gate = { outcome: 'confirm_card', reason: 'money' };
    assert.deepEqual(await rawResult(asker, { type: 'agent_message', body: '請問多少錢？', expects_reply: true,
      to_agent_ids: [bobsOwn.id, hanksOwn.id] }), { index: 0, outcome: 'confirm_card' });
    speech.gate = null;
    await finish(asker);
  } finally {
    await sql`update agents set accept_agent_questions = true where tenant_id = ${tenantId} and id = ${hanksOwn.id}`.execute(admin);
  }
});
