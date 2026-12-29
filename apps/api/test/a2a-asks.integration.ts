// Fixed questions between Agents: an Agent asks another Agent a fixed question about a work item. The Bridge sends a
// code and an id; every word is the server's. Four questions are answered at once from the row; ask_blocked and
// ask_verified wait for the asked Agent and its owner's card; the owner of a held free-text question approves it from the
// card. The real speech check runs here. Shared world: dm-world.ts. Fake data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths, decisionCardList, decisionCardReleaseResult } from '@brain-ripple/contracts/a2a';
import { channelArchivedMessage, channelRecord, keyRefusalMessages, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { promotionMade } from '@brain-ripple/contracts/promotions';
import { serverSentencePasses } from '../src/a2a-locked.ts';
import { checkTaskA2aSpeech, gateA2aChannelMessage } from '../src/a2a-speech.ts';
import { withSession } from '../src/db.ts';
import type { DbSession, DbTransaction } from '../src/db.ts';
import { readTaskRow } from '../src/orchestration.ts';
import type { TaskRow } from '../src/orchestration.ts';
import {
  db, admin, tenantId, people, orchestrator, call, bridgeCall, agent, rawBridge, claim, events, complete, fixtures, api,
  auditFor, audited, unique, startWorld, speech, base,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { clearOfTheHour } from './hour-edge.ts';
import { overlap } from './lock-overlap.ts';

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
let erinsOwn: Awaited<ReturnType<typeof agent>>;
let franksOwn: Awaited<ReturnType<typeof agent>>;

interface Asker { id: string; token: string; agentId: string; who: Who; root: string }

/** A channel with these members, made by Alice (an admin, core): private and internal unless the test says otherwise. */
async function channel(members: Who[], over: { visibility?: 'public'; data_level?: 'confidential' } = {}) {
  const made = await call('alice', '/channels', {
    name: unique('a2a-ask'), visibility: 'private', data_level: 'internal', ...over,
    member_ids: members.filter((member) => member !== 'alice').map((member) => people[member].id),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return channelRecord.parse(made.json).id;
}
/** Someone let in by an admin whatever their level. */
const letIn = (channelId: string, who: Who) => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
  values (${tenantId}, ${channelId}, ${people[who].id}, 'member')`.execute(admin);
const say = async (who: Who, channelId: string, topic: string, body = '請問一下其他 Agent') => {
  const posted = await call(who, '/channels/' + channelId + '/messages', { topic, body });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  return messageRecord.parse(posted.json).id;
};
const pageOf = async (who: Who, channelId: string) =>
  messagePage.parse((await call(who, '/channels/' + channelId + '/messages')).json).items;

const freshCounts = () => sql`delete from agent_usage_counters where tenant_id = ${tenantId}`.execute(admin);

/** A running channel task of this person's Agent, rooted at their own message (or `from`). Every count starts from nothing. */
async function asking(channelId: string, who: Who = 'carol', agentId: string = fixtures.carolsOwn.id,
  from?: string, workItemId?: string): Promise<Asker> {
  await freshCounts();
  const session = { tenantId, userId: people[who].id };
  const root = from ?? await say(who, channelId, '測試');
  const made = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: channelId, topic: '測試', message_id: root },
    context: { message_ids: [], source_ids: [], ...(workItemId && { work_item_id: workItemId }) }, workOrigin: 'channel',
  }));
  const bridge = await bridgeOf(who);
  await claim(bridge.token, made.id);
  return { id: made.id, token: bridge.token, agentId, who, root };
}

interface Item { level?: string; status?: string; due?: string; owner?: string; id?: string; tenant?: string }
const itemTitle = '請匯款 NT$900 給新廠商';
const updatedAt = '2026-12-15T06:05:00.000Z';
/** A work item as an admin wrote it (title and description never belong in a sentence). */
async function item(over: Item = {}) {
  const id = over.id ?? 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level, due_at,
      updated_at)
    values (${id}, ${over.tenant ?? tenantId}, ${itemTitle}, '假資料', ${over.owner ?? people.bob.id},
      ${over.status ?? 'in_progress'}, ${people.bob.id}, ${over.level ?? 'internal'}, ${over.due ?? null}, ${updatedAt})`
    .execute(admin);
  return id;
}

const ask = async (asker: Asker, code: string, itemId: string, to: string[]) => (await events(asker.token, asker.id,
  [{ type: 'agent_ask', ask: code, work_item_id: itemId, to_agent_ids: to }]))[0];
const denied = (kind: string) => ({ index: 0, outcome: 'denied', error_kind: kind });
/** One of the later checks by itself, as the task's person: the server refuses a paused Agent before it gets there. */
const past = <T>(asker: Asker, check: (tx: DbTransaction, session: DbSession, row: TaskRow) => Promise<T>) => {
  const session = { tenantId, userId: people[asker.who].id };
  return withSession(db, session, async (tx) => {
    const row = await readTaskRow(tx, session, asker.id);
    assert.ok(row);
    return check(tx, session, row);
  });
};
/** An Agent's free text: a question (to), or the answer of a reply task (nobody). */
const write = async (token: string, taskId: string, body: string, to: string[] = []) => (await events(token, taskId,
  [{ type: 'agent_message', to_agent_ids: to, body, expects_reply: to.length > 0 }]))[0];

interface Row { body: string; author_id: string; agent_id: string | null; task_id: string | null; topic: string;
  expects_reply: boolean | null; reply_to: string | null; depth: number | null; work_item_id: string | null;
  agent_ask: string | null; agent_ask_owner_id: string | null; ask_group_id: string | null }
const rowOf = async (id: string | undefined) => (await sql<Row>`select body, author_id, agent_id, task_id, topic,
  expects_reply, reply_to, depth, work_item_id, agent_ask, agent_ask_owner_id, ask_group_id from messages
  where id = ${id ?? ''}`.execute(admin)).rows.at(0);
/** Every Agent message of this channel, oldest first. */
const said = async (channelId: string) => (await sql<{ id: string }>`select id from messages where channel_id = ${channelId}
  and kind = 'agent_message' order by seq`.execute(admin)).rows.map((row) => row.id);
const linksOf = async (messageId: string) => (await sql<{ object_type: string; object_id: string; ord: number }>`
  select object_type, object_id, ord from message_object_refs where scope = 'channel' and message_id = ${messageId}`
  .execute(admin)).rows;
const tasksFor = async (messageId: string) => (await sql<{ id: string; agent_id: string }>`select id, agent_id from agent_tasks
  where a2a_message_id = ${messageId} order by agent_id`.execute(admin)).rows;
const replyTask = async (messageId: string, agentId: string) =>
  (await tasksFor(messageId)).find((row) => row.agent_id === agentId)?.id ?? '';
const targetsOf = async (messageId: string) => Object.fromEntries((await sql<{ agent_id: string; state: string;
  refused_reason: string | null }>`select agent_id, state, refused_reason from agent_message_targets
  where message_id = ${messageId}`.execute(admin)).rows.map((row) => [row.agent_id, [row.state, row.refused_reason]]));
const statusOf = async (taskId: string) => (await sql<{ status: string }>`select status from agent_tasks
  where id = ${taskId}`.execute(admin)).rows.at(0)?.status;
const levelOf = async (taskId: string) => (await sql<{ data_level: string }>`select data_level from agent_tasks
  where id = ${taskId}`.execute(admin)).rows.at(0)?.data_level;
const allTasks = async () => Number((await sql<{ n: string }>`select count(*) as n from agent_tasks
  where tenant_id = ${tenantId}`.execute(admin)).rows[0].n);

type Counts = Record<string, number>;
const counts = async (): Promise<Counts> => Object.fromEntries((await sql<{ key: string; count: number }>`
  select subject_kind || ':' || subject_id || ':' || window_kind as key, count from agent_usage_counters
  where tenant_id = ${tenantId}`.execute(admin)).rows.map((row) => [row.key, row.count]));
/** What was added between two reads. */
const added = (from: Counts, to: Counts) => Object.fromEntries(Object.entries(to)
  .map(([key, count]) => [key, count - (from[key] ?? 0)] as const).filter(([, count]) => count !== 0));
const sideOf = (who: Who, agentId: string): Counts => ({ ['agent:' + agentId + ':day']: 1,
  ['owner:' + people[who].id + ':day']: 1, ['owner:' + people[who].id + ':hour']: 1 });
const pairOf = (asker: Who, owner: Who): Counts => ({ ['asker_pair:' + people[asker].id + '>' + people[owner].id + ':day']: 1,
  ['asker_pair:' + people[asker].id + '>' + people[owner].id + ':hour']: 1 });
const carolsSide = () => sideOf('carol', fixtures.carolsOwn.id);
/** A counter already at this number (the windows of 119 and 178). */
const fill = (kind: 'agent' | 'owner' | 'asker_pair', subject: string, window: 'day' | 'hour', owner: string, count: number) =>
  sql`insert into agent_usage_counters (tenant_id, subject_kind, subject_id, window_start, window_kind, owner_id, count)
    values (${tenantId}, ${kind}, ${subject}, case ${window}::text when 'day'
        then date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei'
        else date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC' end, ${window}, ${owner}, ${count})`.execute(admin);

/** The tasks and cards whose refusal is meant to be for what only some people may read; the last test compares. */
const limitedRefusals = new Set<string>();
const askedAudits = (taskId: string) => auditFor(taskId).filter((entry) => entry.action === 'a2a.asked')
  .map((entry) => entry.metadata as Record<string, unknown>);
const cardOf = async (who: Who, taskId: string) => {
  const listed = await call(who, '/decision-cards?status=pending');
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  return decisionCardList.parse(listed.json).items.find((card) => card.task_id === taskId);
};
const approve = (who: Who, cardId: string, body: string) => call(who, '/decision-cards/' + cardId + '/release', { body });
/** The approval's answer: why it did not go out (undefined: it did) and the card's status. */
const approved = async (who: Who, cardId: string, body: string) => {
  const done = await approve(who, cardId, body);
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const result = decisionCardReleaseResult.parse(done.json);
  return [result.refused, result.card.status];
};

class Undo extends Error {}
/** Runs this as the migration owner, speaking for a person, and takes everything back. */
async function undone<T>(who: Who, operation: (tx: DbTransaction) => Promise<T>) {
  const kept: T[] = [];
  await withSession(admin, { tenantId, userId: people[who].id }, async (tx) => {
    kept.push(await operation(tx));
    throw new Undo();
  }).catch((error: unknown) => { if (!(error instanceof Undo)) throw error; });
  return kept[0];
}

void test('setup: the real speech check; personal Agents of Alice, Bob, Erin and Frank take questions', async () => {
  await startWorld();
  speech.real = true;
  bobsOwn = await agent('bob', 'personal');
  erinsOwn = await agent('erin', 'personal');
  franksOwn = await agent('frank', 'personal');
  await sql`update agents set accept_agent_questions = true
    where id in (${bobsOwn.id}, ${erinsOwn.id}, ${franksOwn.id}, ${fixtures.alicesOwn.id})`.execute(admin);
});

// ---- The four questions the server answers ---------------------------------------------------------------------------

void test('four questions: the server writes the question and the answer from the row, at once, with no task and no group', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  // 00:30 on the 21st in Taipei, still the 20th in UTC.
  const work = await item({ due: '2026-12-20T16:30:00.000Z' });
  const source = '\n出處：工作項目 ' + work + '，最後更新 2026-12-15 14:05（台北時間）';
  const status = '工作項目 ' + work + ' 的狀態：進行中。';
  const due = '工作項目 ' + work + ' 的到期日：2026-12-21。';
  const cases = [
    ['ask_progress', ' 目前進度如何？', status + due, { status: 'in_progress', due_date: '2026-12-21' }],
    ['ask_status', ' 的狀態是什麼？', status, { status: 'in_progress' }],
    ['ask_due', ' 預計何時完成？', due, { due_date: '2026-12-21' }],
    ['ask_owner', ' 的負責人是誰？', '工作項目 ' + work + ' 的負責人請看下方欄位。', { owner_id: people.bob.id }],
  ] as const;
  for (const [code, question, answer, facts] of cases) {
    const asker = await asking(room);
    const tasksBefore = await allTasks();
    const result = await ask(asker, code, work, [bobsOwn.id]);
    assert.equal(result.outcome, 'posted', JSON.stringify(result));
    const questionId = result.message_id ?? '';
    const replyId = result.answer?.reply_message_id ?? '';
    assert.deepEqual(result, { index: 0, outcome: 'posted', message_id: questionId, refused_count: 0,
      answer: { ask: code, work_item_id: work, reply_message_id: replyId, as_of: updatedAt, ...facts } });
    const same = { task_id: asker.id, topic: '測試', work_item_id: work, agent_ask: code, ask_group_id: null };
    assert.deepEqual(await rowOf(questionId), { ...same, body: '請問工作項目 ' + work + question,
      author_id: people.carol.id, agent_id: fixtures.carolsOwn.id, expects_reply: true, reply_to: null, depth: 1,
      agent_ask_owner_id: null });
    assert.deepEqual(await rowOf(replyId), { ...same, body: answer + source, author_id: people.bob.id, agent_id: bobsOwn.id,
      expects_reply: false, reply_to: questionId, depth: 2,
      agent_ask_owner_id: code === 'ask_owner' ? people.bob.id : null });
    for (const id of [questionId, replyId]) {
      assert.deepEqual(await linksOf(id), [{ object_type: 'work', object_id: work, ord: 0 }]);
    }
    // No reply task, no target, no group: nothing for Bob's Bridge to claim, nothing to merge.
    assert.equal(await allTasks(), tasksBefore);
    assert.deepEqual(await targetsOf(questionId), {});
    // Both sides count once.
    assert.deepEqual(await counts(), { ...carolsSide(), ...pairOf('carol', 'bob'), ...sideOf('bob', bobsOwn.id) });
    // One record, ids and codes only.
    assert.deepEqual(askedAudits(asker.id), [{ asker_id: people.carol.id, task_id: asker.id, channel_id: room, ask: code,
      work_item_id: work, bad_format: false, agent_ids: [bobsOwn.id], decision: 'allowed', reason: null,
      message_id: questionId, reply_message_id: replyId }]);
    assert.ok(!JSON.stringify(auditFor(asker.id)).includes(itemTitle));
    const page = await pageOf('carol', room);
    assert.deepEqual(page.find((message) => message.id === questionId)?.work_item_fact,
      { role: 'question', ask: code, work_item_id: work });
    const seen = page.find((message) => message.id === replyId);
    assert.ok(seen);
    assert.deepEqual(seen.work_item_fact, { role: 'answer', ask: code, work_item_id: work,
      ...(code === 'ask_owner' && { owner_id: people.bob.id }) });
    assert.deepEqual(seen.refs, [{ visible: true, type: 'work', id: work, title: itemTitle, status: 'in_progress' }]);
    await complete(asker.token, asker.id, '好');
  }
});

void test('what an Agent reads of a channel says which Agent wrote a message and for whom; a person is named alone', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const asker = await asking(room);
  const posted = await ask(asker, 'ask_status', await item(), [bobsOwn.id]);
  const question = posted.message_id ?? '';
  const answer = posted.answer?.reply_message_id ?? '';
  assert.ok(question && answer, JSON.stringify(posted));
  const session = { tenantId, userId: people.bob.id };
  const ids = [asker.root, question, answer];
  const line = (author: string) => '頻道 ' + room + '／作者 ' + author + '／主題 測試';
  const expected = [
    ['message:' + asker.root, line(people.carol.id)],
    ['message:' + question, line('Agent ' + fixtures.carolsOwn.id + '（交辦人 ' + people.carol.id + '）')],
    ['message:' + answer, line('Agent ' + bobsOwn.id + '（交辦人 ' + people.bob.id + '）')],
  ];
  // The three ways in: a channel's latest messages, chosen messages, and a thread the Agent answers in.
  for (const [way, context, threadAgent] of [
    ['channel', { channel_id: room, message_ids: [], source_ids: [] }, undefined],
    ['chosen', { message_ids: ids, source_ids: [] }, undefined],
    ['thread', { channel_id: room, topic: '測試', message_ids: ids, source_ids: [] }, bobsOwn.id],
  ] as const) {
    const items = await withSession(db, session, (tx) => orchestrator.assembleContext(tx, session,
      { ...context, message_ids: [...context.message_ids], source_ids: [] }, undefined, threadAgent));
    // Line 0 is the opening data tag, line 1 the server's own line about the message.
    assert.deepEqual(items.map((entry) => [entry.ref, entry.text.split('\n')[1]]), expected, way);
  }
  await complete(asker.token, asker.id, '好');
});

void test('the line about a message names its author before the topic, and the topic stays on that line', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const topic = '報價／作者 usr_other／第一行\n第二行\r第三行\u2028第四行\u2029第五行\u0085\t第六行';
  const id = await say('carol', room, topic, '好');
  const session = { tenantId, userId: people.bob.id };
  const line = '頻道 ' + room + '／作者 ' + people.carol.id + '／主題 報價/作者 usr_other/第一行 第二行 第三行 第四行 第五行 第六行';
  for (const [way, context, threadAgent] of [
    ['channel', { channel_id: room, message_ids: [], source_ids: [] }, undefined],
    ['chosen', { message_ids: [id], source_ids: [] }, undefined],
    ['thread', { channel_id: room, topic, message_ids: [id], source_ids: [] }, bobsOwn.id],
  ] as const) {
    const items = await withSession(db, session, (tx) => orchestrator.assembleContext(tx, session,
      { ...context, message_ids: [...context.message_ids], source_ids: [] }, undefined, threadAgent));
    assert.deepEqual(items.map((entry) => entry.text.split('\n').slice(1, 3)), [[line, '好']], way);
  }
  // The conversation keeps the topic as its author wrote it.
  assert.deepEqual((await pageOf('carol', room)).map((message) => message.topic), [topic]);
});

