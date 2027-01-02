// A Bridge that got no answer to a batch of task events sends it again under the same number (header Bridge-Batch). The
// batch is carried out once and the second try gets the first answer; an action that was allowed is asked again, and a
// number used for another batch is refused. Computer Use steps and MCP calls: resent-event-batches-steps.integration.ts.
// Shared world: dm-world.ts. Fake data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { bridgePairResult, eventsResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { chatApiError } from '@brain-ripple/contracts/chat';
import { dmApiPaths, levelRaiseList } from '@brain-ripple/contracts/dm';
import { createApp } from '../src/app.ts';
import { withSession } from '../src/db.ts';
import { Orchestrator } from '../src/orchestration.ts';
import {
  access, admin, agent, api, appOptions, bridgeCall, call, claim, complete, db, events, fixtures, heartbeat, orchestrator, people,
  personal, recordingAudit, resolveSession, send, startWorld, sync, task, tenantId, unique, waitUntil,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { settled } from './fga-test.ts';
import { approvalsOf, batchRequest, endAll, kept, numbered, sendBatch } from './numbered-batch.ts';
import type { Running } from './numbered-batch.ts';

type Agent = Awaited<ReturnType<typeof agent>>;
/** Two more Agents of Alice's, which her own Agent hands work to: one that runs on a Bridge, one in the cloud. */
let helper: Agent;
let cloudHelper: Agent;
before(async () => {
  await startWorld();
  helper = await agent('alice', 'personal');
  cloudHelper = await agent('alice', 'personal');
  await sql`update agents set runtime = 'cloud' where tenant_id = ${tenantId} and id = ${cloudHelper.id}`.execute(admin);
});

async function paired(t: TestContext, who: Who) {
  const { status, json } = await call(who, '/bridges', { device_name: unique('Mac') });
  assert.equal(status, 201, JSON.stringify(json));
  const { bridge, token } = bridgePairResult.parse(json);
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [] });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  t.after(async () => {
    await endAll(who);
    await call(who, '/bridges/' + bridge.id, undefined, 'DELETE');
  });
  return { bridgeId: bridge.id, token };
}

/** A running task in this person's direct messages with an Agent, on a Bridge of its own. */
async function running(t: TestContext, who: Who = 'alice', agentId = fixtures.alicesOwn.id, extra: object = {}): Promise<Running> {
  const bridge = await paired(t, who);
  const sent = await send(who, agentId, unique('重送'), { conversation: 'new', ...extra });
  await claim(bridge.token, sent.task.id);
  return { ...bridge, id: sent.task.id };
}

const step: BridgeEvent = { type: 'step', label: '假資料：讀檔' };
const handOff = (to: Agent): BridgeEvent =>
  ({ type: 'handoff_request', to_agent_id: to.id, title: '幫忙', instructions: '假資料：接著做', action_level: 'A0' });
const dispatch = (to: Agent): BridgeEvent =>
  ({ type: 'dispatch_request', to: { kind: 'agent', id: to.id }, title: '整理名單', reason: '請幫忙整理', expected_output: '一份名單' });
const note: BridgeEvent = { type: 'action_request', level: 'A1', action: 'note.write', detail: '假資料' };
const decision: BridgeEvent = {
  type: 'decision_request', question: '先做哪一個？',
  options: [{ id: 'first', label: '先做 A' }, { id: 'second', label: '先做 B', detail: '晚一天' }],
  recommended: { option_id: 'first', reason: 'A 比較快' }, risk: '選 B 會晚一天',
};

const childrenOf = async (taskId: string) => (await sql<{ id: string; status: string; runtime: string }>`select t.id, t.status, t.runtime
  from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
  where t.tenant_id = ${tenantId} and h.parent_task_id = ${taskId} order by t.created_at, t.id`.execute(admin)).rows;
