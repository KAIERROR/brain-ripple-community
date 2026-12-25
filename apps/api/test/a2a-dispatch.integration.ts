import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { bridgePaths, claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord, messagePage, messageRecord, messageRemovedStoredLabel } from '@brain-ripple/contracts/chat';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import { memoryApiPaths, memoryBridgeSaveResult, memoryBridgeSearchResult } from '@brain-ripple/contracts/memory';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { createApp } from '../src/app.ts';
import { withSession } from '../src/db.ts';
import { a2aReplyPrompt, memoryAllowed, readTaskRow } from '../src/orchestration.ts';
import {
  db, admin, tenantId, people, orchestrator, call, bridgeCall, waitUntil, agent, rawBridge, claim, events, complete,
  fixtures, auditFor, unique, send, startWorld, speech, appOptions, resolveSession, recordingAudit, both,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { clearOfTheHour } from './hour-edge.ts';
import { overlap } from './lock-overlap.ts';

// Each test reads the hour and day windows it sent in: never across a turn.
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

/** A private channel with these members, made by Alice (an admin; members may not make channels here). */
async function channel(who: Who, members: Who[], extra: object = {}) {
  const made = await call('alice', '/channels', {
    name: unique('a2a'), visibility: 'private', member_ids: [...new Set([who, ...members])].filter((member) => member !== 'alice')
      .map((member) => people[member].id), ...extra,
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return channelRecord.parse(made.json).id;
}

async function said(who: Who, channelId: string) {
  const posted = await call(who, '/channels/' + channelId + '/messages', { topic: '測試', body: '請問一下其他 Agent' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  return messageRecord.parse(posted.json).id;
}

/**
 * A running channel task of `who`'s Agent (the asking task), claimed by `who`'s Bridge. Its entry is `who`'s own
 * message in the channel (a task a person started) unless `root` names another message id.
 */
async function asking(who: Who, agentId: string, channelId: string, dataLevel: DataLevel = 'internal', root?: string) {
  const session = { tenantId, userId: people[who].id };
  const messageId = root ?? await said(who, channelId);
  const made = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel,
    entry: { kind: 'channel', channel_id: channelId, topic: '測試', message_id: messageId },
    context: { message_ids: [], source_ids: [] }, workOrigin: 'channel',
  }));
  const bridge = await bridgeOf(who);
  await claim(bridge.token, made.id);
  return { id: made.id, token: bridge.token };
}

const ask = (task: { id: string; token: string }, to: string[], body = '你的 Agent 知道這件事嗎？') =>
  events(task.token, task.id, [{ type: 'agent_message', to_agent_ids: to, body }]);

/**
 * What the database itself answers to this message, without the checks the API makes first: `task`'s own person sends it
 * past them. Nothing is kept.
 */
async function pastApi(who: Who, taskId: string, to: string[]) {
  const session = { tenantId, userId: people[who].id };
  const kept: { refused?: string }[] = [];
  const undo = new Error('taken back');
  await withSession(db, session, async (tx) => {
    const row = await readTaskRow(tx, session, taskId);
    assert.ok(row);
    kept.push(await orchestrator.postAgentMessage(tx, session, row,
      { body: '假資料', expectsReply: true, targets: to, companyAllowed: [] }));
    throw undo;
  }).catch((error: unknown) => { if (error !== undo) throw error; });
  return kept[0];
}

interface ReplyRow {
  id: string; agent_id: string; origin_user_id: string; origin: string; status: string; error_kind: string | null;
  a2a_asker_id: string; a2a_data_ceiling: string; data_level: string; action_level: string;
}
const replies = async (messageId: string) => (await sql<ReplyRow>`select t.id, t.agent_id, t.origin_user_id, t.origin,
    t.status, t.error_kind, t.a2a_asker_id, t.a2a_data_ceiling, t.data_level, h.body->>'action_level' as action_level
  from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
  where t.a2a_message_id = ${messageId} order by t.agent_id`.execute(admin)).rows;
const targetRows = async (messageId: string) => (await sql<{ agent_id: string; state: string; refused_reason: string | null }>`
  select agent_id, state, refused_reason from agent_message_targets where message_id = ${messageId} order by agent_id`
  .execute(admin)).rows;
const repliesBy = async (askerTaskId: string) => (await sql<{ id: string }>`select t.id from agent_tasks t
  join messages m on m.id = t.a2a_message_id where m.task_id = ${askerTaskId}`.execute(admin)).rows;
const statusOf = async (taskId: string) => (await sql<{ status: string; error_kind: string | null }>`select status, error_kind
  from agent_tasks where id = ${taskId}`.execute(admin)).rows.at(0);
/** Claims on `who`'s Bridge until the task has left the queue (another queued task of theirs may be taken first). */
const claimUntilDecided = (who: Who, taskId: string) => waitUntil(async () => {
  await bridgeCall((await bridgeOf(who)).token, '/claim', {});
  const row = await statusOf(taskId);
  return row && row.status !== 'queued' ? row : undefined;
}, 10_000, 'claim ' + taskId);
const accepting = async (agentId: string, accept: boolean) => {
  await sql`update agents set accept_agent_questions = ${accept} where id = ${agentId}`.execute(admin);
};

let bobsOwn: Awaited<ReturnType<typeof agent>>;
let erinsOwn: Awaited<ReturnType<typeof agent>>;

void test('setup: personal Agents of Bob and Erin', async () => {
  await startWorld();
  bobsOwn = await agent('bob', 'personal');
  erinsOwn = await agent('erin', 'personal');
  await accepting(bobsOwn.id, true);
  await accepting(fixtures.alicesOwn.id, true);
});

void test('an Agent asks a company Agent it may assign and a personal Agent that accepts; each owner gets an A0 reply task', async () => {
  const room = await channel('carol', ['alice'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  const results = await ask(asker, [fixtures.team.id, fixtures.alicesOwn.id]);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.outcome, 'posted', JSON.stringify(results));
  const messageId = results[0]?.message_id;
  assert.ok(messageId);
  // AG-1: the speaking Agent, its owner, the channel and the depth are the server's.
  const message = (await sql<{ kind: string; author_id: string; agent_id: string; agent_owner_id: string; channel_id: string;
    depth: number; task_id: string }>`select kind, author_id, agent_id, agent_owner_id, channel_id, depth, task_id
    from messages where id = ${messageId}`.execute(admin)).rows.at(0);
  assert.deepEqual(message, { kind: 'agent_message', author_id: people.carol.id, agent_id: fixtures.carolsOwn.id,
    agent_owner_id: people.carol.id, channel_id: room, depth: 1, task_id: asker.id });
  const rows = await replies(messageId);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    // SF-3: Carol (outer) and the channel (Carol's tier) hold it to internal.
    assert.deepEqual(row, { id: row.id, agent_id: row.agent_id, origin_user_id: people.alice.id, origin: 'a2a',
      status: 'queued', error_kind: null, a2a_asker_id: people.carol.id, a2a_data_ceiling: 'internal', data_level: 'internal',
      action_level: 'A0' });
  }
  assert.deepEqual((await targetRows(messageId)).map((row) => row.state), ['waiting', 'waiting']);
  // The asker's Bridge never gets the reply (it is the owner's work).
  const carols = claimResponseTask(await bridgeCall(asker.token, '/claim', {}));
  assert.ok(!rows.some((row) => row.id === carols));
  // The owner's Bridge gets it: A0, no GitHub, Drive, approved action or local capability; the question is data.
  const alice = await bridgeOf('alice');
  // Both replies are Alice's and queue together; her Bridge takes them in whichever order the claim picks.
  const ids = new Set(rows.map((row) => row.id));
  for (let left = rows.length; left > 0; left--) {
    const job = await waitUntil(async () => {
      const claimed = claimResponse.parse((await bridgeCall(alice.token, '/claim', {})).json).task;
      return claimed && ids.has(claimed.task_id) ? claimed : undefined;
    }, 10_000, 'a reply claim');
    const row = rows.find((one) => one.id === job.task_id);
    assert.ok(row);
    ids.delete(row.id);
    assert.equal(job.action_level, 'A0');
    assert.equal(job.data_level, 'internal');
    assert.equal(job.github, undefined);
    assert.equal(job.drive, undefined);
    assert.equal(job.approved_actions, undefined);
    assert.equal(job.local, false);
    assert.equal(job.history, undefined);
    assert.ok(job.prompt.startsWith(a2aReplyPrompt));
    assert.match(job.context[0]?.text ?? '', /^<data source="agent_message" id="msg_/);
    assert.match(job.context[0]?.text ?? '', /你的 Agent 知道這件事嗎？/);
    await complete(alice.token, row.id, '知道');
  }
  // Every decision is audited with ids only (AI-7).
  const dispatched = auditFor(asker.id).filter((entry) => entry.action === 'a2a.dispatched').map((entry) => entry.metadata);
  assert.deepEqual(dispatched.map((entry) => (entry as { decision: string }).decision), ['allowed', 'allowed']);
  for (const row of rows) {
    assert.deepEqual(auditFor(row.id).filter((entry) => entry.action === 'a2a.claim_checked').map((entry) => entry.metadata), [{
      asker_id: people.carol.id, task_id: row.id, channel_id: room, agent_id: row.agent_id, owner_id: people.alice.id,
      decision: 'allowed', reason: null, ceiling: 'internal', message_id: messageId, reply_task_id: row.id,
    }]);
  }
  await complete(asker.token, asker.id, '好');
});

function claimResponseTask(response: { json: unknown }) {
  return (response.json as { task: { task_id: string } | null }).task?.task_id;
}

void test('a company Agent the asker may only ask is not usable', async () => {
  const room = await channel('erin', ['alice'], { visibility: 'public' });
  const asker = await asking('erin', erinsOwn.id, room);
  assert.deepEqual(await ask(asker, [fixtures.team.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  assert.deepEqual(auditFor(asker.id).filter((entry) => entry.action === 'a2a.dispatched').map((entry) => entry.metadata), [{
    asker_id: people.erin.id, task_id: asker.id, channel_id: room, agent_id: fixtures.team.id, owner_id: null,
    decision: 'refused', reason: 'not_usable', ceiling: null, message_id: null, reply_task_id: null,
  }]);
  await complete(asker.token, asker.id, '好');
});

void test('the reply ceiling is the lowest of the asker, the owner, the channel floor and the asking task', async () => {
  // In a private channel, Bob asks his own Agent so the question is allowed. Hank (outer) holds the floor to internal.
  const bobsAskingAgent = await agent('bob', 'personal');
  const room = await channel('bob', ['alice', 'hank'], { visibility: 'private' });
  const asker = await asking('bob', bobsAskingAgent.id, room, 'confidential');
  const [result] = await ask(asker, [bobsOwn.id]);
  assert.equal(result.outcome, 'posted', JSON.stringify(result));
  const [row] = await replies(result.message_id ?? '');
  assert.equal(row.a2a_data_ceiling, 'internal');
  assert.equal(row.data_level, 'internal');
  const job = await claim((await bridgeOf('bob')).token, row.id);
  assert.equal(job.data_level, 'internal');
  await complete((await bridgeOf('bob')).token, row.id, '好');
  await complete(asker.token, asker.id, '好');
});

void test('another person personal Agent needs both people in the channel', async () => {
  const room = await channel('alice', ['hank'], { visibility: 'public' });
  const asker = await asking('alice', fixtures.alicesOwn.id, room);
  // Bob accepts questions but is not in this channel.
  assert.deepEqual(await ask(asker, [bobsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  await complete(asker.token, asker.id, '好');
});

void test('not_accepting only when both are in the channel and the company; otherwise not_usable', async () => {
  await accepting(bobsOwn.id, false);
  try {
    const outside = await channel('alice', ['hank'], { visibility: 'public' });
    const first = await asking('alice', fixtures.alicesOwn.id, outside);
    // N-3: Bob is not in the channel, so nothing about his setting is told.
    assert.deepEqual(await ask(first, [bobsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
    await complete(first.token, first.id, '好');
    const inside = await channel('alice', ['bob'], { visibility: 'public' });
    const second = await asking('alice', fixtures.alicesOwn.id, inside);
    assert.deepEqual(await ask(second, [bobsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_accepting' }]);
    // With one Agent that answers, the refused one is a target row with its reason.
    const [mixed] = await ask(second, [bobsOwn.id, fixtures.team.id]);
    assert.equal(mixed.outcome, 'posted', JSON.stringify(mixed));
    const expected = [
      { agent_id: bobsOwn.id, state: 'refused', refused_reason: 'not_accepting' },
      { agent_id: fixtures.team.id, state: 'waiting', refused_reason: null },
    ].sort((a, b) => (a.agent_id < b.agent_id ? -1 : 1));
    assert.deepEqual(await targetRows(mixed.message_id ?? ''), expected);
    for (const row of await replies(mixed.message_id ?? '')) {
      await claim((await bridgeOf('alice')).token, row.id);
      await complete((await bridgeOf('alice')).token, row.id, '好');
    }
    await complete(second.token, second.id, '好');
  } finally {
    await accepting(bobsOwn.id, true);
  }
});

void test('another person 幕僚 never takes the question', async () => {
  const staff = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and owner_id = ${people.bob.id}
    and kind = 'staff'`.execute(admin)).rows.at(0)?.id;
  assert.ok(staff);
  await sql`update agents set accept_agent_questions = true where id = ${staff}`.execute(admin);
  const room = await channel('alice', ['bob'], { visibility: 'public' });
  const asker = await asking('alice', fixtures.alicesOwn.id, room);
  assert.deepEqual(await ask(asker, [staff]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  await complete(asker.token, asker.id, '好');
});

void test('a guest in the channel refuses the Agent message (guest_present)', async () => {
  const room = await channel('carol', ['alice', 'gina'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  assert.deepEqual(await ask(asker, [fixtures.alicesOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'guest_present' }]);
  // The channel check comes before W-1: an Agent W-1 would refuse gets guest_present too, never not_usable.
  assert.deepEqual(await ask(asker, [bobsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'guest_present' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  // The database refuses it by itself too.
  assert.deepEqual(await pastApi('carol', asker.id, [fixtures.alicesOwn.id]), { refused: 'guest_present' });
  await complete(asker.token, asker.id, '好');
});

void test('a member below the channel level neither asks nor is asked there', async () => {
  const room = await channel('alice', ['bob', 'frank'], { visibility: 'public', data_level: 'confidential' });
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${room}, ${people.carol.id}, 'member')`.execute(admin);
  const fromBelow = await asking('carol', fixtures.carolsOwn.id, room);
  assert.deepEqual(await ask(fromBelow, [fixtures.alicesOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  assert.deepEqual(await repliesBy(fromBelow.id), []);
  await complete(fromBelow.token, fromBelow.id, '好');
});

void test('a reply task cannot ask for an action, a handoff, a card, a raise or another Agent (A0)', async () => {
  const room = await channel('carol', ['alice'], { visibility: 'public' });
  // A real card of Alice's that this same Agent gave out and Bob returned: from a task of its own it may give it on.
  const own = await asking('alice', fixtures.alicesOwn.id, room);
  const [given] = await events(own.token, own.id, [{ type: 'dispatch_request', to: { kind: 'user', id: people.bob.id },
    title: unique('a2a-real'), reason: '請幫忙', expected_output: '一份名單' }]);
  assert.equal(given.outcome, 'created', JSON.stringify(given));
  const cardId = given.card_id;
  assert.ok(cardId, 'the dispatch returned a card ID');
  await complete(own.token, own.id, '好');
  const returned = await call('bob', '/dispatch-cards/' + cardId + '/return',
    { expected_version: 1, return_code: 'other', reason: '沒有時間' });
  assert.equal(returned.status, 200, JSON.stringify(returned.json));
  const cardNow = async () => (await sql<{ status: string; assignee_id: string; version: number; steps: string }>`select c.status,
      c.assignee_id, c.version, (select count(*) from dispatch_card_events e where e.tenant_id = c.tenant_id and e.card_id = c.id) as steps
    from dispatch_cards c where c.id = ${cardId}`.execute(admin)).rows.at(0);
  const before = await cardNow();
  assert.equal(before?.status, 'returned');
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  const [posted] = await ask(asker, [fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.ok(row);
  const alice = await bridgeOf('alice');
  await claim(alice.token, row.id);
  const title = unique('a2a-card');
  const asked = await events(alice.token, row.id, [
    { type: 'action_request', level: 'A0', action: '寄信', detail: '寄給客戶' },
    { type: 'handoff_request', to_agent_id: fixtures.team.id, title: '轉交', instructions: '幫我做', action_level: 'A0' },
    { type: 'agent_message', to_agent_ids: [fixtures.carolsOwn.id], body: '反問' },
    { type: 'level_raise_request', to_level: 'A1', reason: '需要更多權限' },
    { type: 'decision_request', question: '先做哪一個？', options: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }] },
    { type: 'dispatch_request', to: { kind: 'user', id: people.carol.id }, title, reason: '請幫忙', expected_output: '一份名單' },
    { type: 'dispatch_accept', card_id: cardId, expected_version: before.version },
    { type: 'dispatch_redispatch', card_id: cardId, expected_version: before.version, to: { kind: 'user', id: people.carol.id } },
  ]);
  assert.deepEqual(asked, [0, 1, 2, 3, 4, 5, 6, 7].map((index) => ({ index, outcome: 'denied', error_kind: 'permission' })));
  assert.deepEqual((await sql`select id from work_items where title = ${title}`.execute(admin)).rows, [], 'no work item');
  assert.deepEqual((await sql`select c.id from dispatch_cards c join work_items w on w.tenant_id = c.tenant_id
    and w.id = c.work_item_id where w.title = ${title}`.execute(admin)).rows, [], 'no card');
  assert.deepEqual(await cardNow(), before, 'the card there was is as it was');
  assert.deepEqual((await sql`select id from decision_cards where task_id = ${row.id}`.execute(admin)).rows, [], 'no decision');
  assert.deepEqual((await sql`select id from level_raises where task_id = ${row.id}`.execute(admin)).rows, [], 'no raise');
  assert.equal((await statusOf(row.id))?.status, 'running');
  await complete(alice.token, row.id, '好');
  await complete(asker.token, asker.id, '好');
});

void test('the claim of a reply task checks W-1 again: the asker left the channel, the task fails for permission', async () => {
  const room = await channel('carol', ['alice'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  const [posted] = await ask(asker, [fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.ok(row);
  await sql`delete from channel_members where channel_id = ${room} and user_id = ${people.carol.id}`.execute(admin);
  assert.deepEqual(await claimUntilDecided('alice', row.id), { status: 'failed', error_kind: 'permission' });
  assert.deepEqual(auditFor(row.id).filter((entry) => entry.action === 'a2a.claim_checked').map((entry) => entry.metadata), [{
    asker_id: people.carol.id, task_id: row.id, channel_id: room, agent_id: fixtures.alicesOwn.id, owner_id: people.alice.id,
    decision: 'refused', reason: 'not_usable', ceiling: 'internal', message_id: posted.message_id, reply_task_id: row.id,
  }]);
  assert.deepEqual(await targetRows(posted.message_id ?? ''),
    [{ agent_id: fixtures.alicesOwn.id, state: 'refused', refused_reason: 'not_usable' }]);
  await complete(asker.token, asker.id, '好');
});

void test('the claim checks the asker use of a company Agent again (acceptance 4)', async () => {
  const room = await channel('carol', ['alice'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  const [posted] = await ask(asker, [fixtures.team.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.ok(row);
  const excluded = await call('alice', '/agents/' + fixtures.team.id, { excluded: [{ subject: 'user', user_id: people.carol.id }] }, 'PATCH');
  assert.equal(excluded.status, 200, JSON.stringify(excluded.json));
  try {
    assert.deepEqual(await claimUntilDecided('alice', row.id), { status: 'failed', error_kind: 'permission' });
    // The table has no reason of its own for the API's 'permission': the Agent is not usable for this asker.
    assert.deepEqual(await targetRows(posted.message_id ?? ''),
      [{ agent_id: fixtures.team.id, state: 'refused', refused_reason: 'not_usable' }]);
  } finally {
    const lifted = await call('alice', '/agents/' + fixtures.team.id, { excluded: [] }, 'PATCH');
    assert.equal(lifted.status, 200, JSON.stringify(lifted.json));
  }
  await complete(asker.token, asker.id, '好');
});

void test('a pause added after the question holds the waiting reply: its claim does not run (agent_paused)', async () => {
  // Ivan asks Bob's Agent: a person and a pair no other test here uses, so no hourly limit comes first.
  const ivansOwn = await agent('ivan', 'personal');
  const room = await channel('ivan', ['bob'], { visibility: 'public' });
  // Each authority's pause: Bob's own Agent (its owner), the channel (Alice made it) and the company (Alice is core).
  const pauses: { by: Who; body: { scope: string; agent_id?: string; channel_id?: string } }[] = [
    { by: 'bob', body: { scope: 'owner', agent_id: bobsOwn.id } },
    { by: 'alice', body: { scope: 'channel', channel_id: room } },
    { by: 'alice', body: { scope: 'tenant' } },
  ];
  for (const { by, body } of pauses) {
    const asker = await asking('ivan', ivansOwn.id, room);
    const [posted] = await ask(asker, [bobsOwn.id]);
    assert.equal(posted.outcome, 'posted', body.scope + ' ' + JSON.stringify(posted));
    const [row] = await replies(posted.message_id ?? '');
    assert.ok(row);
    const paused = await call(by, '/agent-pauses', body);
    assert.equal(paused.status, 201, body.scope + ' ' + JSON.stringify(paused.json));
    try {
      assert.deepEqual(await claimUntilDecided('bob', row.id), { status: 'failed', error_kind: 'permission' }, body.scope);
    } finally {
      const lifted = await call(by, '/agent-pauses/' + (paused.json as { id: string }).id, undefined, 'DELETE');
      assert.equal(lifted.status, 204, JSON.stringify(lifted.json));
    }
    assert.deepEqual(auditFor(row.id).filter((entry) => entry.action === 'a2a.claim_checked').map((entry) => entry.metadata), [{
      asker_id: people.ivan.id, task_id: row.id, channel_id: room, agent_id: bobsOwn.id, owner_id: people.bob.id,
      decision: 'refused', reason: 'agent_paused', ceiling: 'internal', message_id: posted.message_id, reply_task_id: row.id,
    }], body.scope);
    assert.deepEqual(await targetRows(posted.message_id ?? ''),
      [{ agent_id: bobsOwn.id, state: 'refused', refused_reason: 'agent_paused' }], body.scope);
    await complete(asker.token, asker.id, '好');
  }
});

void test('the 4th round trip in one thread is refused (thread_limit) until a person speaks there (acceptance 14)', async () => {
  const ivansOwn = await agent('ivan', 'personal');
  const room = await channel('ivan', ['alice'], { visibility: 'public' });
  const root = await said('ivan', room);
  const alice = await bridgeOf('alice');
  const day = async () => (await sql<{ count: number }>`select count from agent_usage_counters where tenant_id = ${tenantId}
    and subject_kind = 'agent' and subject_id = ${ivansOwn.id} and window_kind = 'day'`.execute(admin)).rows.at(0)?.count;
  // Another task for each, all on Ivan's one message: a task asks once, and only the thread is counted here.
  const tasks: string[] = [];
  const asked = async (body: string) => {
    const asker = await asking('ivan', ivansOwn.id, room, 'internal', root);
    tasks.push(asker.id);
    const [posted] = await ask(asker, [fixtures.alicesOwn.id], body);
    for (const row of posted.message_id ? await replies(posted.message_id) : []) {
      await claim(alice.token, row.id);
      await complete(alice.token, row.id, '好');
    }
    await complete(asker.token, asker.id, '好');
    return posted;
  };
  for (let sent = 1; sent <= 3; sent += 1) {
    assert.equal((await asked('第 ' + String(sent) + ' 次')).outcome, 'posted');
    assert.equal(await day(), sent, 'one message counts once');
  }
  assert.deepEqual(await asked('第 4 次'), { index: 0, outcome: 'denied', error_kind: 'thread_limit' });
  assert.equal(await day(), 3, 'the refused one counts nothing');
  const fourth = tasks[3];
  assert.deepEqual(auditFor(fourth).filter((entry) => entry.action === 'a2a.dispatched').map((entry) => entry.metadata), [{
    asker_id: people.ivan.id, task_id: fourth, channel_id: room, agent_id: null, owner_id: null, decision: 'refused',
    reason: 'thread_limit', ceiling: null, message_id: null, reply_task_id: null,
  }]);
  await said('ivan', room);
  assert.equal((await asked('真人說話之後')).outcome, 'posted');
});

void test('memory and local capabilities stay off for a reply task, though its owner is origin_user_id (W-5, N-1)', () => {
  assert.equal(memoryAllowed({ origin: 'a2a', origin_user_id: people.bob.id }, people.bob.id), false);
  assert.equal(memoryAllowed({ origin: 'schedule', origin_user_id: people.bob.id }, people.bob.id), false);
  assert.equal(memoryAllowed({ origin: 'person', origin_user_id: people.alice.id }, people.bob.id), false);
  assert.equal(memoryAllowed({ origin: 'person', origin_user_id: people.bob.id }, people.bob.id), true);
});

void test('a reply task gets no pinned note, saves none and finds none, whatever its work_origin says (W-5, MM-1)', async () => {
  const strip = (path: string) => path.replace(/^\/api/, '');
  const note = unique('主人寫的記憶');
  const made = await call('alice', strip(memoryApiPaths.list(fixtures.alicesOwn.id)), { body: note, pinned: true });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const room = await channel('carol', ['alice'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  const [posted] = await ask(asker, [fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  const origin = async () => (await sql<{ work_origin: string }>`select work_origin from agent_tasks where id = ${row.id}`
    .execute(admin)).rows.at(0)?.work_origin;
  assert.equal(await origin(), 'a2a');
  // Even if it named an origin that gets memory, origin a2a alone keeps the owner's notes out.
  await sql`update agent_tasks set work_origin = 'channel' where id = ${row.id}`.execute(admin);
  const alice = await bridgeOf('alice');
  const job = await waitUntil(async () => {
    const claimed = claimResponse.parse((await bridgeCall(alice.token, '/claim', {})).json).task;
    return claimed?.task_id === row.id ? claimed : undefined;
  }, 10_000, 'the reply claim');
  assert.equal(job.memory, undefined);
  assert.ok(!JSON.stringify(job).includes(note));
  const own = (path: string) => path.replace(/^\/api\/bridge/, '');
  const saved = await bridgeCall(alice.token, own(bridgePaths.memorySave(row.id)), { body: '別人問的事', tools_used: [] });
  assert.deepEqual(memoryBridgeSaveResult.parse(saved.json), { outcome: 'refused', reason: 'not_allowed' });
  const found = await bridgeCall(alice.token, own(bridgePaths.memorySearch(row.id)), { query: '主人寫的記憶' });
  assert.deepEqual(memoryBridgeSearchResult.parse(found.json), { outcome: 'refused', reason: 'not_allowed' });
  await complete(alice.token, row.id, '知道');
  await complete(asker.token, asker.id, '好');
});

void test('the pair limit: a sixth message to the same owner in the hour is refused (W-4)', async () => {
  const room = await channel('erin', ['bob'], { visibility: 'public' });
  const bob = await bridgeOf('bob');
  for (let sent = 0; sent < 5; sent += 1) {
    // Another task for each, started by a message of Erin's own (acceptance 14): only the pair limit is left.
    const asker = await asking('erin', erinsOwn.id, room);
    const [posted] = await ask(asker, [bobsOwn.id], '第 ' + String(sent + 1) + ' 個問題');
    assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
    for (const row of await replies(posted.message_id ?? '')) {
      await claim(bob.token, row.id);
      await complete(bob.token, row.id, '好');
    }
    await complete(asker.token, asker.id, '好');
  }
  const last = await asking('erin', erinsOwn.id, room);
  assert.deepEqual(await ask(last, [bobsOwn.id], '第 6 個問題'), [{ index: 0, outcome: 'denied', error_kind: 'hourly_limit' }]);
  await complete(last.token, last.id, '好');
});

void test('nothing is dispatched when the speech check does not allow it; a review posts the fixed sentence only (the speech check first)', async () => {
  const room = await channel('carol', ['alice'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  try {
    speech.gate = { outcome: 'denied', reason: 'permission' };
    assert.deepEqual(await ask(asker, [fixtures.alicesOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'permission' }]);
    // The gate's own reason reaches the Bridge as its fixed error kind.
    speech.gate = { outcome: 'denied', reason: 'auto_speak_off' };
    assert.deepEqual(await ask(asker, [fixtures.alicesOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'auto_speak_off' }]);
    // Review: the owner's private card is open; the Bridge gets the outcome only, never the reason, and nothing is
    // dispatched (no reply task, no target).
    speech.gate = { outcome: 'confirm_card', reason: 'commitment' };
    assert.deepEqual(await ask(asker, [fixtures.alicesOwn.id], '我答應下週交付'), [{ index: 0, outcome: 'confirm_card' }]);
  } finally {
    speech.gate = null;
  }
  assert.deepEqual(await repliesBy(asker.id), []);
  const posted = await sql<{ id: string; body: string; agent_lock: string | null; expects_reply: boolean }>`select id,
    body, agent_lock, expects_reply from messages where channel_id = ${room} and kind = 'agent_message'`.execute(admin);
  assert.equal(posted.rows.length, 1, JSON.stringify(posted.rows));
  const [held] = posted.rows;
  assert.ok(held);
  assert.equal(held.body, '這題涉及承諾，我不能自動回。已請負責人確認');
  assert.equal(held.agent_lock, 'commitment');
  assert.equal(held.expects_reply, false);
  assert.deepEqual(await targetRows(held.id), []);
  // Alice, a member who may not read Carol's personal Agent, reads its name, kind and the lock from the server.
  const page = messagePage.parse((await call('alice', '/channels/' + room + '/messages')).json);
  const seen = page.items.find((item) => item.id === held.id);
  assert.ok(seen);
  assert.equal(seen.locked, 'commitment');
  assert.equal(seen.agent_kind, 'personal');
  assert.equal(seen.agent_name, fixtures.carolsOwn.name);
  assert.equal(seen.agent_owner_id, people.carol.id);
  assert.ok(!JSON.stringify(page).includes('我答應下週交付'));
  await complete(asker.token, asker.id, '好');
});

void test('a held message is the server sentence for the category; an unknown reason holds as unclassified', async () => {
  const room = await channel('carol', ['bob'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  const other = await asking('carol', fixtures.carolsOwn.id, room);
  const held = (taskId: string) => withSession(db, { tenantId, userId: people.carol.id }, async (tx) =>
    (await sql<{ id: string | null }>`select br_post_agent_held(${taskId}, 'money') as id`.execute(tx)).rows.at(0)?.id);
  // No confirm card holds a draft yet: the API role cannot post the sentence for a task that only runs.
  assert.equal(await held(asker.id), null);
  try {
    speech.gate = { outcome: 'confirm_card', reason: 'money' };
    assert.deepEqual(await ask(asker, [bobsOwn.id], '報價 NT$1'), [{ index: 0, outcome: 'confirm_card' }]);
    // The task waits for its owner now: it speaks no more.
    assert.deepEqual(await ask(asker, [bobsOwn.id], '報價 NT$2'), [{ index: 0, outcome: 'denied', error_kind: 'permission' }]);
    speech.gate = { outcome: 'confirm_card', reason: 'something_else' };
    assert.deepEqual(await ask(other, [bobsOwn.id], '另一個草稿'), [{ index: 0, outcome: 'confirm_card' }]);
  } finally {
    speech.gate = null;
  }
  const rows = await sql<{ body: string; agent_lock: string }>`select body, agent_lock from messages
    where channel_id = ${room} and kind = 'agent_message' order by seq`.execute(admin);
  assert.deepEqual(rows.rows, [
    { body: '這題涉及金額，我不能自動回。已請負責人確認', agent_lock: 'money' },
    { body: '這題涉及需要確認的內容，我不能自動回。已請負責人確認', agent_lock: 'unclassified' },
  ]);
  // The API role cannot write one for a task that is not its own (the Bridge's task belongs to Carol).
  await assert.rejects(withSession(db, { tenantId, userId: people.bob.id },
    (tx) => sql`select br_post_agent_held(${asker.id}, 'money')`.execute(tx)), /not your task/);
  await complete(asker.token, asker.id, '好');
  await complete(other.token, other.id, '好');
});

/** Carol's task in a new channel, its confirm card pending: the fixed sentence may be posted while the channel is open. */
async function heldRoom() {
  const room = await channel('carol', ['bob'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  try {
    speech.gate = { outcome: 'confirm_card', reason: 'money' };
    assert.deepEqual(await ask(asker, [bobsOwn.id], '報價 NT$1'), [{ index: 0, outcome: 'confirm_card' }]);
  } finally {
    speech.gate = null;
  }
  return {
    asker,
    held: () => withSession(db, { tenantId, userId: people.carol.id }, async (tx) =>
      (await sql<{ id: string | null }>`select br_post_agent_held(${asker.id}, 'money') as id`.execute(tx)).rows.at(0)?.id),
    archive: (archived: boolean, on: typeof admin = admin) =>
      sql`update channels set archived = ${archived} where id = ${room}`.execute(on),
    shown: async () => (await sql`select id, seq, body from messages where channel_id = ${room} order by seq`.execute(admin)).rows,
    kept: async () => ({
      counts: (await sql`select subject_kind, subject_id, window_kind, window_start, count from agent_usage_counters
        where tenant_id = ${tenantId} order by 1, 2, 3, 4`.execute(admin)).rows,
      channel: (await sql`select last_seq from channels where id = ${room}`.execute(admin)).rows,
    }),
  };
}

void test('an archived channel gets no held message, and nothing is counted', async () => {
  const { asker, held, archive, shown, kept } = await heldRoom();
  assert.ok(await held());
  await archive(true);
  try {
    const [messages, before] = [await shown(), await kept()];
    const id = await held();
    assert.deepEqual(await shown(), messages, 'no new message in the archived channel');
    assert.equal(id, null);
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
  } finally {
    await archive(false);
  }
  await complete(asker.token, asker.id, '好');
});

void test('a held message that waits for a channel being archived is not posted after the archive commits', async () => {
  const { asker, held, archive, shown, kept } = await heldRoom();
  assert.ok(await held());
  const [messages, before] = [await shown(), await kept()];
  try {
    const [, id] = await overlap(admin, (tx) => archive(true, tx), (work) => admin.transaction().execute(work), held,
      'br_post_agent_held');
    assert.deepEqual(await shown(), messages, 'no new message once archived');
    assert.equal(id, null);
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
  } finally {
    await archive(false);
  }
  await complete(asker.token, asker.id, '好');
});

void test('the body posted is the one the speech check returns, not the Bridge body (it rewrites mentions)', async () => {
  // Carol asks Bob's Agent here: the Carol and Alice pair is near its hourly limit (5) from the tests above.
  const room = await channel('carol', ['bob'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  try {
    speech.gate = { outcome: 'allow', body: '改寫後的問題', level: 'internal', mentions: [] };
    const [posted] = await ask(asker, [bobsOwn.id], 'Bridge 送來的原文');
    assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
    const row = await sql<{ body: string }>`select body from messages where id = ${posted.message_id ?? ''}`.execute(admin);
    assert.equal(row.rows.at(0)?.body, '改寫後的問題');
  } finally {
    speech.gate = null;
  }
  await complete(asker.token, asker.id, '好');
});

void test('the company Agent list is the server own: a list sent by the Bridge is refused and never used', async () => {
  // Erin may only ask the company Agent (no assign); Alice, its owner, is in the channel.
  const room = await channel('erin', ['alice'], { visibility: 'public' });
  const asker = await asking('erin', erinsOwn.id, room);
  for (const field of ['company_allowed', 'allowed_agent_ids']) {
    const sent = await bridgeCall(asker.token, '/tasks/' + asker.id + '/events', { events: [{ type: 'agent_message',
      to_agent_ids: [fixtures.team.id], body: '問題', [field]: [fixtures.team.id] }] });
    assert.equal(sent.status, 400, field + ' ' + JSON.stringify(sent.json));
  }
  // Without the field, the server's own list (OpenFGA for the session) leaves the Agent out: not_usable.
  assert.deepEqual(await ask(asker, [fixtures.team.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  await complete(asker.token, asker.id, '好');
});

void test('a company Agent whose owner is not in the channel is not usable (W-1 b for every kind)', async () => {
  // Carol may assign the company Agent; its owner Alice leaves the channel she made.
  const room = await channel('carol', ['erin'], { visibility: 'public' });
  await sql`delete from channel_members where channel_id = ${room} and user_id = ${people.alice.id}`.execute(admin);
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  assert.deepEqual(await ask(asker, [fixtures.team.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  await complete(asker.token, asker.id, '好');
});

void test('with Agents not allowed to speak, only a task rooted in the asker own live message in this channel speaks', async () => {
  // agent_auto_speak is off (its default). Bob accepts and is in the channel, so a person-started task posts.
  const room = await channel('alice', ['bob'], { visibility: 'public' });
  const elsewhere = await channel('alice', ['bob']);
  const started = await asking('alice', fixtures.alicesOwn.id, room);
  const [posted] = await ask(started, [bobsOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const bob = await bridgeOf('bob');
  for (const row of await replies(posted.message_id ?? '')) {
    await claim(bob.token, row.id);
    await complete(bob.token, row.id, '好');
  }
  await complete(started.token, started.id, '好');
  const roots = {
    missing: 'msg_a2a_' + randomUUID(),
    agentMessage: posted.message_id ?? '',
    otherChannel: await said('alice', elsewhere),
    otherPerson: await said('bob', room),
    removed: await said('alice', room),
  };
  // The asker's own message, removed after the task started: it no longer starts anything.
  await sql`update messages set deleted_at = now(), deleted_by = 'author', body = '' where id = ${roots.removed}`.execute(admin);
  for (const [label, root] of Object.entries(roots)) {
    const task = await asking('alice', fixtures.alicesOwn.id, room, 'internal', root);
    // The API first: such a task asks nobody, also where Agents may speak. The database then, by its own rule.
    assert.deepEqual(await ask(task, [bobsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'permission' }], label);
    assert.deepEqual(await pastApi('alice', task.id, [bobsOwn.id]), { refused: 'auto_speak_off' }, label);
    assert.deepEqual(await repliesBy(task.id), [], label);
    await complete(task.token, task.id, '好');
  }
});

void test('requests W-1 refuses still use the asking side counts: the eleventh in the hour is hourly_limit (W-4)', async () => {
  // Frank asks Bob's Agent in a channel Bob is not in: every ask is refused by W-1 (not_usable) and still counted.
  const franksOwn = await agent('frank', 'personal');
  const room = await channel('frank', ['erin'], { visibility: 'public' });
  const asker = await asking('frank', franksOwn.id, room);
  for (let sent = 0; sent < 10; sent += 1) {
    assert.deepEqual(await ask(asker, [bobsOwn.id], '第 ' + String(sent + 1) + ' 個問題'),
      [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }], String(sent + 1));
  }
  assert.deepEqual(await ask(asker, [bobsOwn.id], '第 11 個問題'), [{ index: 0, outcome: 'denied', error_kind: 'hourly_limit' }]);
  assert.deepEqual(await repliesBy(asker.id), []);
  // Each refusal is audited with ids only: ten W-1 refusals of Bob's Agent, then the limit (no Agent named).
  const dispatched = auditFor(asker.id).filter((entry) => entry.action === 'a2a.dispatched')
    .map((entry) => entry.metadata as { agent_id: string | null; decision: string; reason: string });
  assert.deepEqual(dispatched.map((entry) => [entry.agent_id, entry.decision, entry.reason]), [
    ...Array.from({ length: 10 }, () => [bobsOwn.id, 'refused', 'not_usable']), [null, 'refused', 'hourly_limit'],
  ]);
  await complete(asker.token, asker.id, '好');
});

void test('W-7: personal mentions over the hourly limit take the whole post back, and no count it used stays', async () => {
  // A new Agent of Frank's (its own counts are fresh; the Frank and Bob pair has used none: W-1 refused them above).
  // The W-4 test above used Frank's owner hour (10 of 10): this test starts from a fresh owner window so it checks
  // only the mention limit, whatever ran before it.
  await sql`delete from agent_usage_counters where tenant_id = ${tenantId} and subject_kind = 'owner'
    and subject_id = ${people.frank.id}`.execute(admin);
  const franksSecond = await agent('frank', 'personal');
  const room = await channel('frank', ['bob'], { visibility: 'public' });
  const asker = await asking('frank', franksSecond.id, room);
  const next = await asking('frank', franksSecond.id, room);
  const bob = await bridgeOf('bob');
  const counters = async () => (await sql<{ subject_kind: string; subject_id: string; window_kind: string; count: number }>`
    select subject_kind, subject_id, window_kind, count from agent_usage_counters where tenant_id = ${tenantId}
    order by subject_kind, subject_id, window_kind, window_start`.execute(admin)).rows;
  const posts = async () => (await sql<{ id: string }>`select id from messages where agent_id = ${franksSecond.id}
    order by seq`.execute(admin)).rows.map(({ id }) => id);
  try {
    // Three personal mentions: the hour's limit (3), all taken by one post.
    speech.gate = { outcome: 'allow', body: '三個人請看', level: 'internal',
      mentions: [people.bob.id, people.erin.id, people.alice.id] };
    const [first] = await ask(asker, [bobsOwn.id]);
    assert.equal(first.outcome, 'posted', JSON.stringify(first));
    for (const row of await replies(first.message_id ?? '')) {
      await claim(bob.token, row.id);
      await complete(bob.token, row.id, '好');
    }
    const mentionCounts = (await counters()).filter((row) => row.subject_kind === 'agent_mention'
      && row.subject_id === franksSecond.id).map((row) => [row.window_kind, row.count]);
    assert.deepEqual(mentionCounts, [['day', 3], ['hour', 3]]);
    const before = await counters();
    const postedBefore = await posts();
    // A fourth mention in the hour: the post, its targets and reply tasks and every count it took are taken back.
    speech.gate = { outcome: 'allow', body: '再請 Bob 看', level: 'internal', mentions: [people.bob.id] };
    assert.deepEqual(await ask(next, [bobsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'hourly_limit' }]);
    assert.deepEqual(await posts(), postedBefore);
    assert.deepEqual(await counters(), before);
    assert.deepEqual([(await repliesBy(asker.id)).length, (await repliesBy(next.id)).length], [1, 0]);
    // Without a personal mention the same task still asks in this hour: only the mention count is full, and a post taken
    // back is no question asked.
    speech.gate = { outcome: 'allow', body: '沒有點名的問題', level: 'internal', mentions: [] };
    const [plain] = await ask(next, [bobsOwn.id]);
    assert.equal(plain.outcome, 'posted', JSON.stringify(plain));
    for (const row of await replies(plain.message_id ?? '')) {
      await claim(bob.token, row.id);
      await complete(bob.token, row.id, '好');
    }
  } finally {
    speech.gate = null;
  }
  await complete(asker.token, asker.id, '好');
  await complete(next.token, next.id, '好');
});

void test('the Bridge names neither the speaking Agent nor its owner (AG-1), and an Agent DM task never speaks', async () => {
  const bridge = await bridgeOf('carol');
  const sent = await send('carol', fixtures.carolsOwn.id, '幫我問問 Alice 的 Agent');
  await claim(bridge.token, sent.task.id);
  // The database refuses the DM task by itself, the route's check aside: asked first, so a mutation of both is red here.
  assert.deepEqual(await withSession(db, { tenantId, userId: people.carol.id }, async (tx) =>
    (await sql<{ r: unknown }>`select br_post_agent_message(${sent.task.id}, '問題', true,
      ${sql.val([fixtures.alicesOwn.id])}::text[], ${sql.val([])}::text[]) as r`.execute(tx)).rows.at(0)?.r),
  { refused: 'permission' });
  const extra = await bridgeCall(bridge.token, '/tasks/' + sent.task.id + '/events', { events: [{ type: 'agent_message',
    to_agent_ids: [fixtures.alicesOwn.id], body: '問題', agent_id: fixtures.team.id }] });
  assert.equal(extra.status, 400, JSON.stringify(extra.json));
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'agent_message', to_agent_ids: [fixtures.alicesOwn.id],
    body: '問題' }]), [{ index: 0, outcome: 'denied', error_kind: 'permission' }]);
  assert.deepEqual(await pastApi('carol', sent.task.id, [fixtures.alicesOwn.id]), { refused: 'permission' });
  await complete(bridge.token, sent.task.id, '好');
});

void test('a removed Agent message is a tombstone with none of its Agent fields: no locked, no reply_to', async () => {
  const room = await channel('carol', ['bob'], { visibility: 'public' });
  const asker = await asking('carol', fixtures.carolsOwn.id, room);
  try {
    speech.gate = { outcome: 'confirm_card', reason: 'money' };
    assert.deepEqual(await ask(asker, [bobsOwn.id], '報價 NT$1'), [{ index: 0, outcome: 'confirm_card' }]);
  } finally {
    speech.gate = null;
  }
  const held = (await sql<{ id: string }>`select id from messages where channel_id = ${room} and kind = 'agent_message'`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(held);
  // A held message is never a reply (messages_agent_lock), and the Bridge posts no reply: the question and
  // the reply to it are written here.
  const write = async (agentId: string, author: Who, replyTo: string | null) => {
    const id = 'msg_' + randomUUID();
    await sql`with place as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}
        returning last_seq)
      insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id, task_id,
        expects_reply, reply_to, depth)
      select ${id}, ${tenantId}, ${room}, last_seq, '測試', '假資料', ${people[author].id}, 'agent_message', ${agentId},
        ${people[author].id}, ${asker.id}, ${replyTo === null}::boolean, ${replyTo}::text, ${replyTo === null ? 1 : 2}::smallint
      from place`.execute(admin);
    return id;
  };
  const question = await write(fixtures.carolsOwn.id, 'carol', null);
  const reply = await write(bobsOwn.id, 'bob', question);
  // The raw JSON, as a member's browser gets it.
  const shown = async (id: string) => {
    const { status, json } = await call('carol', '/channels/' + room + '/messages');
    assert.equal(status, 200, JSON.stringify(json));
    const item = (json as { items: Record<string, unknown>[] }).items.find((one) => one.id === id);
    assert.ok(item);
    return item;
  };
  assert.equal((await shown(held)).locked, 'money');
  assert.equal((await shown(reply)).reply_to, question);
  // Alice and Bob are the two core members: one asks for the removal, the other confirms it.
  for (const id of [held, reply]) {
    const asked = await call('alice', '/messages/' + id + '/removal', { reason: 'other' });
    assert.equal(asked.status, 201, JSON.stringify(asked.json));
    const done = await call('bob', '/message-removals/' + (asked.json as { id: string }).id + '/decision', { decision: 'confirm' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
  }
  const fields = ['agent_id', 'agent_owner_id', 'expects_reply', 'reply_to', 'depth', 'agent_name', 'agent_kind', 'locked'];
  for (const id of [held, reply]) {
    const item = await shown(id);
    assert.equal(item.deleted_by, 'admin');
    assert.equal(item.body, '');
    assert.deepEqual(fields.filter((field) => field in item), [], id === held ? 'the held message' : 'the reply');
  }
  // The rows still have them, so it is the server's answer that leaves them out.
  const kept = await sql<{ id: string; agent_lock: string | null; reply_to: string | null }>`select id, agent_lock, reply_to
    from messages where channel_id = ${room} and deleted_at is not null order by seq`.execute(admin);
  assert.deepEqual(kept.rows, [{ id: held, agent_lock: 'money', reply_to: null }, { id: reply, agent_lock: null, reply_to: question }]);
  await complete(asker.token, asker.id, '好');
});


/** Every message of the channel, oldest first, with the details a member may open. */
const inRoom = async (channelId: string) => (await sql<{ kind: string; author_id: string; body: string; agent_lock: string | null;
  detail: string | null }>`select m.kind, m.author_id, m.body, m.agent_lock, d.body as detail from messages m
  left join agent_summary_details d on d.message_id = m.id where m.channel_id = ${channelId} order by m.seq`.execute(admin)).rows;

void test('a task that read a limited document asks no other person Agent and no company Agent, only its asker own', async () => {
  const alicesSecond = await agent('alice', 'personal');
  const room = await channel('alice', ['bob']);
  const asker = await asking('alice', fixtures.alicesOwn.id, room);
  await sql`update agent_tasks set limited_touched = true where id = ${asker.id}`.execute(admin);
  const refused = [{ index: 0, outcome: 'denied', error_kind: 'permission' }];
  // Bob's Agent takes questions and the company Agent is Alice's to assign: only what the task read is in the way.
  assert.deepEqual(await ask(asker, [bobsOwn.id]), refused);
  assert.deepEqual(await ask(asker, [fixtures.team.id]), refused);
  assert.deepEqual(await ask(asker, [alicesSecond.id, bobsOwn.id]), refused, 'her own Agent does not carry the other along');
  assert.deepEqual((await inRoom(room)).filter((message) => message.kind === 'agent_message'), [], 'nothing is posted');
  assert.deepEqual(await repliesBy(asker.id), []);
  const entry = (agentId: string) => ({
    asker_id: people.alice.id, task_id: asker.id, channel_id: room, agent_id: agentId, owner_id: null,
    decision: 'refused', reason: 'limited_source', ceiling: null, message_id: null, reply_task_id: null,
  });
  assert.deepEqual(auditFor(asker.id).filter((one) => one.action === 'a2a.dispatched').map((one) => one.metadata),
    [bobsOwn.id, fixtures.team.id, alicesSecond.id, bobsOwn.id].map(entry));
  // Her own other Agent is asked as before.
  const [posted] = await ask(asker, [alicesSecond.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.equal(row.agent_id, alicesSecond.id);
  await claim((await bridgeOf('alice')).token, row.id);
  await complete((await bridgeOf('alice')).token, row.id, '好');
  await complete(asker.token, asker.id, '好');
});

void test('nothing a reply task does reaches the channel: no answer, status line or runner notice; its owner gets them', async () => {
  await sql`delete from agent_usage_counters where tenant_id = ${tenantId} and subject_kind = 'owner'
    and subject_id = ${people.frank.id}`.execute(admin);
  const bobsTeam = await agent('bob', 'team', [], 'outer');
  const franksThird = await agent('frank', 'personal');
  const room = await channel('frank', ['bob'], { visibility: 'public' });
  const root = await said('frank', room);
  const bob = await rawBridge('bob', both);
  const answer = '合約金額是 NT$3,200,000，我答應下週五交付，管理員密碼是 假密碼123。';
  const askers: { id: string; token: string }[] = [];
  try {
    for (const status of ['succeeded', 'failed'] as const) {
      const asker = await asking('frank', franksThird.id, room, 'internal', root);
      askers.push(asker);
      const [posted] = await ask(asker, [bobsTeam.id]);
      assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
      const [row] = await replies(posted.message_id ?? '');
      assert.ok(row);
      const before = await inRoom(room);
      await claim(bob.token, row.id);
      await events(bob.token, row.id, [
        { type: 'engine_changed', engine: 'claude', account: 'personal', model: '' },
        { type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' },
      ]);
      const parked = await bridgeCall(bob.token, '/tasks/' + row.id + '/complete', {
        status: 'waiting_quota', retry_at: new Date(Date.now() + 1000).toISOString(), text: answer, summary: answer,
        engine: 'codex', account: 'personal', model_used: 'gpt-5.6-sol', error_kind: 'quota',
      });
      assert.equal(parked.status, 204, JSON.stringify(parked.json));
      assert.equal((await statusOf(row.id))?.status, 'waiting_quota');
      assert.deepEqual(await inRoom(room), before, status + ': waiting for quota');
      await claim(bob.token, row.id);
      const ended = await bridgeCall(bob.token, '/tasks/' + row.id + '/complete', {
        status, text: answer, summary: answer, engine: 'codex', account: 'personal', model_used: 'gpt-5.6-sol',
        ...(status === 'failed' && { error_kind: 'other' }),
      });
      assert.equal(ended.status, 204, JSON.stringify(ended.json));
      assert.equal((await statusOf(row.id))?.status, status);
      assert.deepEqual(await inRoom(room), before, status + ': ended');
      // Bob, the asked Agent's owner, has the notices and the answer of it; nobody else has a word.
      const told = (await sql<{ owner_id: string; body: string }>`select owner_id, body from staff_messages
        where tenant_id = ${tenantId} and task_id = ${row.id} order by created_at, id`.execute(admin)).rows;
      assert.ok(told.some((message) => message.body === '已改用 Codex。'), JSON.stringify(told));
      assert.ok(told.some((message) => message.body === '本機 AI 額度用完，工作等待額度。'), JSON.stringify(told));
      assert.ok(told.some((message) => message.body.includes(status === 'succeeded' ? '合約金額' : '沒有完成')), JSON.stringify(told));
      assert.deepEqual([...new Set(told.map((message) => message.owner_id))], [people.bob.id]);
    }
    assert.deepEqual((await inRoom(room)).map((message) => message.kind), ['user', 'agent_message', 'agent_message']);
  } finally {
    await bob.retire();
  }
  for (const asker of askers) await complete(asker.token, asker.id, '好');
});

/** Every table of the company that holds this text in any column. */
async function tablesWith(text: string) {
  const tables = (await sql<{ name: string }>`select table_name as name from information_schema.columns
    where table_schema = 'public' and column_name = 'tenant_id' order by 1`.execute(admin)).rows;
  assert.ok(tables.length > 30, 'the scan sees the tables');
  const found = [];
  for (const { name } of tables) {
    const hit = (await sql<{ hit: boolean }>`select exists (select from ${sql.table(name)} t
      where t.tenant_id = ${tenantId} and strpos(t::text, ${text}) > 0) as hit`.execute(admin)).rows.at(0)?.hit;
    if (hit) found.push(name);
  }
  return found;
}

void test('removing the output of a reply task clears its own words everywhere; the question and its wait stay', async () => {
  const judysOwn = await agent('judy', 'personal');
  const room = await channel('judy', ['bob'], { visibility: 'public' });
  const bob = await bridgeOf('bob');
  for (const status of ['succeeded', 'failed'] as const) {
    const asker = await asking('judy', judysOwn.id, room);
    const question = unique('FAKE-question');
    const answer = unique('FAKE-PII-answer');
    const [posted] = await ask(asker, [bobsOwn.id], question);
    assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
    const messageId = posted.message_id ?? '';
    const [row] = await replies(messageId);
    assert.ok(row);
    await claim(bob.token, row.id);
    await events(bob.token, row.id, [{ type: 'step', label: '查詢 ' + answer }, { type: 'text_delta', text: '先說 ' + answer },
      { type: 'text', text: '查到了 ' + answer }]);
    const early = await call('alice', '/tasks/' + row.id + '/output-removal', { reason: 'personal_data' });
    assert.equal(early.status, 409, status + ': still running');
    const ended = await bridgeCall(bob.token, '/tasks/' + row.id + '/complete', {
      status, text: '完整回答：' + answer, summary: '摘要：' + answer, engine: 'claude', account: 'personal', model_used: 'sonnet',
      ...(status === 'failed' && { error_kind: 'other' }),
    });
    assert.equal(ended.status, 204, JSON.stringify(ended.json));
    const before = await tablesWith(answer);
    // Its owner's 幕僚 quotes a summary; of a failed reply it only says that it ended.
    for (const name of ['agent_tasks', 'task_events', ...(status === 'succeeded' ? ['staff_messages'] : [])]) {
      assert.ok(before.includes(name), status + ': the answer is in ' + name + ' first: ' + before.join());
    }
    const channelBefore = await inRoom(room);
    const targetsBefore = await targetRows(messageId);
    const questionBefore = await tablesWith(question);
    assert.ok(questionBefore.includes('messages') && questionBefore.includes('handoffs'), questionBefore.join());

    // Core members only: neither the asker nor anyone else outside that tier.
    assert.equal((await call('judy', '/tasks/' + row.id + '/output-removal', { reason: 'personal_data' })).status, 403);
    const removed = await call('alice', '/tasks/' + row.id + '/output-removal', { reason: 'personal_data' });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));

    const label = (value: boolean) => (value ? taskRemovedLabel : null);
    const kept = status === 'succeeded';
    const stored = (await sql`select status, summary, result, error_message, progress, output_removed_at is not null as removed
      from agent_tasks where id = ${row.id}`.execute(admin)).rows;
    assert.deepEqual(stored, [{ status, summary: label(kept), result: label(kept), error_message: label(!kept), progress: null,
      removed: true }]);
    assert.deepEqual(await tablesWith(answer), [], status);
    // The question is a channel message: its own removal takes it and its copies away, not this one.
    assert.deepEqual(await tablesWith(question), questionBefore, status);
    assert.deepEqual(await inRoom(room), channelBefore, status);
    assert.deepEqual(await targetRows(messageId), targetsBefore, status);
    await complete(asker.token, asker.id, '好');
  }
});

void test('removing an Agent message clears every copy of it, before or after the output of the task that asked', async () => {
  const judysOwn = await agent('judy', 'personal');
  const room = await channel('judy', ['alice', 'bob'], { visibility: 'public' });
  const bob = await bridgeOf('bob');
  // Alice and Bob are the two core members: one asks for the removal, the other confirms it.
  const removeMessage = async (messageId: string) => {
    const asked = await call('alice', '/messages/' + messageId + '/removal', { reason: 'personal_data' });
    assert.equal(asked.status, 201, JSON.stringify(asked.json));
    const done = await call('bob', '/message-removals/' + (asked.json as { id: string }).id + '/decision', { decision: 'confirm' });
    assert.equal(done.status, 200, JSON.stringify(done.json));
  };
  const removeOutput = async (taskId: string) => {
    const removed = await call('alice', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
  };
  const stored = async (messageId: string) => ({
    message: (await sql<{ body: string; deleted_by: string | null }>`select body, deleted_by from messages
      where id = ${messageId}`.execute(admin)).rows,
    copies: (await sql<{ title: string; instructions: string }>`select h.body->'task'->>'title' as title,
        h.body->'task'->>'instructions' as instructions
      from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
      where t.a2a_message_id = ${messageId}`.execute(admin)).rows,
  });
  for (const first of ['message', 'output'] as const) {
    // What the Agent wrote, an id that is none, and the server's text for it, each to be told apart.
    const written = unique('FAKE-PII-written');
    const strayId = unique('FAKE-PII-id');
    const question = unique('FAKE-PII-question');
    const asker = await asking('judy', judysOwn.id, room);
    speech.gate = { outcome: 'allow', body: question, level: 'internal', mentions: [] };
    const [posted] = await ask(asker, [bobsOwn.id, fixtures.alicesOwn.id, strayId], written)
      .finally(() => { speech.gate = null; });
    assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
    const messageId = posted.message_id ?? '';
    const rows = await replies(messageId);
    assert.equal(rows.length, 2);
    // One answered, one still waiting: the copy of both goes.
    const answered = rows.find((row) => row.agent_id === bobsOwn.id);
    assert.ok(answered);
    await claim(bob.token, answered.id);
    await complete(bob.token, answered.id, '好');
    await complete(asker.token, asker.id, '好');
    const before = await stored(messageId);
    assert.deepEqual(before.message, [{ body: question, deleted_by: null }], first);
    assert.deepEqual(before.copies.map((copy) => copy.instructions), [question, question], first);
    assert.deepEqual(await tablesWith(question), ['handoffs', 'messages'], first);
    assert.deepEqual(await tablesWith(written), [], first + ': only the server text is kept');
    assert.deepEqual(await tablesWith(strayId), [], first);

    const copy = { title: messageRemovedStoredLabel, instructions: messageRemovedStoredLabel };
    const cleared = { message: [{ body: '', deleted_by: 'admin' }], copies: [copy, copy] };
    if (first === 'message') {
      await removeMessage(messageId);
      assert.deepEqual(await stored(messageId), cleared);
      assert.deepEqual(await tablesWith(question), [], 'the removal of the message is enough');
      await removeOutput(asker.id);
    } else {
      await removeOutput(asker.id);
      assert.deepEqual(await stored(messageId), before, 'a posted message is not the task\'s output');
      assert.deepEqual(await tablesWith(question), ['handoffs', 'messages']);
      await removeMessage(messageId);
      assert.deepEqual(await stored(messageId), cleared);
    }
    assert.deepEqual(await tablesWith(question), [], first);
  }
});

void test('a refused question is kept nowhere: not its text, nor the ids it names', async () => {
  const room = await channel('alice', ['bob']);
  const asker = await asking('alice', fixtures.alicesOwn.id, room);
  await sql`update agent_tasks set limited_touched = true where id = ${asker.id}`.execute(admin);
  const written = unique('FAKE-PII-refused');
  const strayId = unique('FAKE-PII-id');
  const replyTo = unique('FAKE-PII-reply-to');
  const message = { type: 'agent_message' as const, to_agent_ids: [bobsOwn.id, strayId], body: written };
  const refused = [{ index: 0, outcome: 'denied', error_kind: 'permission' }];
  // Refused for what the task read, then for reply_to, which is not taken.
  assert.deepEqual(await events(asker.token, asker.id, [message]), refused);
  assert.deepEqual(auditFor(asker.id).filter((one) => one.action === 'a2a.dispatched')
    .map((one) => (one.metadata as { reason: string }).reason), ['limited_source', 'limited_source']);
  assert.deepEqual(await events(asker.token, asker.id, [{ ...message, reply_to: replyTo }]), refused);
  for (const text of [written, strayId, replyTo]) assert.deepEqual(await tablesWith(text), [], text);
  // That it was asked stays, and the Bridge: a Bridge that reports again is known by it.
  const kept = (await sql<{ payload: object; bridge: string }>`select e.payload, t.claimed_by_bridge as bridge from task_events e
    join agent_tasks t on t.tenant_id = e.tenant_id and t.id = e.task_id
    where e.task_id = ${asker.id} and e.type = 'agent_message' order by e.id`.execute(admin)).rows;
  assert.equal(kept.length, 2);
  for (const { payload, bridge } of kept) assert.deepEqual(payload, { type: 'agent_message', bridge_id: bridge });
  await complete(asker.token, asker.id, '好');
});

void test('createApp checks Agent speech itself, with no option set, and its confirm card', async () => {
  // The server's own wiring: the same world, without the speech check the other tests here set.
  const server = createApp(db, resolveSession, recordingAudit, appOptions);
  const askServer = async (task: { id: string; token: string }, body: string) => {
    const response = await server.request('/api/bridge/tasks/' + task.id + '/events', {
      method: 'POST', headers: { authorization: 'Bearer ' + task.token, 'content-type': 'application/json' },
      body: JSON.stringify({ events: [{ type: 'agent_message', to_agent_ids: [bobsOwn.id], body }] }),
    });
    assert.equal(response.status, 200);
    return eventsResponse.parse(await response.json()).results;
  };
  const hanksFirst = await agent('hank', 'personal');
  const room = await channel('hank', ['bob'], { visibility: 'public' });
  // The Agent's spelling (a narrow question mark) and the server's sentence for it, which is what is posted.
  const written = '請問目前進度如何?';
  const question = '請問目前進度如何？';
  const asker = await asking('hank', hanksFirst.id, room);
  const [posted] = await askServer(asker, written);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  assert.deepEqual(await tablesWith(question), ['handoffs', 'messages']);
  assert.deepEqual(await tablesWith(written), []);
  const [row] = await replies(posted.message_id ?? '');
  assert.ok(row);
  // A draft about money: the owner's private card has it, the channel the fixed sentence, the asked Agent nothing.
  const mark = unique('FAKE-draft');
  const draft = '合約金額是 NT$3,200,000 ' + mark;
  const held = await asking('hank', hanksFirst.id, room);
  assert.deepEqual(await askServer(held, draft), [{ index: 0, outcome: 'confirm_card' }]);
  assert.deepEqual(await tablesWith(mark), ['decision_cards'], 'the draft is on its card only');
  const cards = await sql<{ origin_user_id: string; status: string; speech_draft: string | null }>`select origin_user_id, status,
    speech_draft from decision_cards where task_id = ${held.id}`.execute(admin);
  assert.deepEqual(cards.rows, [{ origin_user_id: people.hank.id, status: 'pending', speech_draft: draft }]);
  assert.equal((await statusOf(held.id))?.status, 'awaiting_decision');
  assert.deepEqual([(await repliesBy(asker.id)).length, (await repliesBy(held.id)).length], [1, 0]);
  const shown = await inRoom(room);
  assert.deepEqual(shown.filter((message) => message.kind === 'agent_message').map((message) => [message.body, message.agent_lock]),
    [[question, null], ['這題涉及金額，我不能自動回。已請負責人確認', 'money']]);
  assert.ok(!JSON.stringify(shown).includes('3,200,000'));
  const page = await call('bob', '/channels/' + room + '/messages');
  assert.ok(!JSON.stringify(page.json).includes('3,200,000'));
  // A task whose root is another person's message was not asked for here.
  const notAsked = await asking('hank', hanksFirst.id, room, 'internal', await said('bob', room));
  assert.deepEqual(await askServer(notAsked, question), [{ index: 0, outcome: 'denied', error_kind: 'permission' }]);
  const bob = await bridgeOf('bob');
  await claim(bob.token, row.id);
  await complete(bob.token, row.id, '好');
  await complete(asker.token, asker.id, '好');
  await complete(held.token, held.id, '好');
  await complete(notAsked.token, notAsked.id, '好');
});

void test('a question removed before its answer starts is not answered: the claim fails and its wait ends', async () => {
  const hanksOwn = await agent('hank', 'personal');
  const room = await channel('hank', ['bob'], { visibility: 'public' });
  const asker = await asking('hank', hanksOwn.id, room);
  const [posted] = await ask(asker, [bobsOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const messageId = posted.message_id ?? '';
  const [row] = await replies(messageId);
  assert.ok(row);
  // The removal route ends the open replies itself (next test). Here the message is gone by another way, as when the
  // question is removed between a claim's reads: the claim still refuses.
  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin' where id = ${messageId}`.execute(admin);
  // The API role cannot end the wait of a task that was not refused.
  const refuse = (who: Who) => withSession(db, { tenantId, userId: people[who].id }, async (tx) =>
    (await sql<{ ended: boolean }>`select br_a2a_refuse(${row.id}, 'removed') as ended`.execute(tx)).rows.at(0)?.ended);
  assert.equal(await refuse('bob'), false);
  assert.deepEqual(await targetRows(messageId), [{ agent_id: bobsOwn.id, state: 'waiting', refused_reason: null }]);
  assert.deepEqual(await claimUntilDecided('bob', row.id), { status: 'failed', error_kind: 'permission' });
  assert.deepEqual(await targetRows(messageId), [{ agent_id: bobsOwn.id, state: 'refused', refused_reason: 'removed' }]);
  assert.deepEqual(auditFor(row.id).filter((entry) => entry.action === 'a2a.claim_checked')
    .map((entry) => (entry.metadata as { reason: string }).reason), ['removed']);
  assert.equal(await refuse('hank'), false, 'not the asking side own');
  await complete(asker.token, asker.id, '好');
});

void test('only the owner of a refused reply task ends its wait: for anyone else the target stays waiting', async () => {
  const hanksOwn = await agent('hank', 'personal');
  const alicesAsked = await agent('alice', 'personal');
  await accepting(alicesAsked.id, true);
  const room = await channel('hank', ['alice'], { visibility: 'public' });
  const asker = await asking('hank', hanksOwn.id, room);
  const [posted] = await ask(asker, [alicesAsked.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const messageId = posted.message_id ?? '';
  const [row] = await replies(messageId);
  assert.ok(row);
  assert.equal(row.origin_user_id, people.alice.id);
  // Set by the admin connection: a claim fails the task and ends the wait in one transaction, so no route leaves a
  // refused task with its target still waiting.
  await sql`update agent_tasks set status = 'failed', error_kind = 'permission', updated_at = now(), finished_at = now()
    where id = ${row.id}`.execute(admin);
  const refuse = (who: Who) => withSession(db, { tenantId, userId: people[who].id }, async (tx) =>
    (await sql<{ ended: boolean }>`select br_a2a_refuse(${row.id}, 'level') as ended`.execute(tx)).rows.at(0)?.ended);
  // Same company, not the owner: Hank asked the question, Carol is not even in the channel.
  for (const who of ['hank', 'carol'] as const) {
    assert.equal(await refuse(who), false, who);
    assert.deepEqual(await targetRows(messageId), [{ agent_id: alicesAsked.id, state: 'waiting', refused_reason: null }], who);
  }
  assert.equal(await refuse('alice'), true);
  assert.deepEqual(await targetRows(messageId), [{ agent_id: alicesAsked.id, state: 'refused', refused_reason: 'level' }]);
  // Nothing of this test stays open: the reply task has failed, its wait has ended, and the asking task completes.
  await accepting(alicesAsked.id, false);
  await complete(asker.token, asker.id, '好');
});

void test('a question another Agent asked is not kept as its owner question the knowledge base missed', async () => {
  const hanksOwn = await agent('hank', 'personal');
  const room = await channel('hank', ['bob'], { visibility: 'public' });
  const asker = await asking('hank', hanksOwn.id, room);
  const [posted] = await ask(asker, [bobsOwn.id], '請問這項工作的狀態是什麼？');
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.ok(row);
  const bob = await bridgeOf('bob');
  await claim(bob.token, row.id);
  await complete(bob.token, row.id, '知識庫查不到。');
  // Counted, as every answer without a source; its text is not on the list of what people asked.
  assert.deepEqual(auditFor(row.id).filter((entry) => entry.action === 'kb.question_answered').map((entry) => entry.metadata),
    [{ has_source: false, citation_count: 0 }]);
  const kept = await sql`select 1 from kb_unanswered_questions where task_id = ${row.id}`.execute(admin);
  assert.deepEqual(kept.rows, []);
  await complete(asker.token, asker.id, '好');
});

void test('removing a question cancels its open replies in the same transaction, running or queued', async () => {
  const hanksOwn = await agent('hank', 'personal');
  const room = await channel('hank', ['alice', 'bob'], { visibility: 'public' });
  const asker = await asking('hank', hanksOwn.id, room);
  const [posted] = await ask(asker, [bobsOwn.id, fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const messageId = posted.message_id ?? '';
  const rows = await replies(messageId);
  const bobsReply = rows.find((row) => row.agent_id === bobsOwn.id);
  const alicesReply = rows.find((row) => row.agent_id === fixtures.alicesOwn.id);
  assert.ok(bobsReply && alicesReply);
  const bob = await bridgeOf('bob');
  await claim(bob.token, bobsReply.id);
  // Core members only, and only once the message is removed: before that it ends nothing.
  const end = (who: Who) => withSession(db, { tenantId, userId: people[who].id }, async (tx) =>
    (await sql`select * from br_a2a_question_removed(${messageId})`.execute(tx)).rows);
  await assert.rejects(end('hank'), { code: '42501' });
  assert.deepEqual(await end('alice'), []);
  assert.equal((await statusOf(bobsReply.id))?.status, 'running');
  assert.equal((await statusOf(alicesReply.id))?.status, 'queued');
  const asked = await call('alice', '/messages/' + messageId + '/removal', { reason: 'other' });
  assert.equal(asked.status, 201, JSON.stringify(asked.json));
  assert.equal((await statusOf(bobsReply.id))?.status, 'running', 'only asked for, not decided');
  const done = await call('bob', '/message-removals/' + (asked.json as { id: string }).id + '/decision', { decision: 'confirm' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  for (const [row, from] of [[bobsReply, 'running'], [alicesReply, 'queued']] as const) {
    assert.deepEqual(await statusOf(row.id), { status: 'cancelled', error_kind: 'rejected' }, from);
    assert.deepEqual(auditFor(row.id).filter((entry) => entry.action === 'task.status_changed').slice(-1)
      .map((entry) => [entry.actorId, entry.metadata]), [[people.bob.id, { from, to: 'cancelled' }]], from);
  }
  assert.deepEqual(await targetRows(messageId), [bobsOwn.id, fixtures.alicesOwn.id].sort()
    .map((id) => ({ agent_id: id, state: 'refused', refused_reason: 'removed' })));
  // Bob's Bridge finishes anyway: the answer changes nothing.
  await bridgeCall(bob.token, '/tasks/' + bobsReply.id + '/complete', { status: 'succeeded', engine: 'claude',
    account: 'personal', model_used: 'sonnet', text: '太晚的回答', summary: '太晚的回答' });
  assert.equal((await statusOf(bobsReply.id))?.status, 'cancelled');
  assert.equal((await statusOf(asker.id))?.status, 'running', 'the asking task goes on');
  await complete(asker.token, asker.id, '好');
});


void test('two asked Agents are locked in Agent id order, whatever the order asked', async () => {
  const franksOwn = await agent('frank', 'personal');
  // Use a public channel so this cross-owner request reaches the Agent locks.
  const room = await channel('frank', ['alice', 'bob'], { visibility: 'public' });
  const asker = await asking('frank', franksOwn.id, room);
  const [low = '', high = ''] = [bobsOwn.id, fixtures.alicesOwn.id].sort();
  const asked = await admin.transaction().execute(async (tx) => {
    await sql`select 1 from agents where id = ${low} for no key update`.execute(tx);
    const answer = ask(asker, [high, low]);
    await waitUntil(async () => {
      const { rows } = await sql`select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and query like '%br_post_agent_message%'`.execute(admin);
      return rows.length > 0 ? true : undefined;
    }, 5_000, 'the ask to wait for the first Agent');
    // It waits for the lower id and holds nothing of the higher one, so two asks never wait for each other.
    await sql`select 1 from agents where id = ${high} for no key update nowait`.execute(admin);
    return { answer };
  });
  const [posted] = await asked.answer;
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const rows = await replies(posted.message_id ?? '');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const bridge = await bridgeOf(row.agent_id === bobsOwn.id ? 'bob' : 'alice');
    await claim(bridge.token, row.id);
    await complete(bridge.token, row.id, '好');
  }
  await complete(asker.token, asker.id, '好');
});

void test('an Agent whose owner has no member row any more is not usable, though the tier is left (W-1 c)', async () => {
  const franksOwn = await agent('frank', 'personal');
  const room = await channel('frank', ['erin'], { visibility: 'public' });
  const asker = await asking('frank', franksOwn.id, room);
  const erin = sql`"organizationId" = ${tenantId} and "userId" = ${people.erin.id}`;
  await accepting(erinsOwn.id, false);
  const kept = (await sql<{ row: unknown }>`delete from "member" where ${erin} returning to_jsonb("member") as row`
    .execute(admin)).rows.at(0)?.row;
  assert.ok(kept);
  try {
    const tiers = await sql`select 1 from member_tiers where tenant_id = ${tenantId} and user_id = ${people.erin.id}`.execute(admin);
    assert.equal(tiers.rows.length, 1);
    assert.deepEqual(await ask(asker, [erinsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  } finally {
    await sql`insert into "member" select * from jsonb_populate_record(null::"member", ${JSON.stringify(kept)}::jsonb)`.execute(admin);
  }
  // Only the row was missing: with it back, W-1 reaches its last step (Erin's Agent takes no questions).
  assert.deepEqual(await ask(asker, [erinsOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_accepting' }]);
  await accepting(erinsOwn.id, true);
  await complete(asker.token, asker.id, '好');
});

void test('an Agent does not ask itself, and a paused Agent does not ask (W-1)', async () => {
  const franksOwn = await agent('frank', 'personal');
  const room = await channel('frank', ['alice'], { visibility: 'public' });
  const asker = await asking('frank', franksOwn.id, room);
  assert.deepEqual(await ask(asker, [franksOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'not_usable' }]);
  const paused = await call('frank', '/agent-pauses', { scope: 'owner', agent_id: franksOwn.id });
  assert.equal(paused.status, 201, JSON.stringify(paused.json));
  try {
    assert.deepEqual(await ask(asker, [fixtures.alicesOwn.id]), [{ index: 0, outcome: 'denied', error_kind: 'agent_paused' }]);
    assert.deepEqual(await pastApi('frank', asker.id, [fixtures.alicesOwn.id]), { refused: 'agent_paused' });
  } finally {
    const lifted = await call('frank', '/agent-pauses/' + (paused.json as { id: string }).id, undefined, 'DELETE');
    assert.equal(lifted.status, 204, JSON.stringify(lifted.json));
  }
  assert.deepEqual(await repliesBy(asker.id), []);
  await complete(asker.token, asker.id, '好');
});

/** The reasons the claims of this reply task were refused for, from their audit records. */
const claimReasons = (taskId: string) => auditFor(taskId).filter((entry) => entry.action === 'a2a.claim_checked')
  .map((entry) => (entry.metadata as { reason: string | null }).reason);

void test('a guest added after the question refuses the claim of its reply (guest_present)', async () => {
  const hanksOwn = await agent('hank', 'personal');
  const room = await channel('hank', ['alice'], { visibility: 'public' });
  const asker = await asking('hank', hanksOwn.id, room);
  const [posted] = await ask(asker, [fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.ok(row);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${room}, ${people.gina.id}, 'member')`.execute(admin);
  assert.deepEqual(await claimUntilDecided('alice', row.id), { status: 'failed', error_kind: 'permission' });
  assert.deepEqual(claimReasons(row.id), ['guest_present']);
  assert.deepEqual(await targetRows(posted.message_id ?? ''),
    [{ agent_id: fixtures.alicesOwn.id, state: 'refused', refused_reason: 'guest_present' }]);
  await complete(asker.token, asker.id, '好');
});

void test('a lower tier added after the question refuses the claim of a reply above it (level)', async () => {
  // A private channel lets the reply start at confidential; Alice may ask another of her own Agents there.
  const alicesAskingAgent = await agent('alice', 'personal');
  const room = await channel('alice', ['frank'], { visibility: 'private', data_level: 'confidential' });
  const asker = await asking('alice', alicesAskingAgent.id, room, 'confidential');
  const [posted] = await ask(asker, [fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.equal(row.a2a_data_ceiling, 'confidential');
  // Hank is outer: the channel's floor is internal from now on.
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${room}, ${people.hank.id}, 'member')`.execute(admin);
  assert.deepEqual(await claimUntilDecided('alice', row.id), { status: 'failed', error_kind: 'permission' });
  assert.deepEqual(claimReasons(row.id), ['level']);
  assert.deepEqual(await targetRows(posted.message_id ?? ''),
    [{ agent_id: fixtures.alicesOwn.id, state: 'refused', refused_reason: 'level' }]);
  await complete(asker.token, asker.id, '好');
});

void test('a reply stays at its data ceiling: its knowledge, and a claim whose context is above it (SF-3, N-2)', async () => {
  // Keep the private channel: only the reply ceiling should cap its knowledge at internal.
  const alicesAskingAgent = await agent('alice', 'personal');
  const room = await channel('alice', ['hank'], { visibility: 'private' });
  const asker = await asking('alice', alicesAskingAgent.id, room);
  const [posted] = await ask(asker, [fixtures.alicesOwn.id]);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  const [row] = await replies(posted.message_id ?? '');
  assert.equal(row.a2a_data_ceiling, 'internal');
  // Alice is core and the channel is private, so only the ceiling keeps the knowledge at internal.
  const alice = { tenantId, userId: people.alice.id };
  const audience = await withSession(db, alice, async (tx) => {
    const task = await readTaskRow(tx, alice, row.id);
    assert.ok(task);
    return orchestrator.kbAudience(tx, alice, task);
  });
  assert.equal(audience?.maxLevel, 'internal');
  // br_post_agent_message gives a reply no context; this one carries a confidential channel Alice reads.
  const confidential = await channel('alice', ['bob'], { data_level: 'confidential' });
  await sql`update handoffs set body = jsonb_set(body, '{context,channel_id}', to_jsonb(${confidential}::text))
    where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where id = ${row.id})`.execute(admin);
  assert.deepEqual(await claimUntilDecided('alice', row.id), { status: 'failed', error_kind: 'permission' });
  assert.deepEqual(claimReasons(row.id), ['level']);
  assert.deepEqual(await targetRows(posted.message_id ?? ''),
    [{ agent_id: fixtures.alicesOwn.id, state: 'refused', refused_reason: 'level' }]);
  await complete(asker.token, asker.id, '好');
});

void test('a task started in a private channel cannot ask another owner Agent or a company Agent', async () => {
  const room = await channel('alice', ['bob'], { visibility: 'private' });
  const asker = await asking('alice', fixtures.alicesOwn.id, room);
  const limited = (await sql<{ limited_touched: boolean }>`select limited_touched from agent_tasks
    where tenant_id = ${tenantId} and id = ${asker.id}`.execute(admin)).rows.at(0);
  assert.equal(limited?.limited_touched, true, 'the private entry marks the task');

  const targets = [bobsOwn.id, fixtures.team.id];
  for (const agentId of targets) {
    const question = unique('FAKE-private-question');
    assert.deepEqual(await ask(asker, [agentId], question), [{ index: 0, outcome: 'denied', error_kind: 'permission' }]);
    assert.deepEqual(await tablesWith(question), []);
  }
  const refused = auditFor(asker.id).filter((entry) => entry.action === 'a2a.dispatched')
    .map((entry) => entry.metadata as { agent_id: string; decision: string; reason: string });
  assert.deepEqual(refused.map(({ agent_id, decision, reason }) => [agent_id, decision, reason]),
    targets.map((agentId) => [agentId, 'refused', 'limited_source']));
  assert.deepEqual((await inRoom(room)).filter((message) => message.kind === 'agent_message'), []);
  assert.deepEqual(await repliesBy(asker.id), []);
  await complete(asker.token, asker.id, '好');
});