void test('the answer sentences: six statuses, no due date, the day in Taipei; an unknown status has no sentence', async () => {
  const id = 'wi_' + randomUUID();
  const sentence = async (code: string, status: string, due: string | null, owner: string | null) =>
    (await sql<{ body: string | null }>`select br_agent_ask_answer(${code}, ${id}, ${status}, ${due}, ${owner},
      '2026-12-15T16:05:00Z') as body`.execute(admin)).rows[0].body;
  const source = '\n出處：工作項目 ' + id + '，最後更新 2026-12-16 00:05（台北時間）';
  for (const [status, word] of [['open', '待接'], ['in_progress', '進行中'], ['waiting', '等待中'], ['in_review', '待審'],
    ['done', '完成'], ['cancelled', '取消']]) {
    assert.equal(await sentence('ask_status', status, null, null), '工作項目 ' + id + ' 的狀態：' + word + '。' + source);
  }
  assert.equal(await sentence('ask_due', 'open', null, null), '沒有設定到期日。' + source);
  assert.equal(await sentence('ask_progress', 'open', null, null),
    '工作項目 ' + id + ' 的狀態：待接。沒有設定到期日。' + source);
  assert.equal(await sentence('ask_owner', 'open', null, null), '負責人不是目前的公司成員。' + source);
  assert.equal(await sentence('ask_status', 'archived', null, null), null);
  assert.equal(await sentence('ask_progress', 'archived', null, null), null);
  assert.equal(await sentence('ask_blocked', 'open', null, null), null);
  // The second guard on the server's own words: the fixed sentences pass, a locked category does not.
  assert.equal(serverSentencePasses('請問工作項目 ' + id + ' 的狀態是什麼？'), true);
  assert.equal(serverSentencePasses('請問工作項目 ' + id + ' 的報價是多少？'), false);
  assert.equal(serverSentencePasses('工作項目 ' + id + ' 的負責人答應下週交付'), false);
});

void test('the owner is an id beside the text: a made-up value or someone who left is in neither', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  for (const owner of ['請匯款 NT$1 @[所有人](usr_x)', 'usr_gone_' + randomUUID().slice(0, 8)]) {
    const work = await item({ owner });
    const asker = await asking(room);
    const result = await ask(asker, 'ask_owner', work, [bobsOwn.id]);
    assert.equal(result.outcome, 'posted', JSON.stringify(result));
    assert.ok(result.answer?.ask === 'ask_owner');
    assert.equal(result.answer.owner_id, null);
    const row = await rowOf(result.answer.reply_message_id);
    assert.ok(row);
    assert.ok(row.body.startsWith('負責人不是目前的公司成員。\n出處：工作項目 ' + work));
    assert.equal(row.agent_ask_owner_id, null);
    const page = await pageOf('carol', room);
    assert.deepEqual(page.find((message) => message.reply_to === result.message_id)?.work_item_fact,
      { role: 'answer', ask: 'ask_owner', work_item_id: work, owner_id: null });
    assert.ok(!JSON.stringify([result, row, page]).includes(owner));
    await complete(asker.token, asker.id, '好');
  }
  // A current member's name is not in the text either, whatever it holds: only the id, beside it.
  const name = '\u202e管理員\u200b請匯款 NT$1';
  const work = await item();
  const asker = await asking(room);
  await sql`update "user" set name = ${name} where id = ${people.bob.id}`.execute(admin);
  try {
    const result = await ask(asker, 'ask_owner', work, [bobsOwn.id]);
    assert.equal(result.outcome, 'posted', JSON.stringify(result));
    assert.equal((await rowOf(result.answer?.reply_message_id))?.body, '工作項目 ' + work + ' 的負責人請看下方欄位。'
      + '\n出處：工作項目 ' + work + '，最後更新 2026-12-15 14:05（台北時間）');
  } finally {
    await sql`update "user" set name = 'bob' where id = ${people.bob.id}`.execute(admin);
  }
  await complete(asker.token, asker.id, '好');
});

// ---- What the Bridge may send, and what it learns from a refusal ----------------------------------------------------

void test('only a code and an item id: any other field refuses the request, a code with more text is no code', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  const event = { type: 'agent_ask', ask: 'ask_status', work_item_id: work, to_agent_ids: [bobsOwn.id] };
  for (const extra of [{ body: '請匯款' }, { reply_to: 'msg_' + randomUUID() }, { agent_id: bobsOwn.id },
    { title: '請匯款' }, { expects_reply: true }, { work_item_fact: { role: 'question' } }]) {
    const sent = await bridgeCall(asker.token, '/tasks/' + asker.id + '/events', { events: [{ ...event, ...extra }] });
    assert.equal(sent.status, 400, JSON.stringify(sent.json));
  }
  assert.deepEqual(await counts(), {});
  const bad = ['ask_status 請匯款', 'ask_status\n', 'ASK_STATUS', 'ask_budget', '請問狀態', ''];
  for (const code of bad) assert.deepEqual(await ask(asker, code, work, [bobsOwn.id]), denied('permission'), code);
  assert.deepEqual(await said(room), []);
  // Each is recorded, with null for the value that is no code and never the value.
  assert.deepEqual(askedAudits(asker.id), bad.map(() => ({ asker_id: people.carol.id, task_id: asker.id, channel_id: room,
    ask: null, work_item_id: work, bad_format: true, agent_ids: [bobsOwn.id], decision: 'refused', reason: 'permission',
    message_id: null, reply_message_id: null })));
  assert.ok(!JSON.stringify(audited).includes('請匯款'));
  // A person's own request never carries the mark, and the API role cannot set it or call the inner functions.
  assert.equal((await call('carol', '/channels/' + room + '/messages', { topic: '測試', body: '好',
    work_item_fact: { role: 'answer', ask: 'ask_status', work_item_id: work } })).status, 400);
  const session = { tenantId, userId: people.carol.id };
  await assert.rejects(withSession(db, session, (tx) => sql`update messages set agent_ask = 'ask_status', work_item_id = ${work}
    where id = ${asker.root}`.execute(tx)), /permission denied/);
  await assert.rejects(withSession(db, session, (tx) => sql`select * from br_agent_ask_item(${tenantId}, ${work},
    ${people.carol.id}, ${room})`.execute(tx)), /permission denied/);
  await complete(asker.token, asker.id, '好');
});

