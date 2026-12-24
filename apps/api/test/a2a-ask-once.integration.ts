// One question to other Agents for each task: what counts as asked (a message, removed or not; a card, whatever became of
// it), what does not (the server's answers, the fixed sentence of a held draft, a question nobody took, another task), and
// where it is looked up (the claim, every question sent, the approval of a held one). A task goes back to the queue here as
// after a Bridge that went away, and the same Bridge claims it again. Shared world: dm-world.ts. Fake data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { decisionCardList, decisionCardReleaseResult } from '@brain-ripple/contracts/a2a';
import { bridgeTaskA2a, claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeTaskA2a } from '@brain-ripple/contracts/bridge';
import { channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { askRefusal } from '../src/a2a-asking.ts';
import type { AskingTask, AskUse } from '../src/a2a-asking.ts';
import { createApp } from '../src/app.ts';
import { withSession } from '../src/db.ts';
import { Orchestrator, readTaskRow } from '../src/orchestration.ts';
import {
  db, admin, tenantId, people, orchestrator, access, appOptions, recordingAudit, resolveSession, call, bridgeCall, agent,
  rawBridge, events, complete, completeOk, fixtures, auditFor, unique, startWorld, speech, waitUntil,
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

/** A public, internal channel with these members, made by Alice. */
async function channel(members: Who[] = ['carol', 'bob']) {
  const made = await call('alice', '/channels', { name: unique('a2a-once'), visibility: 'public', data_level: 'internal',
    member_ids: members.map((member) => people[member].id) });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return channelRecord.parse(made.json).id;
}
/** A person's message. The database's own limit on round trips in a thread starts from it again. */
const say = async (room: string) => {
  const posted = await call('carol', '/channels/' + room + '/messages', { topic: '測試', body: '請問一下其他 Agent' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  return messageRecord.parse(posted.json).id;
};
const freshCounts = () => sql`delete from agent_usage_counters where tenant_id = ${tenantId}`.execute(admin);

interface Task { id: string; token: string }
const claimed = async ({ id, token }: Task) => {
  const job = await waitUntil(async () => {
    const { json } = await bridgeCall(token, '/claim', {});
    const { task } = json as { task?: Record<string, unknown> | null };
    return task?.task_id === id ? task : undefined;
  }, 10_000, 'claim ' + id);
  assert.ok(claimResponse.parse({ task: job }).task);
  return 'a2a' in job ? bridgeTaskA2a.parse(job.a2a) : undefined;
};

interface Asker extends Task { bridgeId: string; a2a: BridgeTaskA2a | undefined }
/** Carol's running channel task, started by her own message there. Every count starts from nothing. */
async function asking(room: string, agentId: string = fixtures.carolsOwn.id): Promise<Asker> {
  await freshCounts();
  const session = sessionOf('carol');
  const root = await say(room);
  const { id } = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: room, topic: '測試', message_id: root },
    context: { message_ids: [], source_ids: [] }, workOrigin: 'channel',
  }));
  const bridge = await bridgeOf('carol');
  return { id, token: bridge.token, bridgeId: bridge.id, a2a: await claimed({ id, token: bridge.token }) };
}
/** As after a Bridge that went away: the task waits for one, and the same one claims it again. What the claim says. */
async function claimedAgain(asker: Asker) {
  await sql`update agent_tasks set status = 'waiting_bridge', claimed_by_bridge = null, finished_at = null
    where tenant_id = ${tenantId} and id = ${asker.id}`.execute(admin);
  return claimed(asker);
}
/** The AI quota on her computer runs out: the task waits, is not given out before its time, and is claimed again then. */
async function claimedAfterQuota(asker: Asker) {
  const parked = await bridgeCall(asker.token, '/tasks/' + asker.id + '/complete', { ...completeOk, status: 'waiting_quota',
    error_kind: 'quota', retry_at: new Date(Date.now() + 60_000).toISOString(), text: '額度用完', summary: '' });
  assert.equal(parked.status, 204, JSON.stringify(parked.json));
  assert.equal(await statusOf(asker), 'waiting_quota');
  const early = claimResponse.parse((await bridgeCall(asker.token, '/claim', {})).json).task;
  assert.notEqual(early?.task_id, asker.id, 'not before its time');
  await sql`update agent_tasks set retry_at = now() - interval '1 second' where tenant_id = ${tenantId} and id = ${asker.id}`
    .execute(admin);
  const a2a = await claimed(asker);
  assert.equal(await statusOf(asker), 'running');
  return a2a;
}
const finish = (task: Task) => complete(task.token, task.id, '好');

