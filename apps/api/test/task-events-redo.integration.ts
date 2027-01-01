import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { eventsResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { withSession } from '../src/db.ts';
import type { DbSession, DbTransaction } from '../src/db.ts';
import {
  db, admin, tenantId, people, orchestrator, call, bridgeCall, waitUntil, agent, send, rawBridge, claim, events, complete,
  completeOk, fixtures, unique, card, scope,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { settled } from './fga-test.ts';
import { clearOfTheHour } from './hour-edge.ts';

// POST /tasks/:id/events writes a batch in one transaction, and redoes it once when Postgres asks for it.

// Agent questions are counted by the hour: never across a turn.
beforeEach(() => clearOfTheHour());

const redoable = '40P01';
const serialization = '40001';

/** A key in two halves, as a stream may cut it: neither half is stored, only the mask in place of the whole. */
const half = 'FAKEa1B2c3D4e5F6';
const key = 'sk-' + half.repeat(2);
const firstPiece = '金鑰是 sk-' + half;
const secondPiece = half + '，請換掉。';
const storedPieces = ['金鑰是 ', '[已遮蔽]，請換掉。'];

const bridges = new Map<Who, Awaited<ReturnType<typeof rawBridge>>>();
const bridgeOf = async (who: Who) => {
  const known = bridges.get(who);
  if (known) return known;
  const made = await rawBridge(who);
  bridges.set(who, made);
  return made;
};

const post = (token: string, taskId: string, list: BridgeEvent[]) =>
  bridgeCall(token, '/tasks/' + taskId + '/events', { events: list });

/** Work of Carol's that runs on her Bridge. */
async function running(agentId = fixtures.carolsOwn.id) {
  const { task } = await send('carol', agentId, unique('整理設定'));
  const { token } = await bridgeOf('carol');
  await claim(token, task.id);
  return { id: task.id, token };
}

const errorCode = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'none';

/**
 * How each transaction of these people's requests ended while `work` ran, in order: null, or the error's code. codes:
 * Postgres ends the first ones with these errors, once everything in them is written. between: runs after a transaction
 * failed and before its request goes on.
 */
async function watch<T>(who: Who[], work: () => Promise<T>, over: { codes?: string[]; between?: () => Promise<void> } = {}) {
  const ended: Partial<Record<Who, (string | null)[]>> = {};
  const codes = [...over.codes ?? []];
  const run = orchestrator.run.bind(orchestrator);
  orchestrator.run = async <R>(session: DbSession, operation: (tx: DbTransaction) => Promise<R>) => {
    const name = who.find((person) => people[person].id === session.userId);
    if (!name) return run(session, operation);
    const mine = ended[name] ??= [];
    try {
      const result = await run(session, async (tx) => {
        const written = await operation(tx);
        const code = codes.shift();
        if (code) {
          await sql.raw(`do $$ begin raise exception 'ended by the test' using errcode = '${code}'; end $$`).execute(tx);
        }
        return written;
      });
      mine.push(null);
      return result;
    } catch (error) {
      mine.push(errorCode(error));
      await over.between?.();
      throw error;
    }
  };
  try {
    return { result: await work(), ended };
  } finally {
    Reflect.deleteProperty(orchestrator, 'run');
  }
}

/** The session that waits in a statement containing `text` for a lock the session `holder` has. */
const waiting = (holder: number, text: string) => waitUntil(async () => (await sql<{ pid: number }>`select pid
  from pg_stat_activity where ${holder}::int = any(pg_blocking_pids(pid)) and query like ${'%' + text + '%'}`
  .execute(admin)).rows.at(0)?.pid, 10_000, 'a wait in: ' + text);

/**
 * Until this session has waited well past the time after which Postgres looks at a wait. It looks once in each wait,
 * so of two sessions the one that is past it goes on: which of them runs again does not depend on luck.
 */
const pastItsCheck = (pid: number) => waitUntil(async () => (await sql`select from pg_locks where pid = ${pid}::int
  and not granted and clock_timestamp() - waitstart > 3 * current_setting('deadlock_timeout')::interval`
  .execute(admin)).rows.length > 0 ? true : undefined, 30_000, 'the wait to last long enough');

const textPieces = async (taskId: string) => (await sql<{ text: string }>`select payload->>'text' as text from task_events
  where task_id = ${taskId} and type = 'text_delta' order by seq`.execute(admin)).rows.map((row) => row.text);
const auditOf = async (objectId: string, action: string) => (await sql<{ metadata: unknown }>`select metadata
  from audit_records where tenant_id = ${tenantId} and object_id = ${objectId} and action = ${action} order by seq`
  .execute(admin)).rows.map((row) => row.metadata);
const maskedKeys = (count: number) => [{ source: 'bridge_events', masked: [{ rule: 'sk', count }] }];
const statusOf = async (taskId: string) => (await sql<{ status: string; error_kind: string | null }>`select status, error_kind
  from agent_tasks where id = ${taskId}`.execute(admin)).rows.at(0);

/** Carol's Agent asks Bob's in a channel. Both tasks run, and Bob's has sent the first half of a key as text. */
async function asking() {
  const bobsOwn = await agent('bob', 'personal');
  await sql`update agents set accept_agent_questions = true where id = ${bobsOwn.id}`.execute(admin);
  const made = await call('alice', '/channels', { name: unique('redo'), visibility: 'public',
    member_ids: [people.bob.id, people.carol.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const room = channelRecord.parse(made.json).id;
  const said = await call('carol', '/channels/' + room + '/messages', { topic: '測試', body: '請問一下其他 Agent' });
  assert.equal(said.status, 201, JSON.stringify(said.json));

  const session = { tenantId, userId: people.carol.id };
  const asker = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId: fixtures.carolsOwn.id, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0',
    dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: room, topic: '測試', message_id: messageRecord.parse(said.json).id },
    context: { message_ids: [], source_ids: [] }, workOrigin: 'channel',
  }));
  const carol = await bridgeOf('carol');
  await claim(carol.token, asker.id);
  const [asked] = await events(carol.token, asker.id, [{ type: 'agent_message', to_agent_ids: [bobsOwn.id],
    body: '你的 Agent 知道這件事嗎？', expects_reply: true }]);
  assert.equal(asked.outcome, 'posted', JSON.stringify(asked));
  const question = asked.message_id ?? '';
  const reply = (await sql<{ id: string }>`select id from agent_tasks where a2a_message_id = ${question}
    and agent_id = ${bobsOwn.id}`.execute(admin)).rows.at(0)?.id ?? '';
  const bob = await bridgeOf('bob');
  await claim(bob.token, reply);
  await events(bob.token, reply, [{ type: 'text_delta', text: firstPiece }]);
  return {
    room, question, asker: asker.id, reply,
    /** The answer, in one batch with the other half of the key. */
    answer: () => post(bob.token, reply, [{ type: 'text_delta', text: secondPiece },
      { type: 'agent_message', to_agent_ids: [], body: '我知道' }]),
    /** The end of the asking task. */
    end: () => bridgeCall(carol.token, '/tasks/' + asker.id + '/complete', { ...completeOk, text: '好', summary: '好' }),
  };
}

/** The asking task succeeded, and the answer, its records, its text and the run that sums it up are there once. */
async function answeredOnce({ room, question, asker, reply }: Awaited<ReturnType<typeof asking>>, json: unknown) {
  assert.equal((await statusOf(asker))?.status, 'succeeded');

  // One answer in the channel, one audit record of it.
  const [posted] = eventsResponse.parse(json).results;
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const answers = (await sql<{ id: string }>`select id from messages where channel_id = ${room} and task_id = ${reply}`
    .execute(admin)).rows.map((row) => row.id);
  assert.deepEqual(answers, [posted.message_id]);
  assert.equal((await auditOf(reply, 'a2a.replied')).length, 1);
  assert.equal((await auditOf(answers[0], 'message.created')).length, 1);

  // One run that sums the answers up, for the Agent that asked.
  const runs = (await sql<{ id: string }>`select id from agent_tasks where a2a_message_id = ${question}
    and agent_id = ${fixtures.carolsOwn.id}`.execute(admin)).rows.map((row) => row.id);
  assert.equal(runs.length, 1);
  assert.deepEqual((await sql`select expected, replied, merged_task_id from agent_ask_groups where message_id = ${question}`
    .execute(admin)).rows, [{ expected: 1, replied: 1, merged_task_id: runs[0] }]);

  // The text of the same batch: once, the key masked whole and counted once.
  assert.deepEqual(await textPieces(reply), storedPieces);
  assert.deepEqual(await auditOf(reply, 'task.secret_masked'), maskedKeys(1));

  const { token } = await bridgeOf('carol');
  assert.match((await claim(token, runs[0])).prompt, /1 個裡 1 個回覆/);
  await complete(token, runs[0], '好');
  await complete((await bridgeOf('bob')).token, reply, '好');
}

void test('an answer whose batch is redone is posted once and summed up once', async () => {
  const work = await asking();
  const { result: { answered, completed }, ended } = await watch(['bob', 'carol'], async () => {
    const gate = await admin.startTransaction().execute();
    let released: Promise<void> | undefined;
    const release = () => (released ??= gate.rollback().execute());
    const sent: Promise<unknown>[] = [];
    try {
      const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid from agent_ask_groups
        where message_id = ${work.question} for update`.execute(gate)).rows[0];
      // 1. The answer stops at the gate.
      const answering = work.answer();
      sent.push(answering);
      const answer = await waiting(pid, 'br_post_agent_reply');
      // 2. The end of the asking task waits for the answer.
      const ending = work.end();
      sent.push(ending);
      await pastItsCheck(await waiting(answer, 'select id from channels where tenant_id'));
      // 3. The gate opens and the answer goes on. Its batch is the one that is redone.
      await release();
      return { answered: await answering, completed: await ending };
    } finally {
      await release();
      await Promise.allSettled(sent);
    }
  });

  assert.equal(ended.bob?.[0], redoable, 'how each try ended: ' + JSON.stringify(ended));
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.equal(completed.status, 204, JSON.stringify(completed.json));
  assert.deepEqual(ended, { bob: [redoable, null], carol: [null] });
  await answeredOnce(work, answered.json);
});

void test('an asking task whose end is sent again ends once, and the answer beside it is posted once', async () => {
  const work = await asking();
  const { result: { answered, first, again }, ended } = await watch(['bob', 'carol'], async () => {
    let reached: (pid: number) => void = () => undefined;
    const holding = new Promise<number>((resolve) => { reached = resolve; });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const finish = orchestrator.finish.bind(orchestrator);
    orchestrator.finish = async (...args) => {
      if (args[2].id === work.asker) {
        reached((await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(args[0])).rows[0].pid);
        await gate;
      }
      await finish(...args);
    };
    const sent: Promise<unknown>[] = [];
    try {
      // 1. The end of the asking task stops at the gate.
      const ending = work.end();
      sent.push(ending);
      const asker = await Promise.race([holding, ending.then(({ status }) => assert.fail('ended with ' + String(status)))]);
      // 2. The answer waits for the end.
      const answering = work.answer();
      sent.push(answering);
      await pastItsCheck(await waiting(asker, 'br_post_agent_reply'));
      // 3. The gate opens and the end goes on. It is the one that has to be sent again.
      release();
      const first = await ending;
      const answered = await answering;
      // A Bridge sends the end of a task again by itself.
      return { answered, first, again: await work.end() };
    } finally {
      release();
      await Promise.allSettled(sent);
      Reflect.deleteProperty(orchestrator, 'finish');
    }
  });

  assert.equal(ended.carol?.[0], redoable, 'how each end ended: ' + JSON.stringify(ended));
  assert.equal(first.status, 503, JSON.stringify(first.json));
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.equal(again.status, 204, JSON.stringify(again.json));
  assert.deepEqual(ended, { bob: [null], carol: [redoable, null] });
  await answeredOnce(work, answered.json);
});

void test('a redone batch continues from the text kept before it: a key cut in two is still masked whole', async () => {
  const work = await running();
  await events(work.token, work.id, [{ type: 'text_delta', text: firstPiece }]);
  const { result, ended } = await watch(['carol'], () => post(work.token, work.id, [{ type: 'text_delta', text: secondPiece }]),
    { codes: [redoable] });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(ended.carol, [redoable, null]);
  assert.deepEqual(await textPieces(work.id), storedPieces);
  await complete(work.token, work.id, '好');
});

void test('a redone batch counts each masked key once', async () => {
  const work = await running();
  const { result, ended } = await watch(['carol'], () => post(work.token, work.id, [{ type: 'step', label: '讀取 ' + key },
    { type: 'text_delta', text: key + '，請換掉。' }]), { codes: [redoable] });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(ended.carol, [redoable, null]);
  assert.deepEqual(await auditOf(work.id, 'task.secret_masked'), maskedKeys(2));
  await complete(work.token, work.id, '好');
});

void test('a redone batch starts the cloud Agent it hands work to once', async () => {
  const made = await call('carol', '/agents', { kind: 'personal', name: unique('雲端').slice(0, 60),
    system_prompt: '你是測試 Agent。', runtime: 'cloud', model: { engine: 'claude', model: '' }, scope, capability: card });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  await settled(admin, tenantId);
  const work = await running();
  const started: string[] = [];
  orchestrator.cloud.start = (_session, taskId) => { started.push(taskId); };
  try {
    const { result, ended } = await watch(['carol'], () => post(work.token, work.id, [{ type: 'handoff_request',
      to_agent_id: agentDetail.parse(made.json).id, title: '幫忙', instructions: '接著做', action_level: 'A0' }]),
    { codes: [redoable] });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.deepEqual(ended.carol, [redoable, null]);
    const [handed] = eventsResponse.parse(result.json).results;
    assert.equal(handed.outcome, 'allowed', JSON.stringify(handed));
    assert.deepEqual(started, [handed.task_id]);
    const kept = await sql`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
      where h.parent_task_id = ${work.id}`.execute(admin);
    assert.deepEqual(kept.rows, [{ id: handed.task_id }]);
  } finally {
    Reflect.deleteProperty(orchestrator.cloud, 'start');
  }
  const session = { tenantId, userId: people.carol.id };
  for (const id of started) {
    await withSession(db, session, (tx) => sql`update agent_tasks set status = 'cancelled' where id = ${id}`.execute(tx));
  }
  await complete(work.token, work.id, '好');
});

void test('a redone batch asks again whether the person may use the Agent', async () => {
  const team = await agent('alice', 'team', [{ subject: 'user', user_id: people.carol.id, level: 'assign' }], 'outer');
  const work = await running(team.id);
  const batch: BridgeEvent[] = [{ type: 'text_delta', text: '第一段。' }];
  const { result, ended } = await watch(['carol'], () => post(work.token, work.id, batch), {
    codes: [redoable],
    async between() {
      const withdrawn = await call('alice', '/agents/' + team.id,
        { excluded: [{ subject: 'user', user_id: people.carol.id }] }, 'PATCH');
      assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.json));
      await settled(admin, tenantId);
    },
  });
  assert.equal(result.status, 403, JSON.stringify(result.json));
  assert.deepEqual(ended.carol, [redoable, null]);
  assert.deepEqual(await textPieces(work.id), []);
  assert.deepEqual(await statusOf(work.id), { status: 'failed', error_kind: 'permission' });
});

void test('a batch that Postgres ends for another reason is not redone', async () => {
  const work = await running();
  const { result, ended } = await watch(['carol'], () => post(work.token, work.id, [{ type: 'text_delta', text: '第一段。' }]),
    { codes: [serialization] });
  assert.equal(result.status, 503, JSON.stringify(result.json));
  assert.deepEqual(ended.carol, [serialization]);
  assert.deepEqual(await textPieces(work.id), []);
  await complete(work.token, work.id, '好');
});

void test('a batch is redone only once; sent again, it is masked with the text kept before it', async () => {
  const work = await running();
  await events(work.token, work.id, [{ type: 'text_delta', text: firstPiece }]);
  const batch: BridgeEvent[] = [{ type: 'text_delta', text: secondPiece }];
  const { result, ended } = await watch(['carol'], () => post(work.token, work.id, batch), { codes: [redoable, redoable] });
  assert.equal(result.status, 503, JSON.stringify(result.json));
  assert.deepEqual(ended.carol, [redoable, redoable]);
  assert.deepEqual(await textPieces(work.id), storedPieces.slice(0, 1));
  // The text kept before the batch is still there: the same batch sent again is masked with it.
  await events(work.token, work.id, batch);
  assert.deepEqual(await textPieces(work.id), storedPieces);
  await complete(work.token, work.id, '好');
});