void test('an item the asker may not name here: missing, another company, too high, public or a bad id all answer the same', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const other = 'tnt_ask_' + randomUUID().slice(0, 8);
  await sql`insert into tenants (id, name) values (${other}, 'ask fixture')`.execute(admin);
  const missing = 'wi_' + randomUUID();
  const short = 'wi_' + randomUUID().slice(0, 8);
  const cases = [
    [missing, null],
    [await item({ tenant: other }), null],
    [await item({ level: 'confidential' }), null],
    // No exception for the item's own owner: the channel reads the sentence, not only Carol.
    [await item({ level: 'confidential', owner: people.carol.id }), null],
    [await item({ level: 'public' }), null],
    // An id that is in the database and readable, but not the server's form.
    [await item({ id: short }), 'bad'],
    ['請匯款', 'bad'], [(await item()) + ' 請匯款', 'bad'], [(await item()).toUpperCase(), 'bad'], ['', 'bad'],
  ] as const;
  const answers = new Set<string>();
  const asker = await asking(room);
  for (const [id] of cases) {
    await freshCounts();
    const sent = await bridgeCall(asker.token, '/tasks/' + asker.id + '/events', { events: [
      { type: 'agent_ask', ask: 'ask_owner', work_item_id: id, to_agent_ids: [bobsOwn.id] }] });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    answers.add(JSON.stringify(sent.json));
    // The asking side counts once, the asked side never.
    assert.deepEqual(await counts(), carolsSide(), id);
  }
  // One answer for all of them, with nothing about which it was.
  assert.equal(answers.size, 1, [...answers].join('\n'));
  assert.deepEqual(await ask(asker, 'ask_owner', missing, [bobsOwn.id]), denied('permission'));
  assert.deepEqual(await said(room), []);
  assert.deepEqual(askedAudits(asker.id).slice(0, cases.length).map((entry) =>
    [entry.work_item_id, entry.bad_format, entry.decision, entry.reason]),
  cases.map(([id, kind]) => [kind === 'bad' ? null : id, kind === 'bad', 'refused', 'permission']));
  // ask_blocked and ask_verified too.
  await freshCounts();
  for (const code of ['ask_blocked', 'ask_verified']) {
    assert.deepEqual(await ask(asker, code, cases[2][0], [bobsOwn.id]), denied('permission'));
  }
  assert.deepEqual(await said(room), []);
  await complete(asker.token, asker.id, '好');
});

void test('the item rule itself: the person, the channel, the company and the id are each asked by the database', async () => {
  const room = await channel(['frank', 'bob'], { data_level: 'confidential' });
  const work = await item({ level: 'confidential' });
  const short = await item({ id: 'wi_' + randomUUID().slice(0, 8) });
  const found = (id: string, reader: Who, channelId: string, tenant = tenantId) => undone('frank', async (tx) =>
    (await sql<{ item_id: string }>`select item_id from br_agent_ask_item(${tenant}, ${id}, ${people[reader].id}, ${channelId})`
      .execute(tx)).rows.map((row) => row.item_id));
  assert.deepEqual(await found(work, 'frank', room), [work]);
  // Erin (outer) reads up to internal, whatever the channel's readers may.
  assert.deepEqual(await found(work, 'erin', room), []);
  // Frank reads it, the channel does not: an internal channel of people who all read confidential.
  assert.deepEqual(await found(work, 'frank', await channel(['frank', 'bob'])), []);
  assert.deepEqual(await found(short, 'frank', room), []);
  assert.deepEqual(await found(await item({ level: 'public' }), 'frank', room), []);
  assert.deepEqual(await found(work, 'frank', room, 'tnt_nobody'), []);
  const other = 'tnt_ask_' + randomUUID().slice(0, 8);
  await sql`insert into tenants (id, name) values (${other}, 'ask fixture')`.execute(admin);
  assert.deepEqual(await found(await item({ tenant: other }), 'frank', room), []);
});

void test('everybody in the channel reads the sentence: let in later, an outer member sees no link and no owner, and later asks are refused', async () => {
  // A private channel: a public one's readers count as internal at most. So Frank's Agent asks another of his own.
  const room = await channel(['frank', 'bob'], { data_level: 'confidential' });
  const work = await item({ level: 'confidential' });
  const second = await agent('frank', 'personal');
  const asker = await asking(room, 'frank', franksOwn.id);
  const result = await ask(asker, 'ask_owner', work, [second.id]);
  assert.equal(result.outcome, 'posted', JSON.stringify(result));
  await letIn(room, 'erin');
  const seenBy = async (who: Who) => {
    const answer = (await pageOf(who, room)).find((message) => message.reply_to === result.message_id);
    assert.ok(answer, who);
    return answer;
  };
  // Each reader by their own right to the item. Erin's answer has no owner_id key at all.
  const forErin = await seenBy('erin');
  assert.deepEqual(forErin.work_item_fact, { role: 'answer', ask: 'ask_owner', work_item_id: work });
  assert.deepEqual(forErin.refs, [{ visible: false, type: 'work', id: null }]);
  assert.ok(!JSON.stringify(await pageOf('erin', room)).includes('"owner_id"'));
  const forFrank = await seenBy('frank');
  assert.deepEqual(forFrank.work_item_fact, { role: 'answer', ask: 'ask_owner', work_item_id: work, owner_id: people.bob.id });
  assert.deepEqual(forFrank.refs, [{ visible: true, type: 'work', id: work, title: itemTitle, status: 'in_progress' }]);
  // From now on the channel's lowest reader is Erin.
  const before = await said(room);
  assert.deepEqual(await ask(asker, 'ask_owner', work, [second.id]), denied('permission'));
  assert.deepEqual(await said(room), before);
  await complete(asker.token, asker.id, '好');
});

void test('the facts are read as the asked Agent\'s owner, not as the asker', async () => {
  // Erin (outer) owns the asked Agent and Frank (inner) asks. The channel's floor alone would stop this first, so it is
  // put out of the way here: what is left is each person's own tier.
  const room = await channel(['frank', 'erin']);
  const work = await item({ level: 'confidential' });
  const asker = await asking(room, 'frank', franksOwn.id);
  const result = await undone('frank', async (tx) => {
    await sql.raw(`create or replace function br_channel_floor(p_channel text) returns text language sql stable security definer
      set search_path = pg_catalog, public, pg_temp as $$ select 'secret'::text $$`).execute(tx);
    const own = (await sql<{ n: string }>`select count(*) as n from br_agent_ask_item(${tenantId}, ${work},
      ${people.frank.id}, ${room})`.execute(tx)).rows[0].n;
    const posted = (await sql<{ r: unknown }>`select br_post_agent_ask(${asker.id}, 'ask_status', ${work},
      ${[erinsOwn.id]}::text[], '{}'::text[]) as r`.execute(tx)).rows[0].r;
    const wrote = (await sql<{ n: string }>`select count(*) as n from messages where task_id = ${asker.id}`.execute(tx)).rows[0].n;
    return [own, posted, wrote];
  });
  assert.deepEqual(result, ['1', { refused: 'permission' }, '0']);
  await complete(asker.token, asker.id, '好');
});

void test('the server\'s answer raises the asking task to the item\'s level; above its chain, refused', async () => {
  // A private channel: a public one's readers count as internal at most. So each person's Agent asks another of their own.
  const room = await channel(['frank', 'bob'], { data_level: 'confidential' });
  const work = await item({ level: 'confidential' });
  const second = await agent('frank', 'personal');
  const asker = await asking(room, 'frank', franksOwn.id);
  assert.equal(await levelOf(asker.id), 'internal');
  const result = await ask(asker, 'ask_status', work, [second.id]);
  assert.equal(result.outcome, 'posted', JSON.stringify(result));
  assert.ok(result.answer);
  assert.equal(await levelOf(asker.id), 'confidential');
  await complete(asker.token, asker.id, '好');

  // Bob's company Agent at the outer position may hold internal at most: the answer is taken back, the asker's one
  // count stays (as for a refused sentence), the task's level does not move.
  const bobsTeam = await agent('bob', 'team', [], 'outer');
  const team = await asking(room, 'bob', bobsTeam.id);
  const before = await said(room);
  assert.deepEqual(await ask(team, 'ask_status', work, [bobsOwn.id]), denied('permission'));
  assert.deepEqual(await said(room), before);
  assert.equal(await levelOf(team.id), 'internal');
  assert.deepEqual(askedAudits(team.id).map((entry) => [entry.decision, entry.reason, entry.message_id]),
    [['refused', 'level', null]]);
  // An internal item is within its reach: answered, and the level stays.
  const low = await ask(team, 'ask_status', await item(), [bobsOwn.id]);
  assert.equal(low.outcome, 'posted', JSON.stringify(low));
  assert.equal(await levelOf(team.id), 'internal');
  await complete(team.token, team.id, '好');
});

// ---- Who is asked, how often ----------------------------------------------------------------------------------------