/** The check itself, on the task as it is now with these values instead. Null: it may ask. */
const checked = (asker: Asker, use: AskUse = { kind: 'claim' }, over: Partial<Pick<AskingTask, 'status'>> = {}) =>
  withSession(db, sessionOf('carol'), async (tx) => {
    const row = await readTaskRow(tx, sessionOf('carol'), asker.id);
    assert.ok(row);
    return askRefusal({ agentQuestions: true }, tx, sessionOf('carol'), { ...row, ...over }, asker.bridgeId, use);
  });

const price = '請問這張報價是 50 萬嗎？';
const message = (to: string[], body = '你的 Agent 知道這件事嗎？') =>
  ({ type: 'agent_message' as const, to_agent_ids: to, body, expects_reply: to.length > 0 });
const fixed = (code: string, itemId: string, to: string[] = [bobsOwn.id]) =>
  ({ type: 'agent_ask' as const, ask: code, work_item_id: itemId, to_agent_ids: to });
const write = async (task: Task, to: string[] = [bobsOwn.id], body?: string) =>
  (await events(task.token, task.id, [message(to, body)]))[0];
const ask = async (task: Task, code: string, itemId: string) => (await events(task.token, task.id, [fixed(code, itemId)]))[0];
const denied = (kind: string, index = 0) => ({ index, outcome: 'denied', error_kind: kind });
const note = { type: 'text' as const, text: '同一批的進度' };
async function item() {
  const id = 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level, updated_at)
    values (${id}, ${tenantId}, '整理名單', '假資料', ${people.bob.id}, 'in_progress', ${people.bob.id}, 'internal', now())`
    .execute(admin);
  return id;
}

const said = async (room: string) => (await sql<{ id: string }>`select id from messages where channel_id = ${room}
  and kind = 'agent_message' order by seq`.execute(admin)).rows.map((row) => row.id);
/** The questions of a task in the channel: not its notices, the fixed sentence of a held draft or the server's answers. */
const questionsOf = async (asker: Asker) => (await sql<{ id: string }>`select id from messages where tenant_id = ${tenantId}
  and task_id = ${asker.id} and kind = 'agent_message' and agent_lock is null and reply_to is null order by seq`.execute(admin))
  .rows.map((row) => row.id);
const notesOf = async (asker: Asker) => (await sql<{ text: string }>`select payload ->> 'text' as text from task_events
  where tenant_id = ${tenantId} and task_id = ${asker.id} and type = 'text' order by id`.execute(admin)).rows.map((row) => row.text);
const statusOf = async (asker: Asker) => (await sql<{ status: string }>`select status from agent_tasks
  where tenant_id = ${tenantId} and id = ${asker.id}`.execute(admin)).rows[0].status;
const refusals = (taskId: string) => auditFor(taskId)
  .filter((entry) => entry.action === 'a2a.dispatched' || entry.action === 'a2a.asked')
  .map((entry) => entry.metadata as { decision: string; reason: string | null; agent_id?: string | null })
  .filter(({ decision }) => decision === 'refused')
  .map(({ reason, agent_id }) => [reason, agent_id ?? null]);
/** The refusals the audit table itself holds: written, not only asked for. */
const recorded = async (action: string, objectId: string) => (await sql<{ metadata: Record<string, unknown> }>`
  select metadata from audit_records where tenant_id = ${tenantId} and action = ${action} and object_id = ${objectId}
    and metadata ->> 'decision' = 'refused' order by seq`.execute(admin)).rows.map((row) => row.metadata);

/** An Agent message written here, in the database only: of this Agent and this task. */
async function written(room: string, taskId: string, who: Who, agentId: string, over: { asks?: boolean; replyTo?: string } = {}) {
  const id = 'msg_' + randomUUID();
  await sql`with place as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}
      returning last_seq)
    insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id, task_id,
      expects_reply, reply_to, depth)
    select ${id}, ${tenantId}, ${room}, last_seq, '測試', '假資料', ${people[who].id}, 'agent_message', ${agentId},
      ${people[who].id}, ${taskId}, ${over.asks ?? false}::boolean, ${over.replyTo ?? null}::text,
      ${over.replyTo === undefined ? 1 : 2}::smallint from place`.execute(admin);
  return id;
}

/** The task's cards, oldest first, as Carol sees them. */
async function cardsOf(asker: Asker) {
  const { status, json } = await call('carol', '/decision-cards');
  assert.equal(status, 200, JSON.stringify(json));
  return decisionCardList.parse(json).items.filter((row) => row.task_id === asker.id).reverse();
}
/** The question about a price, held: the card that waits for Carol. The server's own speech check stays on. */
async function held(asker: Asker, to: string[] = [bobsOwn.id]) {
  speech.real = true;
  assert.deepEqual(await write(asker, to, price), { index: 0, outcome: 'confirm_card' });
  const card = (await cardsOf(asker)).at(-1);
  assert.ok(card);
  assert.equal(card.status, 'pending');
  await freshCounts();
  return card.id;
}
const answered = async (cardId: string, option: string) => (await call('carol', '/decision-cards/' + cardId, { option_id: option })).status;
async function choose(cardId: string, option: 'revise' | 'discard') {
  assert.equal(await answered(cardId, option), 200, option);
  speech.real = false;
}
/** The approval's answer: why it did not go out (undefined: it did) and the card's status. */
async function approved(cardId: string) {
  const done = await call('carol', '/decision-cards/' + cardId + '/release', { body: '好了嗎？' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const result = decisionCardReleaseResult.parse(done.json);
  return [result.refused, result.card.status];
}
const expired = async (asker: Asker, cardId: string) => {
  await sql`update decision_cards set due_at = now() - interval '1 minute' where id = ${cardId}`.execute(admin);
  assert.equal((await cardsOf(asker)).at(-1)?.status, 'expired');
};

beforeEach(() => clearOfTheHour());
// A test that failed may leave a task waiting, which the next claim would get first, or a speech check set.
beforeEach(async () => {
  Object.assign(speech, { gate: null, real: false });
  await sql`update agent_tasks set status = 'cancelled' where tenant_id = ${tenantId}
    and status in ('queued', 'waiting_bridge', 'waiting_quota')
    and origin_user_id in (${sql.join(Object.values(people).map((person) => person.id))})`.execute(admin);
});

void test('setup: Bob\'s Agent takes questions, Hank\'s does not', async () => {
  await startWorld();
  bobsOwn = await agent('bob', 'personal');
  hanksOwn = await agent('hank', 'personal');
  await sql`update agents set accept_agent_questions = true where tenant_id = ${tenantId} and id = ${bobsOwn.id}`.execute(admin);
  await sql`update agents set accept_agent_questions = false where tenant_id = ${tenantId} and id = ${hanksOwn.id}`.execute(admin);
});

// ---- A message counts ----------------------------------------------------------------------------------------------------

void test('a removed question still counts: the next claim gives no part, and a question sent anyway is refused', async () => {
  const room = await channel();
  const asker = await asking(room);
  assert.equal(asker.a2a?.role, 'ask');
  const sent = await write(asker);
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  const removal = await call('alice', '/messages/' + String(sent.message_id) + '/removal', { reason: 'other' });
  assert.equal(removal.status, 201, JSON.stringify(removal.json));
  const done = await call('bob', '/message-removals/' + (removal.json as { id: string }).id + '/decision', { decision: 'confirm' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const gone = await sql<{ id: string }>`select id from messages where id = ${sent.message_id} and deleted_at is not null`.execute(admin);
  assert.equal(gone.rows.length, 1);
  assert.equal(await claimedAgain(asker), undefined);
  await freshCounts();
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.deepEqual(await questionsOf(asker), [sent.message_id]);
  await finish(asker);
});

void test('the same free question sent again after a lost answer is not posted twice', async () => {
  const room = await channel();
  const asker = await asking(room);
  const first = await write(asker);
  assert.equal(first.outcome, 'posted', JSON.stringify(first));
  await freshCounts();
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.deepEqual(await said(room), [first.message_id]);
  await finish(asker);
});

void test('the same fixed question sent again after a lost answer is not posted twice', async () => {
  const room = await channel();
  const asker = await asking(room);
  const work = await item();
  const first = await ask(asker, 'ask_blocked', work);
  assert.equal(first.outcome, 'posted', JSON.stringify(first));
  await freshCounts();
  assert.deepEqual(await ask(asker, 'ask_blocked', work), denied('thread_limit'));
  assert.deepEqual(await said(room), [first.message_id]);
  await finish(asker);
});

void test('two connections ask at the same moment: one question is posted, the other is refused', async () => {
  const room = await channel();
  const asker = await asking(room);
  // A second server on the same database: one server takes the events of a task in turn by itself.
  const second = createApp(db, resolveSession, recordingAudit, { ...appOptions,
    orchestrator: new Orchestrator(db, recordingAudit, access, { log: () => undefined, agentQuestions: true }),
    agentSpeechGate: (_tx, _session, _task, body) => Promise.resolve({ outcome: 'allow', body, level: 'internal', mentions: [] }) });
  const sends = [
    () => events(asker.token, asker.id, [message([bobsOwn.id])]),
    async () => {
      const response = await second.request('/api/bridge/tasks/' + asker.id + '/events', {
        method: 'POST', headers: { authorization: 'Bearer ' + asker.token, 'content-type': 'application/json' },
        body: JSON.stringify({ events: [message([bobsOwn.id])] }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return eventsResponse.parse(await response.json()).results;
    },
  ];
  // Both have read the task and wait at the Bridge's row, the first lock of the route. Then both go on.
  const under = await admin.transaction().execute(async (tx) => {
    await sql`select 1 from bridges where tenant_id = ${tenantId} and id = ${asker.bridgeId} for update`.execute(tx);
    const both = sends.map((send) => send());
    await waitUntil(async () => {
      const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query like '%from bridges%for update%'`.execute(admin);
      return rows[0].n === 2 ? true : undefined;
    }, 10_000, 'both requests at the lock');
    return { both };
  });
  const results = (await Promise.all(under.both)).map(([result]) => result);
  assert.deepEqual(results.map((result) => result.outcome).sort(), ['denied', 'posted'], JSON.stringify(results));
  assert.deepEqual(results.find((result) => result.outcome === 'denied'), denied('thread_limit'));
  assert.equal((await said(room)).length, 1);
  await finish(asker);
});

