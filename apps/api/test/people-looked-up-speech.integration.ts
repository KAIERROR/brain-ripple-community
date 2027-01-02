// A channel task whose run looked colleagues up says nothing to other Agents: no message, no question, no reply, and no
// held text that its owner approves later. Only people_touched is set here, never the marks that such a run has as well,
// so that no other rule can be what stops it. Each way out goes through once the same task has no mark. The real speech
// check runs here. Shared world: dm-world.ts. Fake data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { decisionCardList, decisionCardReleaseResult } from '@brain-ripple/contracts/a2a';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { withSession } from '../src/db.ts';
import {
  admin, agent, call, claim, complete, db, events, fixtures, orchestrator, people, rawBridge, speech, startWorld, tenantId,
  unique,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { clearOfTheHour } from './hour-edge.ts';

beforeEach(() => clearOfTheHour());

type Bridge = Awaited<ReturnType<typeof rawBridge>>;
const bridges = new Map<Who, Bridge>();
const bridgeOf = async (who: Who) => {
  const known = bridges.get(who);
  if (known) return known;
  const made = await rawBridge(who);
  bridges.set(who, made);
  return made;
};
let bobsOwn: Awaited<ReturnType<typeof agent>>;

interface Run { who: Who; id: string; token: string; room: string }

/** Carol's Agent at work in a new public channel with Bob, where Agents may speak: a running task she started there. */
async function asking(): Promise<Run> {
  await sql`delete from agent_usage_counters where tenant_id = ${tenantId}`.execute(admin);
  const made = await call('alice', '/channels', { name: unique('people-speech'), visibility: 'public', data_level: 'internal',
    member_ids: [people.carol.id, people.bob.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const room = channelRecord.parse(made.json).id;
  await sql`update channels set agent_auto_speak = true where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
  const posted = await call('carol', '/channels/' + room + '/messages', { topic: '測試', body: '請問一下其他 Agent' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const session = { tenantId, userId: people.carol.id };
  const { id } = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId: fixtures.carolsOwn.id, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0',
    dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: room, topic: '測試', message_id: messageRecord.parse(posted.json).id },
    context: { message_ids: [], source_ids: [] }, workOrigin: 'channel' }));
  const { token } = await bridgeOf('carol');
  await claim(token, id);
  return { who: 'carol', id, token, room };
}

const say = async (run: Run, event: BridgeEvent) => (await events(run.token, run.id, [event]))[0];
const toBob = (body: string, expectsReply: boolean): BridgeEvent =>
  ({ type: 'agent_message', to_agent_ids: [bobsOwn.id], body, expects_reply: expectsReply });
const reply = (body: string): BridgeEvent => ({ type: 'agent_message', to_agent_ids: [], body });

/** Bob's Agent at work on its answer to a question of Carol's Agent. */
async function answering(): Promise<Run> {
  const asker = await asking();
  const question = await say(asker, toBob('請問目前進度如何？', true));
  assert.equal(question.outcome, 'posted', JSON.stringify(question));
  await complete(asker.token, asker.id, '問好了');
  const { rows } = await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId}
    and a2a_message_id = ${question.message_id ?? ''} and agent_id = ${bobsOwn.id}`.execute(admin);
  const { token } = await bridgeOf('bob');
  await claim(token, rows[0].id);
  return { who: 'bob', id: rows[0].id, token, room: asker.room };
}

/**
 * people_touched only ever turns on (agent_tasks_people_stays), for the owner of the tables too. To compare with the same
 * task unmarked, this turns it off with the triggers off, in its own transaction.
 */
const mark = (run: Run, marked: boolean) => admin.transaction().execute(async (tx) => {
  if (!marked) await sql`set local session_replication_role = replica`.execute(tx);
  await sql`update agent_tasks set people_touched = ${marked} where tenant_id = ${tenantId} and id = ${run.id}`.execute(tx);
});
/** This mark and the three that other rules look at. */
const marks = async (run: Run) => (await sql<Record<string, boolean>>`select people_touched, local_touched, local_notes_read,
  limited_touched from agent_tasks where tenant_id = ${tenantId} and id = ${run.id}`.execute(admin)).rows[0];
const onlyPeople = { people_touched: true, local_touched: false, local_notes_read: false, limited_touched: false };
/** The channel's messages as they are, and what else a message changes: the counts and the last number. */
const state = async (run: Run) => ({
  messages: (await sql`select id, seq, body from messages where tenant_id = ${tenantId} and channel_id = ${run.room}
    order by seq`.execute(admin)).rows,
  last: (await sql`select last_seq from channels where tenant_id = ${tenantId} and id = ${run.room}`.execute(admin)).rows,
  counts: (await sql`select subject_kind, subject_id, window_kind, count from agent_usage_counters
    where tenant_id = ${tenantId} order by subject_kind, subject_id, window_kind`.execute(admin)).rows,
});
const cardOf = async (run: Run) => {
  const listed = await call(run.who, '/decision-cards?status=pending');
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  return decisionCardList.parse(listed.json).items.find((card) => card.task_id === run.id);
};

void test('setup: the real speech check; Bob\'s personal Agent takes questions', async () => {
  await startWorld();
  speech.real = true;
  bobsOwn = await agent('bob', 'personal');
  await sql`update agents set accept_agent_questions = true where tenant_id = ${tenantId} and id = ${bobsOwn.id}`.execute(admin);
});

/** An event the check posts at once, and one it would hold for the owner's card: neither leaves a marked run. */
async function staysSilent(run: Run, posts: BridgeEvent, held?: BridgeEvent) {
  await mark(run, true);
  assert.deepEqual(await marks(run), onlyPeople);
  const before = await state(run);
  for (const event of held ? [posts, held] : [posts]) {
    const result = await say(run, event);
    assert.deepEqual(await state(run), before, 'nothing new in the channel, nothing counted');
    assert.deepEqual(result, { index: 0, outcome: 'denied', error_kind: 'permission' });
    assert.equal(await cardOf(run), undefined);
  }
  await mark(run, false);
  const said = await say(run, posts);
  assert.equal(said.outcome, 'posted', JSON.stringify(said));
  await complete(run.token, run.id, '好');
}

void test('a run that looked people up sends other Agents no message', async () => {
  await staysSilent(await asking(), toBob('已完成', false), toBob('合約金額是 NT$3,200,000', false));
});

void test('a run that looked people up asks other Agents nothing', async () => {
  await staysSilent(await asking(), toBob('請問目前進度如何？', true), toBob('請問這張報價是 50 萬嗎？', true));
});

void test('a run that looked people up asks no fixed question about a work item', async () => {
  const work = 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
    values (${work}, ${tenantId}, '測試工作', '假資料', ${people.bob.id}, 'in_progress', ${people.bob.id}, 'internal')`.execute(admin);
  await staysSilent(await asking(),
    { type: 'agent_ask', ask: 'ask_progress', work_item_id: work, to_agent_ids: [bobsOwn.id] });
});

void test('a run that looked people up answers no question of another Agent', async () => {
  await staysSilent(await answering(), reply('已完成'), reply('合約金額是 NT$3,200,000'));
});

async function staysOnTheCard(run: Run, held: BridgeEvent, body: string) {
  assert.equal((await say(run, held)).outcome, 'confirm_card');
  const card = await cardOf(run);
  assert.ok(card);
  const approve = async () => {
    const answer = await call(run.who, '/decision-cards/' + card.id + '/release', { body });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    const result = decisionCardReleaseResult.parse(answer.json);
    return [result.refused, result.card.status];
  };
  await mark(run, true);
  assert.deepEqual(await marks(run), onlyPeople);
  const before = await state(run);
  const tried = await approve();
  assert.deepEqual(await state(run), before, 'no approved text in the channel, nothing counted');
  assert.deepEqual(tried, ['permission', 'pending']);
  await mark(run, false);
  assert.deepEqual(await approve(), [undefined, 'answered']);
  assert.notDeepEqual((await state(run)).messages, before.messages);
  await complete(run.token, run.id, '好');
}

void test('approving a held question of a run that looked people up posts nothing, and the card stays', async () => {
  await staysOnTheCard(await asking(), toBob('請問這張報價是 50 萬嗎？', true), '好了嗎？');
});

void test('approving a held reply of a run that looked people up posts nothing, and the card stays', async () => {
  await staysOnTheCard(await answering(), reply('合約金額是 NT$3,200,000'), '我答應下週交付');
});