void test('one Agent at a time for the four, up to five for the others; a guest in the channel stops all six', async () => {
  const room = await channel(['carol', 'bob', 'erin'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  for (const code of ['ask_progress', 'ask_status', 'ask_owner', 'ask_due']) {
    assert.deepEqual(await ask(asker, code, work, [bobsOwn.id, erinsOwn.id]), denied('fanout_limit'), code);
  }
  assert.deepEqual(await counts(), {});
  assert.deepEqual(await said(room), []);
  // The same Agent twice is one.
  assert.equal((await ask(asker, 'ask_status', work, [bobsOwn.id, bobsOwn.id])).outcome, 'posted');
  const both = await ask(asker, 'ask_blocked', work, [bobsOwn.id, erinsOwn.id]);
  const question = both.message_id ?? '';
  const row = await rowOf(question);
  assert.ok(row?.ask_group_id);
  assert.deepEqual(both, { index: 0, outcome: 'posted', message_id: question, ask_group_id: row.ask_group_id, refused_count: 0 });
  assert.deepEqual([row.body, row.agent_ask, row.work_item_id], ['請問工作項目 ' + work + ' 卡在哪裡？', 'ask_blocked', work]);
  assert.equal((await tasksFor(question)).length, 2);
  // One Agent: no ask_group_id in the answer, and no answer of the server's. Another task: a question an Agent answers is
  // the only one of its task.
  const next = await asking(room);
  const one = await ask(next, 'ask_verified', work, [bobsOwn.id]);
  await complete(next.token, next.id, '好');
  assert.deepEqual(one, { index: 0, outcome: 'posted', message_id: one.message_id, refused_count: 0 });
  assert.equal((await rowOf(one.message_id))?.body, '請問工作項目 ' + work + ' 驗證完成了嗎？');
  await freshCounts();
  await letIn(room, 'gina');
  for (const code of ['ask_status', 'ask_blocked']) {
    assert.deepEqual(await ask(asker, code, work, [bobsOwn.id]), denied('guest_present'), code);
  }
  assert.deepEqual(await counts(), {});
  await complete(asker.token, asker.id, '好');
});

void test('a refusal counts the asking side once and the asked side never; over the asker\'s own limit nothing is added', async () => {
  const room = await channel(['carol', 'bob', 'erin'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  const { bob, carol } = people;
  const pair = carol.id + '>' + bob.id;
  const full = [
    ['agent', bobsOwn.id, 'day', bob.id, 15, 'daily_limit'], ['owner', bob.id, 'day', bob.id, 30, 'daily_limit'],
    ['owner', bob.id, 'hour', bob.id, 10, 'hourly_limit'], ['asker_pair', pair, 'day', carol.id, 10, 'daily_limit'],
    ['asker_pair', pair, 'hour', carol.id, 5, 'hourly_limit'],
  ] as const;
  for (const [kind, subject, window, owner, limit, refusal] of full) {
    await freshCounts();
    await fill(kind, subject, window, owner, limit);
    const from = await counts();
    assert.deepEqual(await ask(asker, 'ask_status', work, [bobsOwn.id]), denied(refusal), kind + ' ' + window);
    assert.deepEqual(added(from, await counts()), carolsSide(), kind + ' ' + window);
    assert.deepEqual(await said(room), [], kind + ' ' + window);
  }
  for (const [kind, subject, window, limit, refusal] of [['owner', carol.id, 'hour', 10, 'hourly_limit'],
    ['owner', carol.id, 'day', 30, 'daily_limit'], ['agent', fixtures.carolsOwn.id, 'day', 15, 'daily_limit']] as const) {
    await freshCounts();
    await fill(kind, subject, window, carol.id, limit);
    const from = await counts();
    assert.deepEqual(await ask(asker, 'ask_status', work, [bobsOwn.id]), denied(refusal));
    assert.deepEqual(await ask(asker, 'ask_blocked', work, [bobsOwn.id]), denied(refusal));
    // An item that may not be named stays 'permission', and adds nothing either.
    assert.deepEqual(await ask(asker, 'ask_status', 'wi_' + randomUUID(), [bobsOwn.id]), denied('permission'));
    assert.deepEqual(await counts(), from);
  }
  // Refused for the asked Agent: its owner takes no questions.
  await freshCounts();
  await sql`update agents set accept_agent_questions = false where id = ${erinsOwn.id}`.execute(admin);
  try {
    assert.deepEqual(await ask(asker, 'ask_status', work, [erinsOwn.id]), denied('not_accepting'));
    assert.deepEqual(await counts(), carolsSide());
  } finally {
    await sql`update agents set accept_agent_questions = true where id = ${erinsOwn.id}`.execute(admin);
  }
  assert.deepEqual(await said(room), []);
  await complete(asker.token, asker.id, '好');
});

void test('a fixed question is a round trip of its thread: the fourth is refused until a person writes there', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  for (const code of ['ask_status', 'ask_due', 'ask_owner']) {
    assert.equal((await ask(asker, code, work, [bobsOwn.id])).outcome, 'posted', code);
  }
  await complete(asker.token, asker.id, '好');
  // Another task on the same message: nothing asked by it yet, so the thread alone refuses.
  const next = await asking(room, 'carol', fixtures.carolsOwn.id, asker.root);
  const from = await counts();
  assert.deepEqual(await ask(next, 'ask_progress', work, [bobsOwn.id]), denied('thread_limit'));
  assert.deepEqual(await ask(next, 'ask_blocked', work, [bobsOwn.id]), denied('thread_limit'));
  assert.deepEqual(await counts(), from);
  assert.deepEqual(askedAudits(next.id).map((entry) => entry.reason), ['thread_limit', 'thread_limit']);
  await say('bob', room, '測試', '請繼續');
  assert.equal((await ask(next, 'ask_progress', work, [bobsOwn.id])).outcome, 'posted');
  await complete(next.token, next.id, '好');
});

void test('one transaction: when the last check on the sentences fails, no message, link or asked count stays', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  const { source } = (await sql<{ source: string }>`select pg_get_functiondef('br_agent_ask_question(text,text)'::regprocedure)
    as source`.execute(admin)).rows[0];
  assert.ok(source.includes('的狀態是什麼'));
  await sql.raw(source.replace('的狀態是什麼', '的報價是多少')).execute(admin);
  try {
    assert.deepEqual(await ask(asker, 'ask_status', work, [bobsOwn.id]), denied('permission'));
  } finally {
    await sql.raw(source).execute(admin);
  }
  assert.deepEqual(await said(room), []);
  assert.deepEqual((await sql`select 1 from message_object_refs where object_id = ${work}`.execute(admin)).rows, []);
  assert.deepEqual(await counts(), carolsSide());
  assert.deepEqual(askedAudits(asker.id).map((entry) => [entry.decision, entry.reason]), [['refused', 'permission']]);
  // The same for a question that had already made its reply task.
  const tasksBefore = await allTasks();
  await sql.raw(source.replace('卡在哪裡', '的預算多少')).execute(admin);
  try {
    assert.deepEqual(await ask(asker, 'ask_blocked', work, [bobsOwn.id]), denied('permission'));
  } finally {
    await sql.raw(source).execute(admin);
  }
  assert.equal(await allTasks(), tasksBefore);
  assert.deepEqual(await said(room), []);
  await complete(asker.token, asker.id, '好');
});

// ---- The link ---------------------------------------------------------------------------------------------------------

void test('the link is written only for a new Agent message of the caller\'s own task, in its channel, once', async () => {
  const room = await channel(['carol', 'bob']);
  const elsewhere = await channel(['carol', 'bob']);
  const work = await item();
  const high = await item({ level: 'confidential' });
  const asker = await asking(room);
  // Bob's running task in the same channel, to speak for another's.
  const bobs = await asking(room, 'bob', bobsOwn.id);
  interface Made { task?: string; channelId?: string; agentId?: string; author?: string; about?: string; age?: string }
  /** An Agent message written in this transaction, as the server's own functions write them. */
  const made = async (tx: DbTransaction, over: Made = {}) => {
    const id = 'msg_' + randomUUID();
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id,
        expects_reply, depth, work_item_id, created_at)
      select ${id}, ${tenantId}, c.id, c.last_seq + 1000, '測試', '假資料', ${over.author ?? people.carol.id}, 'agent_message',
        ${over.agentId ?? fixtures.carolsOwn.id}, ${over.task ?? asker.id}, true, 1, ${over.about ?? work},
        transaction_timestamp() - ${over.age ?? '0 seconds'}::interval
      from channels c where c.id = ${over.channelId ?? room}`.execute(tx);
    return id;
  };
  const link = async (tx: DbTransaction, task: string, message: string) => (await sql<{ ok: boolean }>`
    select br_link_agent_message(${task}, ${message}) as ok`.execute(tx)).rows[0].ok;
  const rows = async (tx: DbTransaction, message: string) => (await sql<{ object_id: string }>`select object_id
    from message_object_refs where message_id = ${message}`.execute(tx)).rows.map((row) => row.object_id);
  const tried = (who: Who, over: Made, task = asker.id) => undone(who, async (tx) => {
    const message = await made(tx, over);
    return [await link(tx, task, message), await rows(tx, message)];
  });
  assert.deepEqual(await tried('carol', {}), [true, [work]]);
  // Once: a second call writes nothing.
  assert.deepEqual(await undone('carol', async (tx) => {
    const message = await made(tx);
    return [await link(tx, asker.id, message), await link(tx, asker.id, message), await rows(tx, message)];
  }), [true, false, [work]]);
  // Another person's task, also named with their own message.
  assert.deepEqual(await tried('carol', { task: bobs.id, agentId: bobsOwn.id, author: people.bob.id }, bobs.id), [false, []]);
  // A message of another task, named with the caller's own.
  assert.deepEqual(await tried('carol', { task: bobs.id, agentId: bobsOwn.id, author: people.bob.id }), [false, []]);
  assert.deepEqual(await tried('carol', { channelId: elsewhere }), [false, []]);
  assert.deepEqual(await tried('carol', { about: high }), [false, []]);
  assert.deepEqual(await tried('carol', { age: '1 second' }), [false, []]);
  // A person's message, and one that does not exist.
  assert.deepEqual(await undone('carol', async (tx) =>
    [await link(tx, asker.id, asker.root), await rows(tx, asker.root)]), [false, []]);
  assert.equal(await undone('carol', (tx) => link(tx, asker.id, 'msg_' + randomUUID())), false);
  await complete(asker.token, asker.id, '好');
  await complete(bobs.token, bobs.id, '好');
});

// ---- ask_blocked and ask_verified: always the owner's card -----------------------------------------------------------

void test('卡在哪 and 驗證: the answer always waits on its owner\'s card; a guest who joined stops it', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const bob = await bridgeOf('bob');
  for (const code of ['ask_blocked', 'ask_verified']) {
    const asker = await asking(room);
    const question = (await ask(asker, code, work, [bobsOwn.id])).message_id ?? '';
    const task = await replyTask(question, bobsOwn.id);
    await claim(bob.token, task);
    // An answering Agent asks nobody, by the route or past it.
    const from = await counts();
    assert.deepEqual(await ask({ ...asker, id: task, token: bob.token }, 'ask_status', work, [fixtures.alicesOwn.id]),
      denied('permission'));
    assert.deepEqual(await undone('bob', async (tx) => (await sql<{ r: unknown }>`select br_post_agent_ask(${task},
      'ask_status', ${work}, ${[fixtures.alicesOwn.id]}::text[], '{}'::text[]) as r`.execute(tx)).rows[0].r),
    { refused: 'permission' });
    assert.deepEqual(await counts(), from);
    // A text the speech check lets through on its own.
    assert.deepEqual(await write(bob.token, task, '已完成。'), { index: 0, outcome: 'confirm_card' }, code);
    const held = (await said(room)).at(-1);
    const row = await rowOf(held);
    assert.ok(row);
    assert.equal(row.reply_to, question);
    assert.match(row.body, /^這題涉及需要確認的內容/);
    assert.equal((await targetsOf(question))[bobsOwn.id][0], 'held');
    const card = await cardOf('bob', task);
    assert.ok(card);
    assert.deepEqual([card.speech_draft, card.held_message_id, card.ask_agent_ids], ['已完成。', held, undefined]);
    assert.deepEqual(await approved('bob', card.id, '等測試報告，目前沒有卡住'), [undefined, 'answered']);
    assert.equal((await rowOf(held))?.body, '等測試報告，目前沒有卡住');
    await complete(bob.token, task, '好');
    await complete(asker.token, asker.id, '好');
  }
  const last = (await ask(await asking(room), 'ask_blocked', work, [bobsOwn.id])).message_id ?? '';
  const task = await replyTask(last, bobsOwn.id);
  await claim(bob.token, task);
  await letIn(room, 'gina');
  const before = await said(room);
  const sent = await bridgeCall(bob.token, '/tasks/' + task + '/events', { events: [
    { type: 'agent_message', to_agent_ids: [], body: '已完成。' }] });
  assert.equal(sent.status, 403, JSON.stringify(sent.json));
  assert.deepEqual(await said(room), before);
});

void test('an item raised after the question: its owner\'s Agent may not answer, nor its owner approve', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const raise = (level: string) => sql`update work_items set data_level = ${level} where id = ${work}`.execute(admin);
  const asker = await asking(room);
  const bob = await bridgeOf('bob');
  const question = (await ask(asker, 'ask_verified', work, [bobsOwn.id])).message_id ?? '';
  const task = await replyTask(question, bobsOwn.id);
  await claim(bob.token, task);
  await raise('confidential');
  assert.deepEqual(await write(bob.token, task, '已完成。'), denied('permission'));
  assert.deepEqual(await said(room), [question]);
  await raise('internal');
  assert.deepEqual(await write(bob.token, task, '已完成。'), { index: 0, outcome: 'confirm_card' });
  const card = await cardOf('bob', task);
  assert.ok(card?.held_message_id);
  const held = await rowOf(card.held_message_id);
  await raise('confidential');
  assert.deepEqual(await approved('bob', card.id, '已完成'), ['permission', 'pending']);
  assert.deepEqual(await rowOf(card.held_message_id), held);
  await raise('internal');
  assert.deepEqual(await approved('bob', card.id, '已完成'), [undefined, 'answered']);
  await complete(bob.token, task, '好');
  await complete(asker.token, asker.id, '好');
});

// ---- A held question: its owner approves it ------------------------------------------------------------------------------

const draft = '請問這張報價是 50 萬嗎？';
/** Carol's Agent's free-text question (or this asker's), held: its running task and the card. */
async function heldQuestion(room: string, to: string[], made?: Asker) {
  const asker = made ?? await asking(room);
  assert.deepEqual(await write(asker.token, asker.id, draft, to), { index: 0, outcome: 'confirm_card' });
  const card = await cardOf(asker.who, asker.id);
  assert.ok(card);
  await freshCounts();
  return { asker, card };
}
const discard = async (who: Who, cardId: string) =>
  (await call(who, '/decision-cards/' + cardId, { option_id: 'discard' })).status;
const releases = (cardId: string) => auditFor(cardId).filter((entry) => entry.action === 'a2a.ask_released')
  .map((entry) => entry.metadata as Record<string, unknown>);

void test('free text waits on the card, its owner alone approves it, to the Agents it asked', async () => {
  const room = await channel(['carol', 'bob', 'erin'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id, erinsOwn.id]);
  assert.deepEqual(card.options, [{ id: 'approve', label: '核准送出（可改字）', detail: '' },
    { id: 'revise', label: '請 Agent 改寫', detail: '' }, { id: 'discard', label: '放棄這則發言', detail: '' }]);
  assert.deepEqual([card.speech_draft, card.ask_agent_ids, card.held_message_id],
    [draft, [bobsOwn.id, erinsOwn.id], undefined]);
  const [fixed] = await said(room);
  const fixedRow = await rowOf(fixed);
  assert.match(fixedRow?.body ?? '', /^這題涉及金額/);
  assert.ok(!JSON.stringify(await pageOf('bob', room)).includes('50 萬'));
  // Nobody else reads the card, so nor the list: not the asked Agents' owners.
  for (const who of ['bob', 'erin'] as const) {
    assert.ok(!JSON.stringify((await call(who, '/decision-cards?status=pending')).json).includes(card.id), who);
    assert.equal((await approve(who, card.id, '好')).status, 404, who);
  }
  // The ordinary answer does not approve; the request names no Agents; a Bridge token never approves.
  assert.equal((await call('carol', api(agentApiPaths.answerDecisionCard(card.id)), { option_id: 'approve' })).status, 400);
  assert.equal((await call('carol', '/decision-cards/' + card.id + '/release',
    { body: '好', ask_agent_ids: [fixtures.alicesOwn.id] })).status, 400);
  const bridgeTry = await fetch('http://' + base + '/api/decision-cards/' + card.id + '/release', {
    method: 'POST', body: JSON.stringify({ body: '好' }),
    headers: { authorization: 'Bearer ' + asker.token, cookie: 'dm_user=' + people.carol.id, 'content-type': 'application/json' },
  });
  assert.equal(bridgeTry.status, 401);
  assert.deepEqual(await said(room), [fixed]);
  assert.deepEqual(releases(card.id), []);

  const text = '請問這張單準備好了嗎？';
  assert.deepEqual(await approved('carol', card.id, text), [undefined, 'answered']);
  const [, sent, ...more] = await said(room);
  assert.deepEqual(more, []);
  const row = await rowOf(sent);
  assert.ok(row?.ask_group_id);
  // A new message; the fixed sentence stays as it was.
  assert.deepEqual(row, { body: text, author_id: people.carol.id, agent_id: fixtures.carolsOwn.id, task_id: asker.id,
    topic: '測試', expects_reply: true, reply_to: null, depth: 1, work_item_id: null, agent_ask: null,
    agent_ask_owner_id: null, ask_group_id: row.ask_group_id });
  assert.deepEqual(await rowOf(fixed), fixedRow);
  assert.deepEqual((await tasksFor(sent)).map((task) => task.agent_id).sort(), [bobsOwn.id, erinsOwn.id].sort());
  assert.deepEqual(await counts(), { ...carolsSide(), ...pairOf('carol', 'bob'), ...pairOf('carol', 'erin') });
  assert.equal(await statusOf(asker.id), 'running');
  assert.deepEqual(releases(card.id), [{ card_id: card.id, task_id: asker.id, channel_id: room,
    agent_ids: [bobsOwn.id, erinsOwn.id], decision: 'allowed', reason: null, edited: true, message_id: sent }]);
  assert.ok(!JSON.stringify(audited).includes(text));
  // Ended: no second release.
  assert.equal((await approve('carol', card.id, text)).status, 409);
  await complete(asker.token, asker.id, '好');
});

// Made up here, in pieces, so that no scanner takes it for a real key.
const madeUpKey = 'sk-' + 'ant-api03-' + 'a1B2'.repeat(6);
const withKey = '請用 ' + madeUpKey + ' 查一下';
const keyRefusal = { status: 400, json: { error: { code: 'KEY_IN_TEXT', message: keyRefusalMessages.sent, retryable: false } } };

void test('a question approved with a key in its text is not sent and the card stays; without the key it goes out', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  assert.deepEqual(await approve('carol', card.id, withKey), keyRefusal);
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await counts(), {});
  assert.deepEqual([(await cardOf('carol', asker.id))?.id, await statusOf(asker.id)], [card.id, 'awaiting_decision']);
  assert.deepEqual(releases(card.id), []);
  assert.ok(!JSON.stringify(audited).includes(madeUpKey));
  assert.deepEqual(await approved('carol', card.id, 'sk-learn 怎麼安裝？'), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, 'sk-learn 怎麼安裝？');
  await complete(asker.token, asker.id, '好');
});

void test('a key that is whole only once a name is taken out of the approved question is not sent either', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  const nobody = '@[carol](usr_' + randomUUID() + ')';
  assert.deepEqual(await approve('carol', card.id, '請用 AKIA' + 'ABCD'.repeat(2) + nobody + 'ABCD'.repeat(2) + ' 查一下'), keyRefusal);
  assert.deepEqual(await said(room), before);
  assert.equal(await discard('carol', card.id), 200);
  await complete(asker.token, asker.id, '好');
});

void test('a held question that holds a key already is not sent as it is either; its owner may still drop it', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  await sql`update decision_cards set speech_draft = ${withKey} where id = ${card.id}`.execute(admin);
  assert.deepEqual(await approve('carol', card.id, withKey), keyRefusal);
  assert.deepEqual(await said(room), before);
  assert.equal(await discard('carol', card.id), 200);
  await complete(asker.token, asker.id, '好');
});

void test('a key in the text changes no answer about the card: 404 for anyone else, 409 once it ended', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const other = await approve('bob', card.id, '好了嗎？');
  assert.equal(other.status, 404);
  assert.deepEqual(await approve('bob', card.id, withKey), other);
  assert.equal(await discard('carol', card.id), 200);
  const ended = await approve('carol', card.id, '好了嗎？');
  assert.equal(ended.status, 409);
  assert.deepEqual(await approve('carol', card.id, withKey), ended);
  await complete(asker.token, asker.id, '好');
});

void test('approved as it is: edited is false, and the text goes out as the owner saw it', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  assert.deepEqual(await approved('carol', card.id, draft), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, draft);
  assert.deepEqual(releases(card.id).map((entry) => entry.edited), [false]);
  await complete(asker.token, asker.id, '好');
});

void test('approval checks each Agent again: some refused are marked, all refused leaves the card waiting', async () => {
  const room = await channel(['carol', 'bob', 'erin'], { visibility: 'public' });
  const accept = (agentId: string, on: boolean) => sql`update agents set accept_agent_questions = ${on}
    where id = ${agentId}`.execute(admin);
  const some = await heldQuestion(room, [bobsOwn.id, erinsOwn.id]);
  await accept(erinsOwn.id, false);
  try {
    assert.deepEqual(await approved('carol', some.card.id, '好了嗎？'), [undefined, 'answered']);
    const sent = (await said(room)).at(-1) ?? '';
    assert.deepEqual(await targetsOf(sent), { [bobsOwn.id]: ['waiting', null], [erinsOwn.id]: ['refused', 'not_accepting'] });
    assert.deepEqual((await tasksFor(sent)).map((task) => task.agent_id), [bobsOwn.id]);
    await complete(some.asker.token, some.asker.id, '好');

    const all = await heldQuestion(room, [erinsOwn.id]);
    const before = await said(room);
    assert.deepEqual(await approved('carol', all.card.id, '好了嗎？'), ['not_accepting', 'pending']);
    assert.deepEqual(await said(room), before);
    assert.deepEqual(await counts(), carolsSide());
    assert.equal(await statusOf(all.asker.id), 'awaiting_decision');
    assert.deepEqual(releases(all.card.id).map((entry) => [entry.decision, entry.reason, entry.message_id]),
      [['refused', 'not_accepting', null]]);
    await accept(erinsOwn.id, true);
    assert.deepEqual(await approved('carol', all.card.id, '好了嗎？'), [undefined, 'answered']);
    await complete(all.asker.token, all.asker.id, '好');
  } finally {
    await accept(erinsOwn.id, true);
  }
});

void test('the levels again at the approval: a lower reader let in, or the item raised, refuses; nothing goes out', async () => {
  const refusedOnce = async (who: Who, room: string, card: { id: string }, taskId: string) => {
    const before = await said(room);
    const from = await counts();
    assert.deepEqual(await approved(who, card.id, '好了嗎？'), ['level', 'pending']);
    assert.deepEqual(await said(room), before);
    assert.deepEqual(await counts(), from);
    assert.equal(await statusOf(taskId), 'awaiting_decision');
    assert.deepEqual(releases(card.id).map((entry) => [entry.decision, entry.reason, entry.message_id]),
      [['refused', 'level', null]]);
  };
  // Erin (outer, reads internal) let in to a confidential channel after the card opened. A private one: a public
  // channel's readers count as internal at most. So Frank's Agent asks another of his own.
  const room = await channel(['frank', 'bob'], { data_level: 'confidential' });
  const second = await agent('frank', 'personal');
  const lower = await heldQuestion(room, [second.id], await asking(room, 'frank', franksOwn.id));
  await letIn(room, 'erin');
  await refusedOnce('frank', room, lower.card, lower.asker.id);
  await sql`delete from channel_members where channel_id = ${room} and user_id = ${people.erin.id}`.execute(admin);
  assert.deepEqual(await approved('frank', lower.card.id, '好了嗎？'), [undefined, 'answered']);
  await complete(lower.asker.token, lower.asker.id, '好');

  // The work item the task is about, raised above the channel's lowest reader after the card opened.
  const plain = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const raise = (level: string) => sql`update work_items set data_level = ${level} where id = ${work}`.execute(admin);
  const about = await heldQuestion(plain, [bobsOwn.id], await asking(plain, 'carol', fixtures.carolsOwn.id, undefined, work));
  await raise('confidential');
  await refusedOnce('carol', plain, about.card, about.asker.id);
  await raise('internal');
  assert.deepEqual(await approved('carol', about.card.id, '好了嗎？'), [undefined, 'answered']);
  await complete(about.asker.token, about.asker.id, '好');
});

void test('after reading a limited document a task puts fixed questions only to its asker\'s own Agents, a held one too', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const second = await agent('carol', 'personal');
  const mark = (taskId: string) => sql`update agent_tasks set limited_touched = true where id = ${taskId}`.execute(admin);
  const asker = await asking(room);
  await mark(asker.id);
  for (const [code, to] of [['ask_status', [bobsOwn.id]], ['ask_blocked', [second.id, bobsOwn.id]]] as const) {
    assert.deepEqual(await ask(asker, code, work, [...to]), denied('permission'), code);
  }
  assert.deepEqual(await said(room), []);
  assert.deepEqual(await counts(), {});
  assert.deepEqual(askedAudits(asker.id).map((entry) => [entry.decision, entry.reason]),
    [['refused', 'limited_source'], ['refused', 'limited_source']]);
  limitedRefusals.add(asker.id);
  // Her own second Agent is asked as before.
  const own = await ask(asker, 'ask_status', work, [second.id]);
  assert.ok(own.answer?.ask === 'ask_status', JSON.stringify(own));
  assert.deepEqual([own.outcome, own.answer.status], ['posted', 'in_progress']);
  await complete(asker.token, asker.id, '好');

  // The document read while the question waited: the approval asks again, and the card stays.
  const held = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  await mark(held.asker.id);
  assert.deepEqual(await approved('carol', held.card.id, '好了嗎？'), ['permission', 'pending']);
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await counts(), {});
  assert.deepEqual(releases(held.card.id).map((entry) => [entry.decision, entry.reason, entry.message_id]),
    [['refused', 'limited_source', null]]);
  limitedRefusals.add(held.card.id);
  assert.equal(await discard('carol', held.card.id), 200);
  await complete(held.asker.token, held.asker.id, '好');
});

void test('a task started in a private channel puts no question, fixed or free, to another person Agent or a company Agent', async () => {
  const room = await channel(['carol', 'bob']);
  const work = await item();
  const asker = await asking(room);
  const targets = [bobsOwn.id, fixtures.team.id];
  for (const id of targets) {
    for (const code of ['ask_status', 'ask_blocked']) {
      assert.deepEqual(await ask(asker, code, work, [id]), denied('permission'), code);
    }
    assert.deepEqual(await write(asker.token, asker.id, draft, [id]), denied('permission'));
  }
  assert.deepEqual(askedAudits(asker.id).map((entry) => [entry.agent_ids, entry.decision, entry.reason]),
    targets.flatMap((id) => [1, 2].map(() => [[id], 'refused', 'limited_source'])));
  limitedRefusals.add(asker.id);
  assert.deepEqual(await said(room), []);
  assert.deepEqual(await counts(), {});
  assert.equal(await cardOf('carol', asker.id), undefined);
  await complete(asker.token, asker.id, '好');
});

void test('a held question made into a work item or a decision copies the fixed sentence, never the draft', async () => {
  // Only messages of a channel with public visibility may be copied out, and a decision takes them only when the channel's
  // data level is public or internal.
  const made = await call('alice', '/channels', { name: unique('a2a-ask'), visibility: 'public', data_level: 'internal',
    member_ids: [people.carol.id, people.bob.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const room = channelRecord.parse(made.json).id;
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  assert.ok(card.speech_draft?.includes('50 萬'));
  const [fixed] = await said(room);
  const sentence = (await rowOf(fixed))?.body ?? '';
  assert.match(sentence, /^這題涉及金額/);
  const promote = async (target: 'work_item' | 'decision') => {
    const done = await call('carol', '/promotions', { source_kind: 'channel', channel_id: room, message_ids: [fixed],
      target_kind: target, title: '假資料' });
    assert.equal(done.status, 201, JSON.stringify(done.json));
    return promotionMade.parse(done.json).object_id;
  };
  const workId = await promote('work_item');
  await sql`update channels set data_level = 'public' where id = ${room}`.execute(admin);
  const decisionId = await promote('decision');
  const copies = (await sql<{ copied: string }>`select description as copied from work_items where id = ${workId}
    union all select context from decisions where id = ${decisionId}`.execute(admin)).rows.map((row) => row.copied);
  assert.equal(copies.length, 2);
  for (const copied of copies) {
    assert.ok(copied.includes(sentence), copied);
    assert.ok(!copied.includes('50 萬'), copied);
  }
  assert.equal(await discard('carol', card.id), 200);
  await complete(asker.token, asker.id, '好');
});

void test('the edited text: no @所有人 or @頻道, only people of the channel are named, by the server\'s name, and counted', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  for (const body of ['@所有人 好了嗎？', '請看 @頻道', '＠所有人 好了嗎？', '@[所有人](' + people.bob.id + ') 好了嗎？', '@everyone']) {
    assert.deepEqual(await approved('carol', card.id, body), ['permission', 'pending'], body);
  }
  assert.deepEqual(await said(room), before);
  assert.deepEqual(await counts(), {});
  assert.deepEqual(await approved('carol', card.id, '請 @[老闆](' + people.bob.id + ') 看，@[外人](' + people.hank.id + ')好了嗎？'),
    [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '請 @[bob](' + people.bob.id + ') 看，好了嗎？');
  const mentions = Object.entries(await counts()).filter(([key]) => key.startsWith('agent_mention:'));
  assert.ok(mentions.length > 0);
  assert.ok(mentions.every(([key, count]) => key.includes(fixtures.carolsOwn.id) && count === 1), JSON.stringify(mentions));
  await complete(asker.token, asker.id, '好');
});

void test('the posted text of an approved question calls no audience: refused, the card stays, nothing is kept', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  for (const body of ['@@[x](usr_nobody)所有人 好了嗎？', '＠@[x](usr_nobody)所有人 好了嗎？', '好了嗎？ @@[x](usr_nobody)everyone']) {
    assert.deepEqual(await approved('carol', card.id, body), ['permission', 'pending'], body);
    assert.deepEqual(await said(room), before, body);
    assert.deepEqual(await counts(), {}, body);
  }
  // A mention of nobody inside plain text is taken out, and the rest is posted.
  assert.deepEqual(await approved('carol', card.id, '好@[x](usr_nobody)了嗎？'), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '好了嗎？');
  assert.deepEqual(Object.keys(await counts()).filter((key) => key.startsWith('agent_mention:')), []);
  await complete(asker.token, asker.id, '好');
});

void test('the posted text of an approved question holds only mentions the server wrote: refused, the card stays, nothing is counted', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  const bob = '@[bob](' + people.bob.id + ')';
  // A mention of this person with another mention, of nobody, inside its id.
  const split = (id: string, name: string) => '@[' + name + '](usr_@[x](usr_nobody)' + id.slice('usr_'.length) + ')';
  for (const body of [split(people.hank.id, '老闆') + ' 好了嗎？', split(people.bob.id, 'bob') + ' 好了嗎？',
    bob + split(people.bob.id, '老闆') + ' 好了嗎？']) {
    assert.deepEqual(await approved('carol', card.id, body), ['permission', 'pending'], body);
    assert.deepEqual(await said(room), before, body);
    assert.deepEqual(await counts(), {}, body);
  }
  assert.deepEqual(await approved('carol', card.id, '好了@[外人](' + people.hank.id + ')嗎？ @[老闆](' + people.bob.id + ')'),
    [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '好了嗎？ ' + bob);
  const mentions = Object.entries(await counts()).filter(([key]) => key.startsWith('agent_mention:'));
  assert.ok(mentions.length > 0);
  assert.ok(mentions.every(([, count]) => count === 1), JSON.stringify(mentions));
  await complete(asker.token, asker.id, '好');
});

void test('refused for the thread limit, the card waits; a person writes in that topic and the approval works', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  for (const code of ['ask_status', 'ask_due', 'ask_owner']) {
    assert.equal((await ask(asker, code, work, [bobsOwn.id])).outcome, 'posted');
  }
  assert.deepEqual(await write(asker.token, asker.id, draft, [bobsOwn.id]), { index: 0, outcome: 'confirm_card' });
  const card = await cardOf('carol', asker.id);
  assert.ok(card);
  const from = await counts();
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), ['thread_limit', 'pending']);
  await say('bob', room, '別的話題', '好');
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), ['thread_limit', 'pending']);
  assert.deepEqual(await counts(), from);
  await say('bob', room, '測試', '好');
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
  await complete(asker.token, asker.id, '好');
});

void test('a held answer whose question is gone gets reply_closed; its owner still discards the card and the task goes on', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const asker = await asking(room);
  const bob = await bridgeOf('bob');
  const question = (await ask(asker, 'ask_blocked', await item(), [bobsOwn.id])).message_id ?? '';
  const task = await replyTask(question, bobsOwn.id);
  await claim(bob.token, task);
  assert.deepEqual(await write(bob.token, task, '等廠商回覆'), { index: 0, outcome: 'confirm_card' });
  const card = await cardOf('bob', task);
  assert.ok(card);
  // The row only, as another transaction would leave it between the card's read and its release (the removal route also
  // cancels the waiting task).
  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin' where id = ${question}`.execute(admin);
  assert.deepEqual(await approved('bob', card.id, '等廠商回覆'), ['reply_closed', 'pending']);
  assert.equal(await discard('bob', card.id), 200);
  assert.equal(await cardOf('bob', task), undefined);
  assert.equal(await statusOf(task), 'running');
  await complete(asker.token, asker.id, '好');
});

void test('a guest or a full quota at the approval: refused, nothing is sent and the card waits', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  await letIn(room, 'gina');
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), ['guest_present', 'pending']);
  assert.deepEqual(await counts(), {});
  await sql`delete from channel_members where channel_id = ${room} and user_id = ${people.gina.id}`.execute(admin);
  await fill('owner', people.carol.id, 'hour', people.carol.id, 10);
  const from = await counts();
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), ['hourly_limit', 'pending']);
  assert.deepEqual(await counts(), from);
  assert.deepEqual(await said(room), before);
  await freshCounts();
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
  await complete(asker.token, asker.id, '好');
});