void test('the approved question counts: it is posted once, and the next claim gives no part', async () => {
  const room = await channel();
  const asker = await asking(room);
  const cardId = await held(asker);
  assert.deepEqual(await questionsOf(asker), []);
  // Its own card does not stand in its way.
  assert.deepEqual(await approved(cardId), [undefined, 'answered']);
  speech.real = false;
  assert.equal((await questionsOf(asker)).length, 1);
  assert.equal(await claimedAgain(asker), undefined);
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.equal((await questionsOf(asker)).length, 1);
  await finish(asker);
});

void test('the quota runs out after the question: claimed again at its time, the task has no part and sends nothing', async () => {
  const room = await channel();
  const asker = await asking(room);
  assert.equal(asker.a2a?.role, 'ask');
  const sent = await write(asker);
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  assert.equal(await claimedAfterQuota(asker), undefined);
  await freshCounts();
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.deepEqual(await ask(asker, 'ask_blocked', await item()), denied('thread_limit'));
  assert.deepEqual(refusals(asker.id), [['already_asked', null], ['already_asked', null]]);
  assert.deepEqual(await said(room), [sent.message_id]);
  await finish(asker);
});

void test('the quota runs out after an approved question: claimed again at its time, the task has no part and sends nothing', async () => {
  const room = await channel();
  const asker = await asking(room);
  assert.deepEqual(await approved(await held(asker)), [undefined, 'answered']);
  speech.real = false;
  const [question, ...others] = await questionsOf(asker);
  assert.ok(question);
  assert.deepEqual(others, []);
  const before = await said(room);
  assert.equal(await claimedAfterQuota(asker), undefined);
  await freshCounts();
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.deepEqual(await ask(asker, 'ask_blocked', await item()), denied('thread_limit'));
  assert.deepEqual(refusals(asker.id), [['already_asked', null], ['already_asked', null]]);
  assert.deepEqual(await questionsOf(asker), [question]);
  assert.deepEqual(await said(room), before);
  await finish(asker);
});