const cardsOf = async (table: 'decision_cards' | 'dispatch_cards', taskId: string) => {
  const column = table === 'decision_cards' ? 'task_id' : 'parent_task_id';
  return (await sql<{ id: string }>`select id from ${sql.table(table)} where tenant_id = ${tenantId}
    and ${sql.ref(column)} = ${taskId}`.execute(admin)).rows.map((row) => row.id);
};
const eventsOf = async (taskId: string) => (await sql<{ n: number }>`select count(*)::int as n from task_events
  where tenant_id = ${tenantId} and task_id = ${taskId}`.execute(admin)).rows[0].n;
const denied = [{ index: 0, outcome: 'denied' }];
const allowed = [{ index: 0, outcome: 'allowed' }];

/** The number was used for something else: 409 with its own code, which a finished task's 409 does not have. */
async function mismatch(on: Pick<Running, 'token' | 'id'>, number: string, list: BridgeEvent[]) {
  const { status, json } = await sendBatch(on, number, list);
  assert.equal(status, 409, JSON.stringify(json));
  assert.equal(chatApiError.parse(json).error.code, 'BATCH_MISMATCH');
}

// ---- Carried out once ----------------------------------------------------------------------------------------------

void test('a batch sent again hands the work over once and gives the same answer', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  const first = await numbered(on, number, [step, handOff(helper)]);
  assert.equal(first[0].outcome, 'allowed', JSON.stringify(first));
  const written = await eventsOf(on.id);
  const again = await numbered(on, number, [step, handOff(helper)]);
  assert.deepEqual((await childrenOf(on.id)).map((child) => child.id), [first[0].task_id]);
  assert.deepEqual(again, first);
  assert.equal(await eventsOf(on.id), written, 'no event is written twice');
});

void test('a batch sent again gives out one dispatch card and gives the same answer', async (t) => {
  // With a company Agent: a direct message with one's own personal Agent is local work, which gives out no dispatch card.
  const on = await running(t, 'alice', fixtures.team.id);
  const number = randomUUID();
  const first = await numbered(on, number, [dispatch(helper)]);
  assert.equal(first[0].outcome, 'created', JSON.stringify(first));
  const again = await numbered(on, number, [dispatch(helper)]);
  assert.deepEqual(await cardsOf('dispatch_cards', on.id), [first[0].card_id]);
  assert.deepEqual(again, first);
});

void test('a question already answered is not asked a second time when its batch is sent again', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  const first = await numbered(on, number, [decision]);
  assert.deepEqual(first, [{ index: 0, outcome: 'pending' }]);
  const [card] = await cardsOf('decision_cards', on.id);
  const answered = await call('alice', api(agentApiPaths.answerDecisionCard(card)), { option_id: 'second', note: '' });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  const again = await numbered(on, number, [decision]);
  assert.deepEqual(await cardsOf('decision_cards', on.id), [card]);
  assert.deepEqual(again, first);
  assert.equal((await task('alice', on.id)).status, 'running');
});

/** An action of Alice's own direct message that she approved, and the event that uses the approval. */
async function approved(on: Running): Promise<BridgeEvent> {
  const mail = { type: 'action_request', level: 'A3', action: 'mail.send', detail: '假資料：週報' } as const;
  const [asked] = await events(on.token, on.id, [mail]);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  assert.ok(asked.approval_id);
  const answer = await call('alice', '/approvals/' + asked.approval_id, { decision: 'approve' });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  // No heartbeat here: it gives the approval to the Bridge that asked, and giving it uses it up.
  return { ...mail, approval_id: asked.approval_id };
}

void test('an approval used by the first try still answers the second, without another card', async (t) => {
  const on = await running(t);
  const mail = await approved(on);
  const number = randomUUID();
  assert.deepEqual(await numbered(on, number, [mail]), allowed);
  const again = await numbered(on, number, [mail]);
  assert.equal(await approvalsOf(on.id), 1);
  assert.deepEqual(again, allowed);
});