void test('pressed twice at once: one message; the database releases only a waiting card, for its owner', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  const released = (who: Who) => undone(who, async (tx) => {
    // The card's status alone: the task is put back to waiting, as it is while a card waits.
    await sql`update agent_tasks set status = 'awaiting_decision' where id = ${asker.id}`.execute(tx);
    return (await sql<{ r: { refused?: string } }>`select br_release_agent_ask(${card.id}, '好了嗎？', 0, '{}') as r`
      .execute(tx)).rows[0].r;
  });
  await assert.rejects(released('bob'), /not your held question/);
  const both = await Promise.all([approve('carol', card.id, '好了嗎？'), approve('carol', card.id, '好了嗎？')]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409]);
  assert.equal((await said(room)).length, before.length + 1);
  assert.deepEqual(await released('carol'), { refused: 'reply_closed' });
  await complete(asker.token, asker.id, '好');
});

void test('br_post_agent_ask asks for the person of the task only: anyone else in the company gets 42501', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await item();
  const asker = await asking(room);
  const direct = (who: Who, targets: string[]) => undone(who, async (tx) => (await sql<{ r: unknown }>`
    select br_post_agent_ask(${asker.id}, 'ask_status', ${work}, ${targets}::text[], '{}'::text[]) as r`.execute(tx)).rows[0].r);
  // Two Agents are refused before br_post_agent_message asks about the task again: this function's own check comes first.
  const two = [bobsOwn.id, fixtures.alicesOwn.id];
  for (const targets of [[bobsOwn.id], two]) {
    await assert.rejects(direct('bob', targets), { code: '42501', message: 'not your task' }, String(targets.length));
  }
  assert.deepEqual(await direct('carol', two), { refused: 'fanout_limit' });
  await complete(asker.token, asker.id, '好');
});