// ---- A card counts, whatever became of it ----------------------------------------------------------------------------------

void test('a card its owner dropped counts: the task runs again, and neither a free nor a fixed question is posted', async () => {
  const room = await channel();
  const asker = await asking(room);
  await choose(await held(asker), 'discard');
  assert.equal(await statusOf(asker), 'running');
  const before = await said(room);
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.deepEqual(await ask(asker, 'ask_blocked', await item()), denied('thread_limit'));
  assert.deepEqual(refusals(asker.id), [['already_asked', null], ['already_asked', null]]);
  assert.deepEqual(await said(room), before);
  assert.equal(await claimedAgain(asker), undefined);
  await finish(asker);
});

void test('a card that waits and a card that ran out of time both count, asked of the check itself', async () => {
  const asker = await asking(await channel());
  assert.equal(await checked(asker), null);
  const cardId = await held(asker);
  const uses: AskUse[] = [{ kind: 'claim' }, { kind: 'message' }, { kind: 'fixed', ask: 'ask_status' }, { kind: 'fixed', ask: null }];
  for (const use of uses) assert.equal(await checked(asker, use), 'already_asked', 'waiting: ' + JSON.stringify(use));
  await expired(asker, cardId);
  for (const use of uses) assert.equal(await checked(asker, use), 'already_asked', 'expired: ' + JSON.stringify(use));
});