void test('two tries of one batch at the same moment on two servers hand the work over once', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  const batch = [handOff(helper)];
  // A second server on the same database: one server takes the events of a task in turn by itself.
  const second = createApp(db, resolveSession, recordingAudit, { ...appOptions,
    orchestrator: new Orchestrator(db, recordingAudit, access, { log: () => undefined, agentQuestions: true }) });
  // Its gate learns the token first.
  const beat = await second.request('/api/bridge/heartbeat', { ...batchRequest(on, number, []),
    body: JSON.stringify({ accounts: personal, running_task_ids: [on.id] }) });
  assert.equal(beat.status, 200, await beat.clone().text());
  const sends = [
    () => sendBatch(on, number, batch),
    async () => {
      const response = await second.request('/api/bridge/tasks/' + on.id + '/events', batchRequest(on, number, batch));
      const json: unknown = await response.json();
      return { status: response.status, json };
    },
  ];
  // Both have read the task and wait at the Bridge's row, the first lock of the route. Then both go on. The row is given
  // free after 10 seconds at the latest.
  const under = await admin.transaction().execute(async (tx) => {
    await sql`select 1 from bridges where tenant_id = ${tenantId} and id = ${on.bridgeId} for update`.execute(tx);
    const both = sends.map((sendOne) => sendOne());
    await waitUntil(async () => {
      const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query like '%from bridges%for update%'`.execute(admin);
      return rows[0].n === 2 ? true : undefined;
    }, 10_000, 'both requests at the lock');
    return { both };
  });
  const answers = await Promise.all(under.both);
  const children = await childrenOf(on.id);
  assert.equal(children.length, 1);
  for (const { status, json } of answers) {
    assert.equal(status, 200, JSON.stringify(json));
    assert.deepEqual(eventsResponse.parse(json).results, [{ index: 0, outcome: 'allowed', task_id: children[0].id }]);
  }
});

void test('an earlier batch sent again after a later one is still known', async (t) => {
  const on = await running(t);
  const [earlier, later] = [randomUUID(), randomUUID()];
  const first = await numbered(on, earlier, [handOff(helper)]);
  const between = await numbered(on, later, [note]);
  const again = await numbered(on, earlier, [handOff(helper)]);
  assert.equal((await childrenOf(on.id)).length, 1);
  assert.deepEqual(again, first);
  assert.deepEqual(await numbered(on, later, [note]), between);
});

void test('a batch without a number is carried out each time it comes', async (t) => {
  const on = await running(t);
  for (const time of ['first', 'second']) {
    assert.equal((await events(on.token, on.id, [handOff(helper)]))[0].outcome, 'allowed', time);
  }
  assert.equal((await childrenOf(on.id)).length, 2);
  assert.equal(await kept(on.id), 0);
  assert.equal((await sendBatch(on, 'batch-1', [step])).status, 400, 'a number is a UUID');
});

void test('nothing is kept of a batch that failed, and its second try does all of it', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  const batch = [handOff(helper), handOff(cloudHelper)];
  const record = recordingAudit.record.bind(recordingAudit);
  let made = 0;
  const broken = t.mock.method(recordingAudit, 'record', async (...args: Parameters<typeof record>) => {
    if (args[1].action === 'handoff.created' && ++made === 2) throw new Error('made up: the second record fails');
    await record(...args);
  });
  assert.equal((await sendBatch(on, number, batch)).status, 500);
  broken.mock.restore();
  assert.equal((await childrenOf(on.id)).length, 0);
  const again = await numbered(on, number, batch);
  assert.equal((await childrenOf(on.id)).length, 2);
  assert.deepEqual(again.map((result) => result.outcome), ['allowed', 'allowed']);
  assert.equal(await kept(on.id), 1);
});

// ---- An allowed action is asked again ------------------------------------------------------------------------------

void test('an allowed action sent again is denied while the task waits for an answer', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  assert.deepEqual(await numbered(on, number, [note]), allowed);
  assert.deepEqual(await numbered(on, randomUUID(), [decision]), [{ index: 0, outcome: 'pending' }]);
  assert.equal((await task('alice', on.id)).status, 'awaiting_decision');
  assert.deepEqual(await numbered(on, number, [note]), denied);
});

void test('an allowed action sent again after more than ten minutes is denied', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  assert.deepEqual(await numbered(on, number, [note]), allowed);
  const older = (minutes: number) => sql`update task_event_batches set created_at = clock_timestamp() - make_interval(mins => ${minutes})
    where tenant_id = ${tenantId} and task_id = ${on.id} and batch_id = ${number}`.execute(admin);
  await older(9);
  assert.deepEqual(await numbered(on, number, [note]), allowed);
  await older(11);
  assert.deepEqual(await numbered(on, number, [note]), denied);
});

void test('an allowed action sent again is denied once its person may only ask the Agent', async (t) => {
  const grants = (level: 'assign' | 'ask') => [{ subject: 'user', user_id: people.carol.id, level }];
  const team = await agent('alice', 'team', grants('assign'), 'inner');
  const on = await running(t, 'carol', team.id, { advanced: { action_level: 'A0' } });
  // From A0 up to A2 with a card, so the task itself goes on when Carol may only ask.
  assert.deepEqual(await events(on.token, on.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '假資料：要改檔案' }]),
    [{ index: 0, outcome: 'pending' }]);
  const raise = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === on.id);
  assert.ok(raise);
  const raised = await call('carol', api(dmApiPaths.decideLevelRaise(raise.id)), { decision: 'approve' });
  assert.equal(raised.status, 200, JSON.stringify(raised.json));
  await heartbeat(on.token, [on.id]);
  const edit: BridgeEvent = { type: 'action_request', level: 'A2', action: 'file.write', detail: 'a.md' };
  const number = randomUUID();
  assert.deepEqual(await numbered(on, number, [edit]), allowed);
  const lowered = await call('alice', '/agents/' + team.id, { grants: grants('ask') }, 'PATCH');
  assert.equal(lowered.status, 200, JSON.stringify(lowered.json));
  await settled(admin, tenantId);
  assert.deepEqual(await numbered(on, number, [edit]), denied);
});

void test('an approved action sent again is denied once its person may no longer approve high-risk actions', async (t) => {
  const on = await running(t);
  const mail = await approved(on);
  const number = randomUUID();
  assert.deepEqual(await numbered(on, number, [mail]), allowed);
  const real = sync.authz.checkTenant.bind(sync.authz);
  const taken = t.mock.method(sync.authz, 'checkTenant', async (...args: Parameters<typeof real>) =>
    args[2] !== 'approve_high_risk' && await real(...args));
  const again = await numbered(on, number, [mail]);
  taken.mock.restore();
  assert.deepEqual(again, denied);
  assert.equal(await approvalsOf(on.id), 1);
});

// ---- A number stands for one batch of one Bridge -------------------------------------------------------------------

void test('a number used again for other text of the screen is refused and nothing is written', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  await numbered(on, number, [{ type: 'text_delta', text: '第一段。' }, step]);
  const written = await eventsOf(on.id);
  await mismatch(on, number, [{ type: 'text_delta', text: '另一段。' }, step]);
  assert.equal(await eventsOf(on.id), written);
});

void test('a number of the Bridge that had the task before is refused from the one that has it now', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  await numbered(on, number, [step]);
  const next = await paired(t, 'alice');
  await sql`update agent_tasks set claimed_by_bridge = ${next.bridgeId} where tenant_id = ${tenantId} and id = ${on.id}`.execute(admin);
  const written = await eventsOf(on.id);
  await mismatch({ token: next.token, id: on.id }, number, [step]);
  assert.equal(await eventsOf(on.id), written);
});

void test('a refused number is logged as one fixed line without anything of the batch', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  await numbered(on, number, [step]);
  const lines: string[] = [];
  t.mock.method(orchestrator, 'log', (line: string) => { lines.push(line); });
  await mismatch(on, number, [{ type: 'step', label: '假資料：別的內容' }]);
  assert.deepEqual(lines, ['[orchestration] refused a batch of task events: its number was used for other content']);
  lines.length = 0;
  const next = await paired(t, 'alice');
  await sql`update agent_tasks set claimed_by_bridge = ${next.bridgeId} where tenant_id = ${tenantId} and id = ${on.id}`.execute(admin);
  await mismatch({ token: next.token, id: on.id }, number, [step]);
  assert.deepEqual(lines, ['[orchestration] refused a batch of task events: its number was used by another Bridge']);
});

// ---- What is kept --------------------------------------------------------------------------------------------------

void test('no answer is kept of a batch with a message or a question to other Agents', async (t) => {
  const on = await running(t);
  const question: BridgeEvent = { type: 'agent_ask', ask: 'ask_blocked', work_item_id: 'wi_' + randomUUID(), to_agent_ids: [helper.id] };
  const message: BridgeEvent = { type: 'agent_message', body: '假資料：請問一下', to_agent_ids: [helper.id] };
  for (const event of [question, message]) {
    const [result] = await numbered(on, randomUUID(), [event]);
    assert.equal(result.outcome, 'denied', JSON.stringify(result));
    assert.equal(await kept(on.id), 0, event.type);
  }
  await numbered(on, randomUUID(), [step]);
  assert.equal(await kept(on.id), 1, 'any other batch is');
});

void test('only the asker of the task reads or adds kept answers, and nobody changes or deletes one', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  await numbered(on, number, [step]);
  const read = (session: { tenantId: string; userId: string }) => withSession(db, session, async (tx) =>
    (await sql`select 1 from task_event_batches where task_id = ${on.id}`.execute(tx)).rows.length);
  const alice = { tenantId, userId: people.alice.id };
  assert.equal(await read(alice), 1);
  assert.equal(await read({ tenantId, userId: people.bob.id }), 0, 'another member');
  assert.equal(await read({ tenantId: 'tnt_other', userId: people.alice.id }), 0, 'another company');
  const refused = (attempt: Promise<unknown>, why: RegExp) => assert.rejects(attempt, (error: { code?: string; message: string }) =>
    error.code === '42501' && why.test(error.message));
  const add = (session: { tenantId: string; userId: string }) => withSession(db, session, (tx) => sql`insert into task_event_batches
    (tenant_id, task_id, batch_id, bridge_id, fingerprint, results)
    values (${tenantId}, ${on.id}, ${randomUUID()}, ${on.bridgeId}, ${'a'.repeat(64)}, '[]'::jsonb)`.execute(tx));
  await refused(add({ tenantId, userId: people.bob.id }), /row-level security/);
  await refused(add({ tenantId: 'tnt_other', userId: people.alice.id }), /row-level security/);
  await refused(withSession(db, alice, (tx) => sql`update task_event_batches set results = '[]'::jsonb
    where task_id = ${on.id}`.execute(tx)), /permission denied/);
  await refused(withSession(db, alice, (tx) => sql`delete from task_event_batches where task_id = ${on.id}`.execute(tx)), /permission denied/);
  await orchestrator.purgeTaskEvents();
  assert.equal(await kept(on.id), 1, 'the task still runs');
});

void test('kept answers go one day after their task ended, never while it is open', async (t) => {
  const [open, recent, old] = [await running(t), await running(t), await running(t)];
  for (const on of [open, recent, old]) {
    await numbered(on, randomUUID(), [step]);
    await sql`update task_event_batches set created_at = clock_timestamp() - interval '2 days'
      where tenant_id = ${tenantId} and task_id = ${on.id}`.execute(admin);
  }
  for (const [on, hours] of [[recent, 23], [old, 25]] as const) {
    await complete(on.token, on.id, '好了');
    await sql`update agent_tasks set finished_at = clock_timestamp() - make_interval(hours => ${hours})
      where tenant_id = ${tenantId} and id = ${on.id}`.execute(admin);
  }
  await orchestrator.purgeTaskEvents();
  assert.deepEqual([await kept(open.id), await kept(recent.id), await kept(old.id)], [1, 1, 0]);
});

// ---- The text of the screen ----------------------------------------------------------------------------------------

void test('text sent again is written once and a key cut between two batches stays masked', async (t) => {
  const on = await running(t);
  const key = 'sk-proj-' + 'FAKEa1B2c3D4e5F6_-'.repeat(4);
  const half = key.length / 2;
  const text = (value: string): BridgeEvent[] => [{ type: 'text_delta', text: value }];
  const early = randomUUID();
  await numbered(on, early, text('第一段。'));
  await numbered(on, randomUUID(), text('設定：' + key.slice(0, half)));
  // The first batch comes again while the start of the key is held back.
  await numbered(on, early, text('第一段。'));
  await numbered(on, randomUUID(), text(key.slice(half) + '\n好了。'));
  await complete(on.token, on.id, '完成');
  const stored = (await sql<{ text: string }>`select payload->>'text' as text from task_events
    where tenant_id = ${tenantId} and task_id = ${on.id} and type = 'text_delta' order by seq`.execute(admin)).rows.map((row) => row.text);
  assert.equal(stored.join(''), '第一段。設定：[已遮蔽]\n好了。');
});

// ---- What comes after the answer -----------------------------------------------------------------------------------

/** The first try is carried out and stored, then the server stops before it starts anything in the cloud. */
async function cutShort(t: TestContext, on: Running, number: string, batch: BridgeEvent[]) {
  const stopped = t.mock.method(orchestrator.cloud, 'start', () => { throw new Error('made up: the server stops here'); });
  assert.equal((await sendBatch(on, number, batch)).status, 500);
  stopped.mock.restore();
}
/** The tasks the cloud runner is asked to start from now on; it does start them. */
function startedIn(t: TestContext) {
  const real = orchestrator.cloud.start.bind(orchestrator.cloud);
  const ids: string[] = [];
  t.mock.method(orchestrator.cloud, 'start', (...args: Parameters<typeof real>) => {
    ids.push(args[1]);
    real(...args);
  });
  return ids;
}

void test('a cloud task that the first try left waiting is started by the second', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  await cutShort(t, on, number, [handOff(cloudHelper)]);
  const [child] = await childrenOf(on.id);
  assert.deepEqual([child.status, child.runtime], ['queued', 'cloud']);
  const started = startedIn(t);
  const again = await numbered(on, number, [handOff(cloudHelper)]);
  assert.deepEqual(started, [child.id]);
  assert.deepEqual(again, [{ index: 0, outcome: 'allowed', task_id: child.id }]);
  await orchestrator.cloud.idle();
  assert.notEqual((await childrenOf(on.id))[0].status, 'queued');
  await numbered(on, number, [handOff(cloudHelper)]);
  assert.deepEqual(started, [child.id], 'not once it has run');
});

void test('a task handed to a Bridge is not started in the cloud when its batch is sent again', async (t) => {
  const on = await running(t);
  const number = randomUUID();
  const started = startedIn(t);
  await numbered(on, number, [handOff(helper)]);
  const [child] = await childrenOf(on.id);
  assert.deepEqual([child.status, child.runtime], ['queued', 'bridge']);
  await numbered(on, number, [handOff(helper)]);
  assert.deepEqual(started, []);
  await orchestrator.cloud.idle();
  assert.equal((await childrenOf(on.id))[0].status, 'queued');
});

void test('a dispatch card that the first try left without its task gets it from the second', async (t) => {
  // Carol's: automatic dispatches are counted for each person and hour.
  const [mine, cloud] = [await agent('carol', 'personal'), await agent('carol', 'personal')];
  await sql`update agents set runtime = 'cloud' where tenant_id = ${tenantId} and id = ${cloud.id}`.execute(admin);
  // With a company Agent, as her own one's work is local and gives out no dispatch card.
  const on = await running(t, 'carol', fixtures.team.id);
  const number = randomUUID();
  const batch = [handOff(cloud), dispatch(mine)];
  await cutShort(t, on, number, batch);
  const [card] = await cardsOf('dispatch_cards', on.id);
  assert.ok(card, 'the first try stored the card');
  const again = await numbered(on, number, batch);
  const { rows } = await sql`select 1 from agent_tasks where tenant_id = ${tenantId} and dispatch_card_id = ${card}`.execute(admin);
  assert.equal(rows.length, 1);
  assert.equal(again[1].card_id, card);
});