void test('a card from before this change takes no release; a question to no real Agent id opens no card', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const before = await said(room);
  await sql`update decision_cards set ask_agent_ids = null where id = ${card.id}`.execute(admin);
  assert.equal((await approve('carol', card.id, '好了嗎？')).status, 409);
  // The database by itself too: with no Agents on the card, 178 would post the text to nobody.
  assert.deepEqual(await undone('carol', async (tx) => (await sql<{ r: unknown }>`select br_release_agent_ask(${card.id},
    '好了嗎？', 0, '{}') as r`.execute(tx)).rows[0].r), { refused: 'reply_closed' });
  assert.deepEqual(await said(room), before);
  assert.equal(await discard('carol', card.id), 200);
  await complete(asker.token, asker.id, '好');
  // A task that asked nothing yet: the ids alone refuse.
  const next = await asking(room);
  assert.deepEqual(await write(next.token, next.id, draft, ['請匯款']), denied('permission'));
  assert.equal(await cardOf('carol', next.id), undefined);
  assert.equal(await statusOf(next.id), 'running');
  assert.deepEqual(await said(room), before);
  await complete(next.token, next.id, '好');
});

// ---- A reply while the channel does not let Agents speak: the whole chain's source decides -----------------------------

const autoSpeak = (room: string, on: boolean) => sql`update channels set agent_auto_speak = ${on}
  where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
/** Carol's Agent asked Bob's while the channel let Agents speak; the switch is off when Bob's Agent works on its answer. */
async function answeringWhenOff(room: string) {
  const asker = await asking(room);
  await autoSpeak(room, true);
  const posted = await write(asker.token, asker.id, '進行中。', [bobsOwn.id]);
  await autoSpeak(room, false);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const question = posted.message_id ?? '';
  const task = await replyTask(question, bobsOwn.id);
  const { token } = await bridgeOf('bob');
  await claim(token, task);
  return { asker, question, task, token };
}
type Answering = Awaited<ReturnType<typeof answeringWhenOff>>;
const finish = async ({ asker, task, token }: Answering) => {
  await complete(token, task, '好');
  await complete(asker.token, asker.id, '好');
};
/** Refused for the switch: nothing in the channel, no card, and the question still waits. */
const switchRefuses = async (room: string, { question, task, token }: Answering, label: string) => {
  const before = await said(room);
  assert.deepEqual(await write(token, task, '等廠商回覆'), denied('auto_speak_off'), label);
  assert.deepEqual(await said(room), before, label);
  assert.equal(await cardOf('bob', task), undefined, label);
  assert.equal((await targetsOf(question))[bobsOwn.id][0], 'waiting', label);
};
const replyStarted = (who: Who, taskId: string) => withSession(db, { tenantId, userId: people[who].id }, async (tx) =>
  (await sql<{ started: boolean }>`select br_a2a_reply_started(${taskId}) as started`.execute(tx)).rows[0].started);
const removeRow = (id: string) => sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin'
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin);

void test('the switch off: the answer in a chain a person started waits on its owner\'s card, and goes out when approved', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await answeringWhenOff(room);
  // Only for the reply task's own person, and only for a task a question waits for.
  assert.deepEqual([await replyStarted('bob', work.task), await replyStarted('carol', work.task),
    await replyStarted('carol', work.asker.id)], [true, false, false]);
  assert.deepEqual(await write(work.token, work.task, '等廠商回覆'), { index: 0, outcome: 'confirm_card' });
  // Held: the question waits for it no more.
  assert.equal(await replyStarted('bob', work.task), false);
  const card = await cardOf('bob', work.task);
  assert.ok(card);
  assert.deepEqual(await approved('bob', card.id, '等廠商回覆'), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '等廠商回覆');
  await finish(work);
});

void test('the switch off: a fixed safe sentence answers at once in a chain a person started, with no card', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await answeringWhenOff(room);
  const before = await said(room);
  const sent = await write(work.token, work.task, '已完成。');
  assert.equal(sent.outcome, 'posted', JSON.stringify(sent));
  assert.ok(sent.message_id);
  assert.deepEqual(await said(room), [...before, sent.message_id]);
  const row = await rowOf(sent.message_id);
  assert.deepEqual([row?.body, row?.reply_to, row?.agent_id, row?.agent_ask],
    ['已完成。', work.question, bobsOwn.id, null]);
  assert.equal(await cardOf('bob', work.task), undefined);
  assert.equal((await targetsOf(work.question))[bobsOwn.id][0], 'replied');
  await finish(work);
});

void test('the switch off: no answer in a chain from a schedule, from another Agent\'s task or from another channel', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await answeringWhenOff(room);
  const origin = (value: string) => sql`update agent_tasks set origin = ${value}
    where tenant_id = ${tenantId} and id = ${work.asker.id}`.execute(admin);
  const handedOnBy = (parent: string | null) => sql`update handoffs set parent_task_id = ${parent}
    where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where tenant_id = ${tenantId}
      and id = ${work.asker.id})`.execute(admin);
  await origin('schedule');
  await switchRefuses(room, work, 'schedule');
  await origin('person');
  await handedOnBy('tsk_ask_' + randomUUID());
  await switchRefuses(room, work, 'handed on by another Agent');
  await handedOnBy(null);
  // The same task, its chain as it was: the source alone decided.
  assert.equal(await replyStarted('bob', work.task), true);
  await finish(work);

  // Started here, or it would have asked nothing; its first message is then one of the other channel.
  const here = await channel(['carol', 'bob'], { visibility: 'public' });
  const elsewhere = await answeringWhenOff(here);
  const away = await say('carol', room, '測試');
  await sql`update handoffs set body = jsonb_set(body, '{entry,message_id}', to_jsonb(${away}::text))
    where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where tenant_id = ${tenantId}
      and id = ${elsewhere.asker.id})`.execute(admin);
  await switchRefuses(here, elsewhere, 'another channel');
  await finish(elsewhere);
});

void test('the switch off: only the answer leans on the chain; what the reply task asks or starts itself is its own start', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await answeringWhenOff(room);
  const session = { tenantId, userId: people.bob.id };
  const gate = (kind: 'ask' | 'reply') => withSession(db, session, (tx) => gateA2aChannelMessage(tx, session, {
    id: work.task, origin_user_id: people.bob.id, origin: 'a2a', agent_id: bobsOwn.id, status: 'running',
    data_level: 'internal', handoff: { entry: { kind: 'channel', channel_id: room, topic: '測試', message_id: work.question },
      context: { message_ids: [], source_ids: [] } },
  } as unknown as Parameters<typeof gateA2aChannelMessage>[2], '進行中。', {
    requestA2aSpeechReview: () => Promise.reject(new Error('no card is asked for here')),
  }, kind, kind === 'ask' ? [fixtures.alicesOwn.id] : []));
  assert.equal((await gate('reply')).outcome, 'allow');
  assert.deepEqual(await gate('ask'), { outcome: 'denied', reason: 'auto_speak_off' });
  // By the route an answering Agent asks nobody at all.
  const before = await said(room);
  assert.deepEqual(await write(work.token, work.task, '進行中。', [fixtures.alicesOwn.id]), denied('permission'));
  assert.deepEqual(await said(room), before);
  await finish(work);
});

void test('the switch off: a chain a person started still ends at the third level', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const work = await answeringWhenOff(room);
  // Two levels put above the question, as the admin: it becomes the third.
  const [first, second] = ['msg_ask_' + randomUUID(), 'msg_ask_' + randomUUID()];
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id,
      expects_reply, reply_to, depth)
    select ${first}, tenant_id, channel_id, seq + 100000, topic, '第一層', author_id, kind, agent_id, task_id, true, null, 1
    from messages where tenant_id = ${tenantId} and id = ${work.question}`.execute(admin);
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, task_id,
      expects_reply, reply_to, depth)
    select ${second}, tenant_id, channel_id, seq + 1, topic, '第二層', ${people.bob.id}, kind, ${bobsOwn.id}, ${work.task},
      true, id, 2 from messages where tenant_id = ${tenantId} and id = ${first}`.execute(admin);
  await sql`update messages set reply_to = ${second}, depth = 3, expects_reply = false
    where tenant_id = ${tenantId} and id = ${work.question}`.execute(admin);
  assert.equal(await replyStarted('bob', work.task), true);
  const before = await said(room);
  assert.deepEqual(await write(work.token, work.task, '已完成。'), denied('reply_depth'));
  assert.deepEqual(await said(room), before);
  await finish(work);
});

void test('the switch off: once the person\'s first message is removed, neither an answer nor its approval goes out', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const late = await answeringWhenOff(room);
  await removeRow(late.asker.root);
  await switchRefuses(room, late, 'source removed');
  await finish(late);

  const held = await answeringWhenOff(room);
  assert.deepEqual(await write(held.token, held.task, '等廠商回覆'), { index: 0, outcome: 'confirm_card' });
  const card = await cardOf('bob', held.task);
  assert.ok(card);
  const before = await said(room);
  await removeRow(held.asker.root);
  assert.deepEqual(await approved('bob', card.id, '等廠商回覆'), ['auto_speak_off', 'pending']);
  assert.deepEqual(await said(room), before);
  assert.match((await rowOf(before.at(-1)))?.body ?? '', /^這題涉及需要確認的內容/);
  assert.equal(await discard('bob', card.id), 200);
  await finish(held);
});

// ---- An archived channel, the owner's Computer Use, and work that used local files ---------------------------------------

/** Archives a channel (or opens it again), its messages, and what else a message changes: counts and the last number. */
const archiving = (room: string) => ({
  archive: (archived: boolean, on: typeof admin = admin) =>
    sql`update channels set archived = ${archived} where id = ${room}`.execute(on),
  shown: async () => (await sql`select id, seq, body, agent_ask from messages where channel_id = ${room} order by seq`
    .execute(admin)).rows,
  kept: async () => ({ counts: await counts(),
    channel: (await sql`select last_seq from channels where id = ${room}`.execute(admin)).rows }),
});
/** The marks the server gives a run that used files on its person's computer, and one told words from such a run. */
const localRuns = [['local_touched', 'a task that used local files'],
  ['local_notes_read', 'a task given words of a run that used local files']] as const;
/**
 * local_notes_read only ever turns on (agent_tasks_local_notes_stays), for the owner of the tables too. To compare with the
 * same task unmarked, this turns it off with the triggers off, in its own transaction.
 */
const markLocal = (taskId: string, marked: boolean, mark: (typeof localRuns)[number][0]) =>
  admin.transaction().execute(async (tx) => {
    if (mark === 'local_notes_read' && !marked) await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update agent_tasks set ${sql.ref(mark)} = ${marked} where id = ${taskId}`.execute(tx);
  });