void test('while the card waits, and after it ran out of time, the task is not running: nothing is sent', async () => {
  const room = await channel();
  const asker = await asking(room);
  speech.gate = { outcome: 'confirm_card', reason: 'money' };
  assert.deepEqual(await write(asker), { index: 0, outcome: 'confirm_card' });
  const before = await said(room);
  const [card, ...others] = await cardsOf(asker);
  assert.deepEqual([card.status, others.length], ['pending', 0]);
  assert.deepEqual(await write(asker), denied('permission'), 'waiting');
  await expired(asker, card.id);
  assert.equal(await statusOf(asker), 'awaiting_decision');
  assert.deepEqual(await write(asker), denied('permission'), 'expired');
  assert.deepEqual(refusals(asker.id), []);
  assert.deepEqual(await said(room), before);
  assert.equal((await cardsOf(asker)).length, 1);
});

void test('after 改寫 the task is given one more question, also when its Bridge went away; then it has none', async () => {
  const room = await channel();
  const asker = await asking(room);
  await choose(await held(asker), 'revise');
  // The fixed sentence is in the channel; it is not a question.
  assert.equal((await said(room)).length, 1);
  assert.equal((await claimedAgain(asker))?.role, 'ask');
  const sent = await write(asker);
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  await freshCounts();
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.equal(await claimedAgain(asker), undefined);
  assert.deepEqual(await questionsOf(asker), [sent.message_id]);
  await finish(asker);
});

/** The question after a 改寫, held as well: the second card, which waits. */
async function heldTwice(room: string) {
  const asker = await asking(room);
  const first = await held(asker);
  await choose(first, 'revise');
  const second = await held(asker);
  assert.notEqual(second, first);
  return { asker, second };
}

void test('the second card offers 核准 and 放棄 only, and takes no 改寫', async () => {
  const { asker, second } = await heldTwice(await channel());
  const cards = await cardsOf(asker);
  assert.deepEqual(cards.map((card) => card.options.map((option) => option.id)), [['approve', 'revise', 'discard'], ['approve', 'discard']]);
  assert.equal(await answered(second, 'revise'), 400);
  assert.equal((await cardsOf(asker)).at(-1)?.status, 'pending');
  // 核准 still works on it.
  assert.deepEqual(await approved(second), [undefined, 'answered']);
  assert.equal((await questionsOf(asker)).length, 1);
  await finish(asker);
});

void test('the second card dropped: no third text', async () => {
  const room = await channel();
  const { asker, second } = await heldTwice(room);
  await choose(second, 'discard');
  assert.deepEqual(await write(asker), denied('thread_limit'));
  assert.equal(await claimedAgain(asker), undefined);
  assert.deepEqual(await questionsOf(asker), []);
  await finish(asker);
});

void test('two cards are too many, also if the second one said 改寫', async () => {
  const { asker, second } = await heldTwice(await channel());
  await choose(second, 'discard');
  // The page and the API cannot do this: written here.
  await sql`update decision_cards set answer = jsonb_set(answer, '{option_id}', '"revise"') where id = ${second}`.execute(admin);
  assert.equal(await checked(asker), 'already_asked');
  await finish(asker);
});

void test('the text after 改寫 is held again and asks nobody: refused with its record, no card, and the rest of the batch stays', async () => {
  const room = await channel();
  const asker = await asking(room);
  await choose(await held(asker), 'revise');
  speech.real = true;
  const before = await said(room);
  const draft = '這張報價是 73 萬，FAKE-draft-' + randomUUID();
  assert.deepEqual(await events(asker.token, asker.id, [note, message([], draft)]), [denied('thread_limit', 1)]);
  assert.deepEqual(refusals(asker.id), [['already_asked', null]]);
  const records = await recorded('a2a.dispatched', asker.id);
  assert.deepEqual(records.map((row) => row.reason), ['already_asked']);
  assert.ok(!JSON.stringify(records).includes('FAKE-draft'), 'the record holds ids and the reason only');
  assert.equal((await cardsOf(asker)).length, 1);
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await notesOf(asker), [note.text]);
  assert.equal(await statusOf(asker), 'running');
  await finish(asker);
});