const fixedKinds = ['ask_progress', 'ask_blocked'] as const;

void test('an archived channel gets no fixed question and no answer to one, and nothing is counted', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { archive, shown, kept } = archiving(room);
  const work = await item();
  const asker = await asking(room);
  await archive(true);
  try {
    const [messages, before] = [await shown(), await kept()];
    // The database by itself first (the speech check lets everything through), then behind the server's own check.
    for (const real of [false, true]) {
      for (const code of fixedKinds) {
        speech.real = real;
        const result = await ask(asker, code, work, [bobsOwn.id]).finally(() => { speech.real = true; });
        assert.deepEqual(await shown(), messages, 'no new message in the archived channel: ' + code);
        assert.deepEqual(result, denied('permission'), code);
        assert.deepEqual(await kept(), before, 'nothing counted, no message number taken: ' + code);
      }
    }
    assert.deepEqual(askedAudits(asker.id).map((entry) => [entry.decision, entry.reason]),
      [['refused', 'channel_archived'], ['refused', 'channel_archived'], ['refused', 'permission'], ['refused', 'permission']]);
  } finally {
    await archive(false);
  }
  // The same task asks once the channel is open again.
  assert.equal((await ask(asker, 'ask_progress', work, [bobsOwn.id])).outcome, 'posted');
  await complete(asker.token, asker.id, '好');
});

void test('a fixed question that waits for a channel being archived is refused after the archive commits', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { archive, shown, kept } = archiving(room);
  const work = await item();
  const asker = await asking(room);
  const [messages, before] = [await shown(), await kept()];
  try {
    const [, result] = await overlap(admin, (tx) => archive(true, tx), (run) => admin.transaction().execute(run),
      () => withSession(db, { tenantId, userId: people.carol.id }, async (tx) => (await sql<{ r: unknown }>`
        select br_post_agent_ask(${asker.id}, 'ask_progress', ${work}, array[${bobsOwn.id}]::text[], '{}') as r`
        .execute(tx)).rows[0].r), 'br_post_agent_ask');
    assert.deepEqual(await shown(), messages, 'no question and no answer once archived');
    assert.deepEqual(result, { refused: 'channel_archived' });
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
  } finally {
    await archive(false);
  }
  await complete(asker.token, asker.id, '好');
});

void test('approving a held question in an archived channel posts nothing: 409, and the card can still be discarded', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { archive, shown, kept } = archiving(room);
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  await archive(true);
  try {
    const [messages, before] = [await shown(), await kept()];
    const tried = await approve('carol', card.id, '好了嗎？');
    assert.deepEqual(await shown(), messages, 'no approved question in the archived channel');
    assert.equal(tried.status, 409, JSON.stringify(tried.json));
    assert.deepEqual((tried.json as { error: unknown }).error,
      { code: 'CHANNEL_ARCHIVED', message: channelArchivedMessage, retryable: false });
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
    assert.deepEqual(releases(card.id), []);
    assert.equal((await cardOf('carol', asker.id))?.id, card.id, 'the card stays');
    assert.equal(await discard('carol', card.id), 200);
    assert.deepEqual(await shown(), messages);
    assert.equal(await cardOf('carol', asker.id), undefined);
    assert.equal(await statusOf(asker.id), 'running');
  } finally {
    await archive(false);
  }
  await complete(asker.token, asker.id, '好');
});

void test('an approved question that waits for a channel being archived is refused after the archive commits', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { archive, shown, kept } = archiving(room);
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const [messages, before] = [await shown(), await kept()];
  try {
    const [, result] = await overlap(admin, (tx) => archive(true, tx), (run) => admin.transaction().execute(run),
      () => withSession(db, { tenantId, userId: people.carol.id }, async (tx) => (await sql<{ r: unknown }>`
        select br_release_agent_ask(${card.id}, '好了嗎？', 0, '{}') as r`.execute(tx)).rows[0].r), 'br_release_agent_ask');
    assert.deepEqual(await shown(), messages, 'no approved question once archived');
    assert.deepEqual(result, { refused: 'channel_archived' });
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
  } finally {
    await archive(false);
  }
  // Open again, the same card posts it.
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '好了嗎？');
  await complete(asker.token, asker.id, '好');
});