void test('a card an admin took the output of gives no second question: only an answer that is 改寫 does', async () => {
  const asker = await asking(await channel());
  const cardId = await held(asker);
  await choose(cardId, 'revise');
  assert.equal(await checked(asker), null);
  await finish(asker);
  const removed = await call('alice', '/tasks/' + asker.id + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  const card = (await sql<{ status: string; option_id: string }>`select status, answer ->> 'option_id' as option_id
    from decision_cards where id = ${cardId}`.execute(admin)).rows[0];
  assert.equal(card.status, 'answered');
  assert.notEqual(card.option_id, 'revise');
  assert.equal(await claimedAgain(asker), undefined);
  assert.equal(await checked(asker), 'already_asked');
});

// ---- The four questions the server answers -----------------------------------------------------------------------------------

void test('the four questions the server answers: three for one task, the fourth is refused, and the one free question is left', async () => {
  const room = await channel();
  const asker = await asking(room);
  const work = await item();
  for (const code of ['ask_progress', 'ask_status', 'ask_owner']) {
    await freshCounts();
    const result = await ask(asker, code, work);
    assert.equal(result.outcome, 'posted', code + ' ' + JSON.stringify(result));
    assert.equal(result.answer?.ask, code);
  }
  // The thread's own limit is out of the way: what refuses now is the task's count.
  await say(room);
  await freshCounts();
  assert.deepEqual(await ask(asker, 'ask_due', work), denied('thread_limit'));
  assert.deepEqual(refusals(asker.id), [['already_asked', null]]);
  assert.equal((await questionsOf(asker)).length, 3);
  assert.equal(await checked(asker, { kind: 'message' }), null);
  assert.equal(await checked(asker, { kind: 'fixed', ask: 'ask_blocked' }), null);
  assert.equal(await checked(asker, { kind: 'fixed', ask: 'ask_due' }), 'already_asked');
  await finish(asker);
});

void test("ask_blocked and ask_verified are the task's one question: then none of the four and no free one", async () => {
  for (const code of ['ask_blocked', 'ask_verified']) {
    const room = await channel();
    const asker = await asking(room);
    const work = await item();
    const sent = await ask(asker, code, work);
    assert.equal(sent.outcome, 'posted', code + ' ' + JSON.stringify(sent));
    await say(room);
    for (const next of ['ask_progress', 'ask_status', 'ask_owner', 'ask_due']) {
      await freshCounts();
      assert.deepEqual(await ask(asker, next, work), denied('thread_limit'), code + ' then ' + next);
    }
    assert.deepEqual(await write(asker), denied('thread_limit'), code + ' then a free question');
    assert.deepEqual(await questionsOf(asker), [sent.message_id]);
    await finish(asker);
  }
});

void test("an answer with this task's number is no question, also from the same Agent", async () => {
  const room = await channel();
  const other = await asking(room);
  await finish(other);
  const asker = await asking(room);
  const question = await written(room, other.id, 'bob', bobsOwn.id, { asks: true });
  await written(room, asker.id, 'carol', fixtures.carolsOwn.id, { replyTo: question });
  assert.equal(await checked(asker), null);
  // The same row without reply_to would count.
  await written(room, asker.id, 'carol', fixtures.carolsOwn.id);
  assert.equal(await checked(asker), 'already_asked');
  await finish(asker);
});

// ---- What does not count -----------------------------------------------------------------------------------------------------

void test('a question nobody took does not count: the task may still ask, also after its Bridge went away', async () => {
  const room = await channel(['carol', 'bob', 'hank']);
  const asker = await asking(room);
  assert.deepEqual(await write(asker, [hanksOwn.id]), denied('not_accepting'));
  assert.deepEqual(await said(room), []);
  assert.equal((await claimedAgain(asker))?.role, 'ask');
  await freshCounts();
  const sent = await write(asker);
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  assert.deepEqual(await said(room), [sent.message_id]);
  await finish(asker);
});

void test('another task of the same person and Agent is not touched, by a question or by a card', async () => {
  const room = await channel();
  const asked = await asking(room);
  assert.equal((await write(asked)).outcome, 'posted');
  assert.equal(await checked(asked), 'already_asked');
  await finish(asked);
  const dropped = await asking(room);
  assert.equal(dropped.a2a?.role, 'ask', 'after a task that asked');
  await choose(await held(dropped), 'discard');
  assert.equal(await checked(dropped), 'already_asked');
  await finish(dropped);
  const asker = await asking(room);
  assert.equal(asker.a2a?.role, 'ask', 'after a task whose card was dropped');
  const sent = await write(asker);
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  await finish(asker);
});

void test('the other side answers and the replies are summed up as before; the first task still has its one question', async () => {
  const room = await channel();
  const asker = await asking(room);
  const question = (await write(asker)).message_id;
  assert.ok(question);
  await finish(asker);
  const reply = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId}
    and a2a_message_id = ${question}`.execute(admin)).rows[0];
  const answering = { id: reply.id, token: (await bridgeOf('bob')).token };
  assert.deepEqual(await claimed(answering), { role: 'reply' });
  const [back] = await events(answering.token, answering.id,
    [{ type: 'agent_message', to_agent_ids: [], body: '知道，還在進行中', expects_reply: false }]);
  assert.equal(back.outcome, 'posted', JSON.stringify(back));
  await finish(answering);
  const mergedId = await waitUntil(async () => (await sql<{ id: string | null }>`select merged_task_id as id
    from agent_ask_groups where tenant_id = ${tenantId} and message_id = ${question}`.execute(admin)).rows.at(0)?.id ?? undefined,
  10_000, 'the merged run of ' + question);
  const merged = { id: mergedId, token: asker.token };
  assert.deepEqual(await claimed(merged), { role: 'merged' });
  await finish(merged);
  assert.deepEqual(await questionsOf(asker), [question]);
  assert.equal(await checked(asker), 'already_asked');
  assert.equal((await said(room)).length, 2);
});

void test('an Agent its asker does not own: a held draft is refused with a record, no card and no sentence, and does not count', async () => {
  const room = await channel();
  const asker = await asking(room, fixtures.team.id);
  assert.equal(await checked(asker), null);
  speech.real = true;
  assert.deepEqual(await events(asker.token, asker.id, [note, message([bobsOwn.id], price)]), [denied('permission', 1)]);
  const cards = await sql<{ id: string }>`select id from decision_cards where task_id = ${asker.id}`.execute(admin);
  assert.deepEqual(cards.rows, []);
  assert.deepEqual(await said(room), []);
  assert.equal(await checked(asker), null);
  assert.deepEqual(await recorded('a2a.dispatched', asker.id), [{ asker_id: people.carol.id, task_id: asker.id, channel_id: room,
    agent_id: null, owner_id: null, decision: 'refused', reason: 'permission', ceiling: null, message_id: null, reply_task_id: null }]);
  assert.deepEqual(await notesOf(asker), [note.text]);
  await finish(asker);
});

// ---- Work a colleague took over ------------------------------------------------------------------------------------------------

void test('work taken over is another task, but not one its person started: no part at the claim, and nothing is sent', async () => {
  const room = await channel();
  const asker = await asking(room);
  assert.equal(asker.a2a?.role, 'ask');
  // As a take-over writes it: origin stays person. The first message is left as her own, so this alone refuses.
  await sql`update agent_tasks set work_origin = 'a2a' where tenant_id = ${tenantId} and id = ${asker.id}
    and origin = 'person'`.execute(admin);
  assert.equal(await claimedAgain(asker), undefined);
  assert.deepEqual(await write(asker), denied('permission'));
  assert.equal(await checked(asker), 'work_origin');
  assert.deepEqual(await said(room), []);
  await finish(asker);
});

// ---- The record of a refusal, on each of the three ways ----------------------------------------------------------------------------

void test('a free question refused because the task asked before: the record is written, the rest of the batch stays', async () => {
  const asker = await asking(await channel());
  assert.equal((await write(asker)).outcome, 'posted');
  assert.deepEqual(await events(asker.token, asker.id, [note, message([bobsOwn.id])]), [denied('thread_limit', 1)]);
  assert.deepEqual((await recorded('a2a.dispatched', asker.id)).map((row) => row.reason), ['already_asked']);
  assert.deepEqual(await notesOf(asker), [note.text]);
  await finish(asker);
});

void test('a fixed question refused because the task asked before: the record is written, the rest of the batch stays', async () => {
  const asker = await asking(await channel());
  assert.equal((await write(asker)).outcome, 'posted');
  assert.deepEqual(await events(asker.token, asker.id, [note, fixed('ask_status', await item())]), [denied('thread_limit', 1)]);
  assert.deepEqual((await recorded('a2a.asked', asker.id)).map((row) => row.reason), ['already_asked']);
  assert.deepEqual(await notesOf(asker), [note.text]);
  await finish(asker);
});

void test('an approval refused because the task asked before: the record is written, the card stays and can be dropped', async () => {
  const room = await channel();
  const asker = await asking(room);
  const cardId = await held(asker);
  // No road of the API gets here: the message is written here while the card waits.
  await written(room, asker.id, 'carol', fixtures.carolsOwn.id);
  const before = await said(room);
  assert.deepEqual(await approved(cardId), ['reply_closed', 'pending']);
  assert.deepEqual((await recorded('a2a.ask_released', cardId)).map((row) => row.reason), ['already_asked']);
  assert.deepEqual(await said(room), before);
  await choose(cardId, 'discard');
  await finish(asker);
});

void test('an approval is for the task that waits, and for its own open question card', async () => {
  const asker = await asking(await channel());
  const cardId = await held(asker);
  const release = (id: string): AskUse => ({ kind: 'release', cardId: id });
  assert.equal(await checked(asker, release(cardId)), null);
  assert.equal(await checked(asker, release(cardId), { status: 'running' }), 'card', 'the task does not wait');
  // A held line that asks nobody has a card with no Agent on it. It is another task's too.
  const other = await asking(await channel());
  const line = await held(other, []);
  assert.equal(await checked(other, release(line)), 'card', 'a card that asks nobody');
  assert.equal(await checked(asker, release('dcc_' + randomUUID())), 'card', 'no such card');
  assert.equal(await checked(asker, release(line)), 'card', 'another task\'s card that asks nobody');
  const third = await asking(await channel());
  const question = await held(third);
  assert.equal(await checked(third, release(question)), null);
  assert.equal(await checked(asker, release(question)), 'card', 'another task\'s question card');
  for (const [task, id] of [[asker, cardId], [other, line], [third, question]] as const) {
    await choose(id, 'discard');
    await finish(task);
  }
});