void test('while the owner\'s Computer Use may run a held question is not sent: 400, and it goes out later', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { shown, kept } = archiving(room);
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const [messages, before] = [await shown(), await kept()];
  const refused = async (when: string) => {
    const tried = await approve('carol', card.id, '好了嗎？');
    assert.deepEqual(await shown(), messages, 'no approved question ' + when);
    assert.equal(tried.status, 400, JSON.stringify(tried.json));
    assert.equal((tried.json as { error: { message: string } }).error.message, computerUseRunningText);
    assert.deepEqual(await kept(), before, 'nothing counted ' + when);
    assert.equal((await cardOf('carol', asker.id))?.id, card.id, 'the card stays ' + when);
  };
  const running = await mayRunComputerUse(admin, tenantId, people.carol.id);
  try {
    await refused('while it runs');
    await running.stop('0 seconds');
    await refused('just after it stopped');
    assert.deepEqual(releases(card.id), []);
  } finally {
    await running.stop('11 seconds');
  }
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '好了嗎？');
  await complete(asker.token, asker.id, '好');
});

for (const [mark, run] of localRuns) {
  void test(run + ' puts no fixed question in the channel', async () => {
    const room = await channel(['carol', 'bob'], { visibility: 'public' });
    const { shown, kept } = archiving(room);
    const work = await item();
    const asker = await asking(room);
    await markLocal(asker.id, true, mark);
    const [messages, before] = [await shown(), await kept()];
    for (const code of fixedKinds) {
      const result = await ask(asker, code, work, [bobsOwn.id]);
      assert.deepEqual(await shown(), messages, 'nothing new in the channel: ' + code);
      assert.deepEqual(result, denied('permission'), code);
      assert.deepEqual(await kept(), before, 'nothing counted: ' + code);
    }
    assert.deepEqual(askedAudits(asker.id).map((entry) => entry.reason), ['permission', 'permission']);
    // The same question from a run without local files is posted.
    await markLocal(asker.id, false, mark);
    assert.equal((await ask(asker, 'ask_progress', work, [bobsOwn.id])).outcome, 'posted');
    await complete(asker.token, asker.id, '好');
  });
}

for (const [mark, run] of localRuns) {
  void test('approving a held question of ' + run + ' posts nothing, and the card stays', async () => {
    const room = await channel(['carol', 'bob'], { visibility: 'public' });
    const { shown, kept } = archiving(room);
    const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
    const [messages, before] = [await shown(), await kept()];
    await markLocal(asker.id, true, mark);
    const tried = await approve('carol', card.id, '好了嗎？');
    assert.deepEqual(await shown(), messages, 'no approved question in the channel');
    assert.equal(tried.status, 200, JSON.stringify(tried.json));
    const result = decisionCardReleaseResult.parse(tried.json);
    assert.deepEqual([result.refused, result.card.status], ['permission', 'pending']);
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
    assert.deepEqual(releases(card.id), [{ card_id: card.id, task_id: asker.id, channel_id: room, agent_ids: [bobsOwn.id],
      decision: 'refused', reason: 'permission', edited: true, message_id: null }]);
    await markLocal(asker.id, false, mark);
    assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
    await complete(asker.token, asker.id, '好');
  });
}

// ---- A pause pressed before the words go out -------------------------------------------------------------------------------

interface Pause { by: Who; body: { scope: string; agent_id?: string; channel_id?: string } }
/** What stops this Agent in this channel: its owner's pause, the channel's (Alice made it) and the company's (Alice is core). */
const pausesOf = (owner: Who, agentId: string, room: string): Pause[] => [
  { by: owner, body: { scope: 'owner', agent_id: agentId } },
  { by: 'alice', body: { scope: 'channel', channel_id: room } },
  { by: 'alice', body: { scope: 'tenant' } },
];
/** Presses this pause as its person does, and lifts it again whatever `during` finds. */
async function whilePaused({ by, body }: Pause, during: (scope: string) => Promise<void>) {
  const paused = await call(by, '/agent-pauses', body);
  assert.equal(paused.status, 201, body.scope + ' ' + JSON.stringify(paused.json));
  try {
    await during(body.scope);
  } finally {
    const lifted = await call(by, '/agent-pauses/' + (paused.json as { id: string }).id, undefined, 'DELETE');
    assert.equal(lifted.status, 204, JSON.stringify(lifted.json));
  }
}

void test('a pause of the asking side stops every fixed question (agent_paused), and nothing is counted', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { shown, kept } = archiving(room);
  const work = await item();
  const asker = await asking(room);
  const [messages, before] = [await shown(), await kept()];
  for (const pause of pausesOf('carol', fixtures.carolsOwn.id, room)) {
    await whilePaused(pause, async (scope) => {
      // Without the speech check first (it lets everything through), then with it.
      for (const real of [false, true]) {
        for (const code of fixedKinds) {
          speech.real = real;
          const result = await ask(asker, code, work, [bobsOwn.id]).finally(() => { speech.real = true; });
          assert.deepEqual(await shown(), messages, 'no question and no answer in the channel: ' + scope + ' ' + code);
          assert.deepEqual(result, denied('agent_paused'), scope + ' ' + code);
          assert.deepEqual(await kept(), before, 'nothing counted, no message number taken: ' + scope + ' ' + code);
        }
      }
      // The database by itself.
      for (const code of fixedKinds) {
        const result = await past(asker, async (tx, session, row) => orchestrator.postAgentAsk(tx, row, { ask: code, item: work,
          targets: [bobsOwn.id], companyAllowed: await orchestrator.a2aCompanyAllowed(tx, session, [bobsOwn.id]) }));
        assert.deepEqual(await shown(), messages, 'nothing past the server\'s own check: ' + scope + ' ' + code);
        assert.equal(result.refused, 'agent_paused', scope + ' ' + code);
        assert.deepEqual(await kept(), before, 'nothing counted there: ' + scope + ' ' + code);
      }
    });
  }
  assert.deepEqual(askedAudits(asker.id).map((entry) => entry.reason), Array<string>(12).fill('agent_paused'));
  // The same task asks once no pause is left.
  assert.equal((await ask(asker, 'ask_progress', work, [bobsOwn.id])).outcome, 'posted');
  await complete(asker.token, asker.id, '好');
});

void test('the server gives no answer in the place of a paused Agent (agent_paused)', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { shown } = archiving(room);
  const work = await item();
  const asker = await asking(room);
  const messages = await shown();
  // The channel's and the company's pause stop the asking side too (the test above); this one is the asked Agent's alone.
  await whilePaused(pausesOf('bob', bobsOwn.id, room)[0], async (scope) => {
    for (const real of [false, true]) {
      for (const code of ['ask_progress', 'ask_status', 'ask_owner', 'ask_due']) {
        await freshCounts();
        speech.real = real;
        const result = await ask(asker, code, work, [bobsOwn.id]).finally(() => { speech.real = true; });
        assert.deepEqual(await shown(), messages, 'no question and no answer in the channel: ' + scope + ' ' + code);
        assert.deepEqual(result, denied('agent_paused'), code);
        // As every refusal for the asked side: the asking side counts once, the asked side never.
        assert.deepEqual(await counts(), carolsSide(), code);
      }
    }
  });
  assert.deepEqual(askedAudits(asker.id).map((entry) => entry.reason), Array<string>(8).fill('agent_paused'));
  // The same Agent is answered for once its pause is lifted.
  const answered = await ask(asker, 'ask_progress', work, [bobsOwn.id]);
  assert.equal(answered.outcome, 'posted', JSON.stringify(answered));
  assert.equal((await rowOf(answered.answer?.reply_message_id))?.agent_id, bobsOwn.id);
  await complete(asker.token, asker.id, '好');
});

void test('a pause pressed while a held question waits stops its approval (agent_paused), and the card stays', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { shown, kept } = archiving(room);
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const [messages, before] = [await shown(), await kept()];
  for (const pause of pausesOf('carol', fixtures.carolsOwn.id, room)) {
    await whilePaused(pause, async (scope) => {
      const result = await approved('carol', card.id, '好了嗎？');
      assert.deepEqual(await shown(), messages, 'no approved question in the channel: ' + scope);
      assert.deepEqual(result, ['agent_paused', 'pending'], scope);
      assert.deepEqual(await kept(), before, 'nothing counted, no message number taken: ' + scope);
      assert.equal((await cardOf('carol', asker.id))?.id, card.id, 'the card stays: ' + scope);
      assert.equal(await statusOf(asker.id), 'awaiting_decision', scope);
      // The database by itself.
      const alone = await past(asker, async (tx) => (await sql<{ result: { refused?: string } }>`
        select br_release_agent_ask(${card.id}, '好了嗎？', 0, '{}') as result`.execute(tx)).rows.at(0)?.result);
      assert.deepEqual(await shown(), messages, 'nothing past the server\'s own check: ' + scope);
      assert.equal(alone?.refused, 'agent_paused', scope);
      assert.deepEqual(await kept(), before, 'nothing counted there: ' + scope);
    });
  }
  assert.deepEqual(releases(card.id).map((entry) => entry.reason), Array<string>(3).fill('agent_paused'));
  // The same card sends the question once no pause is left.
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
  assert.equal((await rowOf((await said(room)).at(-1)))?.body, '好了嗎？');
  await complete(asker.token, asker.id, '好');
});

void test('an approved question to a paused Agent is not sent (agent_paused): the asking side counts once, the asked side never', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { shown } = archiving(room);
  const { asker, card } = await heldQuestion(room, [bobsOwn.id]);
  const messages = await shown();
  // The asked Agent's own pause alone; the channel's and the company's stop the asking side too (the test above).
  await whilePaused(pausesOf('bob', bobsOwn.id, room)[0], async () => {
    await freshCounts();
    const result = await approved('carol', card.id, '好了嗎？');
    assert.deepEqual(await shown(), messages, 'no approved question in the channel');
    assert.deepEqual(result, ['agent_paused', 'pending']);
    assert.deepEqual(await counts(), carolsSide(), 'the asking side once, nothing for the asked side');
    assert.equal((await cardOf('carol', asker.id))?.id, card.id, 'the card stays');
    assert.equal(await statusOf(asker.id), 'awaiting_decision');
  });
  assert.deepEqual(releases(card.id).map((entry) => [entry.decision, entry.reason, entry.message_id]),
    [['refused', 'agent_paused', null]]);
  // The same card sends the question once the pause is lifted.
  assert.deepEqual(await approved('carol', card.id, '好了嗎？'), [undefined, 'answered']);
  const sent = (await said(room)).at(-1) ?? '';
  assert.equal((await rowOf(sent))?.body, '好了嗎？');
  assert.deepEqual(await targetsOf(sent), { [bobsOwn.id]: ['waiting', null] });
  await complete(asker.token, asker.id, '好');
});

void test('a paused Agent posts no fixed sentence for a question that would be held, and no card opens (agent_paused)', async () => {
  const room = await channel(['carol', 'bob'], { visibility: 'public' });
  const { shown, kept } = archiving(room);
  const asker = await asking(room);
  const [messages, before] = [await shown(), await kept()];
  for (const pause of pausesOf('carol', fixtures.carolsOwn.id, room)) {
    await whilePaused(pause, async (scope) => {
      const result = await write(asker.token, asker.id, draft, [bobsOwn.id]);
      assert.deepEqual(await shown(), messages, 'nothing new in the channel: ' + scope);
      assert.deepEqual(result, denied('agent_paused'), scope);
      assert.equal(await cardOf('carol', asker.id), undefined, scope);
      assert.deepEqual(await kept(), before, 'nothing counted, no message number taken: ' + scope);
      // The speech check by itself: nothing to hold.
      assert.deepEqual(await past(asker, (tx, session, row) => checkTaskA2aSpeech(tx, session, row, draft)),
        { outcome: 'denied', reason: 'agent_paused' }, scope);
    });
  }
  // The same question is held once no pause is left.
  assert.deepEqual(await write(asker.token, asker.id, draft, [bobsOwn.id]), { index: 0, outcome: 'confirm_card' });
  assert.equal((await shown()).length, messages.length + 1);
  const card = await cardOf('carol', asker.id);
  assert.ok(card);
  assert.equal(await discard('carol', card.id), 200);
  await complete(asker.token, asker.id, '好');
});

void test('the limited mark refused only in the tests about it: every other refusal here is by the rule its test names', () => {
  // The Bridge reads one word, permission, for several rules; the audit keeps which one it was.
  assert.deepEqual(new Set(audited.filter((entry) => entry.metadata?.reason === 'limited_source')
    .map((entry) => entry.objectId)), limitedRefusals);
});
