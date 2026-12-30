import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { channelRecord, keyRefusalMessages, messageRecord } from '@brain-ripple/contracts/chat';
import { dispatchCardRecord, dispatchRollup } from '@brain-ripple/contracts/dispatch';
import { dmApiPaths } from '@brain-ripple/contracts/dm';
import { scheduleRecord } from '@brain-ripple/contracts/schedules';
import { withSession } from '../src/db.ts';
import { admin, api, audited, auditFor, call, db, fixtures, people, send, serverSecret, tenantId, unique } from './dm-world.ts';
import type { Who } from './dm-world.ts';

// Made up here, in pieces, so that no scanner takes them for real keys. One has a character nobody sees inside it.
const keys = [
  ['a model key', 'sk-' + 'ant-api03-' + 'a1B2'.repeat(6)],
  ['a cloud key', 'AKIA' + 'ABCD'.repeat(4)],
  ['a key with a hidden character in it', 'AKIA' + 'ABCD'.repeat(2) + '\u200b' + 'ABCD'.repeat(2)],
] as const;
const ordinary = 'Basic JavaScript 教學，sk-learn 怎麼安裝？';
type Send = (text: string) => ReturnType<typeof call>;

const mention = (target: { id: string; name: string }) => '@[' + target.name + '](' + target.id + ')';

/** How many rows of this person each table that these texts go to has. The people are this file's own. */
async function rowsOf(who: Who) {
  const id = people[who].id;
  return (await sql<Record<string, number>>`select
      (select count(*)::int from messages where tenant_id = ${tenantId} and author_id = ${id}) as messages,
      (select count(*)::int from message_edits where tenant_id = ${tenantId} and editor_id = ${id}) as message_edits,
      (select count(*)::int from staff_messages where tenant_id = ${tenantId} and owner_id = ${id}) as staff_messages,
      (select count(*)::int from handoffs where tenant_id = ${tenantId} and origin_user_id = ${id}) as handoffs,
      (select count(*)::int from agent_tasks where tenant_id = ${tenantId} and origin_user_id = ${id}) as agent_tasks,
      (select count(*)::int from task_instructions where tenant_id = ${tenantId} and origin_user_id = ${id}) as task_instructions,
      (select count(*)::int from schedules where tenant_id = ${tenantId} and owner_id = ${id}) as schedules,
      (select count(*)::int from dispatch_card_events where tenant_id = ${tenantId} and actor_id = ${id}) as dispatch_card_events,
      (select count(*)::int from dispatch_transfer_requests where tenant_id = ${tenantId} and from_id = ${id}) as dispatch_transfers`
    .execute(admin)).rows[0];
}
const bodyOf = async (messageId: string) => (await sql<{ body: string }>`select body from messages
  where tenant_id = ${tenantId} and id = ${messageId}`.execute(admin)).rows[0]?.body;

/** Each text is refused with this sentence, adds no row, and is in no answer, audit record or log line. */
async function refused(t: TestContext, who: Who, attempt: Send, message: string,
  texts: readonly (readonly [string, string])[] = keys) {
  const before = await rowsOf(who);
  const lines: string[] = [];
  const logs = (['log', 'info', 'warn', 'error'] as const).map((name) =>
    t.mock.method(console, name, (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); }));
  for (const [name, key] of texts) {
    const got = await attempt('部署用 ' + key + ' 謝謝');
    assert.deepEqual([got.status, got.json], [400, { error: { code: 'KEY_IN_TEXT', message, retryable: false } }], name);
    assert.ok(!lines.some((line) => line.includes(key)), name + ' is in a log line');
    assert.ok(!JSON.stringify(audited).includes(key), name + ' is in an audit record');
  }
  for (const log of logs) log.mock.restore();
  assert.deepEqual(await rowsOf(who), before);
}

/** A public channel with Carol in it. */
async function room() {
  const made = await call('alice', '/channels', { name: unique('text'), visibility: 'public', member_ids: [people.carol.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return channelRecord.parse(made.json).id;
}
const post = (who: Who, channelId: string, body: string) =>
  call(who, '/channels/' + channelId + '/messages', { topic: '測試', body });
async function posted(channelId: string, body: string) {
  const got = await post('carol', channelId, body);
  assert.equal(got.status, 201, JSON.stringify(got.json));
  return messageRecord.parse(got.json);
}
const edit = (who: Who, messageId: string, body: string) => call(who, '/messages/' + messageId, { body }, 'PATCH');
const tasksOf = async (messageId: string) => (await sql`select 1 from handoffs where tenant_id = ${tenantId}
  and body->'entry'->>'message_id' = ${messageId}`.execute(admin)).rows.length;

void test('a channel message for an Agent with a key in it is refused before anything is stored; an ordinary one is sent', async (t) => {
  const channelId = await room();
  const forAgent = (text: string) => mention(fixtures.team) + ' ' + text;
  await refused(t, 'carol', (text) => post('carol', channelId, forAgent(text)), keyRefusalMessages.sent);
  const sent = await posted(channelId, forAgent(ordinary));
  assert.equal(sent.body, forAgent(ordinary));
  assert.equal(await tasksOf(sent.id), 1);
});

void test('a channel message that names no Agent is stored as it was written, whatever it holds', async () => {
  const channelId = await room();
  for (const [name, key] of keys) assert.equal((await posted(channelId, '部署用 ' + key)).body, '部署用 ' + key, name);
});

void test('a direct message to an Agent with a key in it is refused before anything is stored; an ordinary one is sent', async (t) => {
  await refused(t, 'carol', (body) => call('carol', api(dmApiPaths.messages(fixtures.carolsOwn.id)), { body }), keyRefusalMessages.sent);
  assert.equal((await send('carol', fixtures.carolsOwn.id, ordinary)).message.body, ordinary);
});

void test('an instruction added to a task is refused with a key in it, before anything is stored; an ordinary one is taken', async (t) => {
  const { task } = await send('carol', fixtures.carolsOwn.id, '整理三點', { conversation: 'new' });
  const instruct = (body: string) => call('carol', api(dmApiPaths.instructions(task.id)), { body });
  await refused(t, 'carol', instruct, keyRefusalMessages.sent);
  const taken = await instruct(ordinary);
  assert.equal(taken.status, 202, JSON.stringify(taken.json));
});

void test('a request to the 幕僚 with a key in it is refused before anything is stored; an ordinary one is taken', async (t) => {
  const request = (body: string) => call('carol', api(agentApiPaths.staffRequests), { body });
  // With an Agent named in it and without: both go to the 幕僚.
  await refused(t, 'carol', request, keyRefusalMessages.sent);
  await refused(t, 'carol', (text) => request(mention(fixtures.carolsOwn) + ' ' + text), keyRefusalMessages.sent);
  const taken = await request(mention(fixtures.carolsOwn) + ' ' + ordinary);
  assert.equal(taken.status, 201, JSON.stringify(taken.json));
});

void test('an edit that names an Agent is refused with a key in it and leaves the message as it was; an ordinary one is saved', async (t) => {
  const message = await posted(await room(), '大家早');
  const forAgent = (text: string) => mention(fixtures.team) + ' ' + text;
  await refused(t, 'carol', (text) => edit('carol', message.id, forAgent(text)), keyRefusalMessages.edited);
  assert.equal(await bodyOf(message.id), '大家早');
  const saved = await edit('carol', message.id, forAgent(ordinary));
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(await bodyOf(message.id), forAgent(ordinary));
});

void test('a message that gave an Agent a task takes no key in an edit, also when the edit no longer names the Agent', async (t) => {
  const first = mention(fixtures.team) + ' 整理三點';
  const message = await posted(await room(), first);
  assert.equal(await tasksOf(message.id), 1);
  await refused(t, 'carol', (text) => edit('carol', message.id, text), keyRefusalMessages.edited);
  assert.equal(await bodyOf(message.id), first);
  const saved = await edit('carol', message.id, ordinary);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
});

void test('an edit of a message no Agent was given is saved as it was written, whatever it holds', async () => {
  const message = await posted(await room(), '大家早');
  for (const [name, key] of keys) {
    const saved = await edit('carol', message.id, '部署用 ' + key);
    assert.equal(saved.status, 200, name + ': ' + JSON.stringify(saved.json));
    assert.equal(await bodyOf(message.id), '部署用 ' + key, name);
  }
});

void test("the server's own secret is refused wherever a person writes to an Agent", async (t) => {
  const channelId = await room();
  const plain = await posted(channelId, '大家早');
  const { task } = await send('carol', fixtures.carolsOwn.id, '整理三點', { conversation: 'new' });
  const own = [['the secret of the server', serverSecret]] as const;
  const forAgent = (text: string) => mention(fixtures.team) + ' ' + text;
  const { sent, edited } = keyRefusalMessages;
  await refused(t, 'carol', (text) => post('carol', channelId, forAgent(text)), sent, own);
  await refused(t, 'carol', (body) => call('carol', api(dmApiPaths.messages(fixtures.carolsOwn.id)), { body }), sent, own);
  await refused(t, 'carol', (body) => call('carol', api(dmApiPaths.instructions(task.id)), { body }), sent, own);
  await refused(t, 'carol', (body) => call('carol', api(agentApiPaths.staffRequests), { body }), sent, own);
  await refused(t, 'carol', (text) => edit('carol', plain.id, forAgent(text)), edited, own);
});

void test('someone who cannot see the Agent, channel, message or task gets the same 404 with a key in the text as without', async () => {
  const made = await call('alice', '/channels', { name: unique('private'), visibility: 'private', member_ids: [people.carol.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const channelId = channelRecord.parse(made.json).id;
  const message = await posted(channelId, '大家早');
  const { task } = await send('carol', fixtures.carolsOwn.id, '整理三點', { conversation: 'new' });
  const forAgent = (text: string) => mention(fixtures.team) + ' ' + text;
  const attempts: readonly (readonly [string, Send])[] = [
    ['Agent', (body) => call('hank', api(dmApiPaths.messages(fixtures.carolsOwn.id)), { body })],
    ['channel', (text) => post('hank', channelId, forAgent(text))],
    ['message', (text) => edit('hank', message.id, forAgent(text))],
    ['task', (body) => call('hank', api(dmApiPaths.instructions(task.id)), { body })],
  ];
  for (const [name, attempt] of attempts) {
    const without = await attempt(ordinary);
    assert.equal(without.status, 404, name);
    assert.deepEqual(await attempt('部署用 ' + keys[0][1]), without, name);
  }
});

// ---- Schedules, dispatch cards and the note on a parent work item ----

const cron = { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } as const;
const schedule = (who: Who, words: { title?: string; instructions?: string }) => call(who, '/schedules',
  { agent_id: fixtures.carolsOwn.id, title: '週報', instructions: '整理本週進度', trigger: cron, ...words });
async function scheduled() {
  const made = await schedule('carol', {});
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return scheduleRecord.parse(made.json).id;
}
const reschedule = (who: Who, id: string, body: object) => call(who, '/schedules/' + id, body, 'PATCH');
const scheduleNow = async (id: string) => (await sql<{ title: string; instructions: string; enabled: boolean; cron: string }>`
  select title, instructions, enabled, trigger->>'cron' as cron from schedules
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];

async function workItem(owner: Who) {
  const id = 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
    values (${id}, ${tenantId}, '整理名單', '', ${people[owner].id}, 'open', ${people[owner].id}, 'internal')`.execute(admin);
  return id;
}
/** A card that Bob gave Frank, who has not accepted it yet. */
async function card() {
  const id = 'dsp_' + randomUUID();
  const item = await workItem('bob');
  const [bob, frank] = [people.bob.id, people.frank.id];
  await withSession(db, { tenantId, userId: bob }, (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id,
      dispatcher_kind, dispatcher_id, assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status,
      handler_ids, auto)
    values (${id}, ${tenantId}, ${item}, 'user', ${bob}, 'user', ${frank}, ${bob}, 'internal', '請幫忙整理', '一份名單', 'pending',
      ${sql`array[${'user:' + frank}]`}, false)`.execute(tx));
  return id;
}
const cardNow = async (id: string) => (await sql<{ status: string; version: number }>`select status, version from dispatch_cards
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
/** A step on the card, at the version it has now. */
const onCard = async (who: Who, id: string, step: string, body: object = {}) =>
  call(who, '/dispatch-cards/' + id + '/' + step, { expected_version: (await cardNow(id)).version, ...body });
async function done(step: ReturnType<typeof call>) {
  const got = await step;
  assert.ok(got.status === 200 || got.status === 201, JSON.stringify(got));
  return dispatchCardRecord.parse(got.json);
}
/** Refused on a card, which stays as it was. */
async function refusedOnCard(t: TestContext, who: Who, id: string, attempt: Send, message: string = keyRefusalMessages.sent) {
  const before = await cardNow(id);
  await refused(t, who, attempt, message);
  assert.deepEqual(await cardNow(id), before);
}
const transferTo = (reason: string) => ({ to: { kind: 'user', id: people.alice.id }, reason });

/** A parent work item, Bob's unless given, with its rollup; `note`: what he wrote in it. Inner and core members write it. */
async function rollup(note: string | null = null, item?: string) {
  const parent = item ?? await workItem('bob');
  await sql`insert into dispatch_rollups (id, tenant_id, parent_work_item_id, note, note_by_kind, note_by_id)
    values (${'drl_' + randomUUID()}, ${tenantId}, ${parent}, ${note}, ${note === null ? null : 'user'},
      ${note === null ? null : people.bob.id})`.execute(admin);
  return parent;
}
const writeNote = (who: Who, parent: string, note: string | null) =>
  call(who, '/work-items/' + parent + '/rollup/note', { expected_version: 1, note }, 'PUT');
const noteNow = async (parent: string) => (await sql<{ note: string | null; version: number }>`select note, version
  from dispatch_rollups where tenant_id = ${tenantId} and parent_work_item_id = ${parent}`.execute(admin)).rows[0];

void test('a new schedule with a key in its title or instructions is refused before anything is stored; an ordinary one is made', async (t) => {
  await refused(t, 'carol', (title) => schedule('carol', { title }), keyRefusalMessages.schedule);
  await refused(t, 'carol', (instructions) => schedule('carol', { instructions }), keyRefusalMessages.schedule);
  const made = await schedule('carol', { title: ordinary, instructions: ordinary });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const { title, instructions } = scheduleRecord.parse(made.json);
  assert.deepEqual([title, instructions], [ordinary, ordinary]);
});

void test('a change that puts a key in a schedule is refused and leaves the schedule as it was; an ordinary one is saved', async (t) => {
  const id = await scheduled();
  const before = await scheduleNow(id);
  await refused(t, 'carol', (title) => reschedule('carol', id, { title }), keyRefusalMessages.schedule);
  await refused(t, 'carol', (instructions) => reschedule('carol', id, { instructions, enabled: false }), keyRefusalMessages.schedule);
  assert.deepEqual(await scheduleNow(id), before);
  const saved = await reschedule('carol', id, { title: ordinary, instructions: ordinary });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(await scheduleNow(id), { ...before, title: ordinary, instructions: ordinary });
});

void test('a schedule whose stored words hold a key can be moved to another time and turned off, its words sent along or not', async () => {
  const id = await scheduled();
  const words = { title: '部署用 ' + keys[0][1], instructions: '部署用 ' + keys[2][1] };
  await sql`update schedules set title = ${words.title}, instructions = ${words.instructions}
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  const steps = [
    ['another time', { trigger: { ...cron, cron: '0 10 * * 1' } }, { enabled: true, cron: '0 10 * * 1' }],
    ['another time, with the words', { ...words, trigger: { ...cron, cron: '0 11 * * 1' } }, { enabled: true, cron: '0 11 * * 1' }],
    ['off', { enabled: false }, { enabled: false, cron: '0 11 * * 1' }],
  ] as const;
  for (const [name, change, after] of steps) {
    const saved = await reschedule('carol', id, change);
    // The status only: the answer holds the stored words.
    assert.equal(saved.status, 200, name);
    assert.deepEqual(await scheduleNow(id), { ...words, ...after }, name);
  }
});

void test('a reason on a card with a key in it is refused and leaves the card as it was; an ordinary one goes through', async (t) => {
  const [returned, transferred] = [await card(), await card()];
  await refusedOnCard(t, 'frank', returned, (reason) => onCard('frank', returned, 'return', { return_code: 'other', reason }));
  await refusedOnCard(t, 'frank', transferred, (reason) => onCard('frank', transferred, 'transfer-requests', transferTo(reason)));
  assert.equal((await done(onCard('frank', returned, 'return', { return_code: 'other', reason: ordinary }))).status, 'returned');
  assert.equal((await done(onCard('frank', transferred, 'transfer-requests', transferTo(ordinary)))).status, 'transfer_pending');
});

void test('a note on a card with a key in it is refused and leaves the card as it was; an ordinary one goes through', async (t) => {
  const asked = await card();
  const request = (await done(onCard('frank', asked, 'transfer-requests', transferTo('請下一位接手')))).pending_transfer?.id;
  assert.ok(request);
  const decline = (note: string) => onCard('bob', asked, 'transfer-requests/' + request + '/decide', { approve: false, note });
  await refusedOnCard(t, 'bob', asked, decline);
  assert.equal((await done(decline(ordinary))).status, 'pending');
  const handedIn = await card();
  await done(onCard('frank', handedIn, 'accept'));
  await done(onCard('frank', handedIn, 'submit', { summary: '名單好了' }));
  const sendBack = (note: string) => onCard('bob', handedIn, 'review', { accept: false, note });
  await refusedOnCard(t, 'bob', handedIn, sendBack);
  assert.equal((await done(sendBack(ordinary))).status, 'in_progress');
});

void test('work handed in with a key in its summary is refused and leaves the card as it was; an ordinary summary goes through', async (t) => {
  const id = await card();
  await done(onCard('frank', id, 'accept'));
  await refusedOnCard(t, 'frank', id, (summary) => onCard('frank', id, 'submit', { summary }));
  assert.equal((await done(onCard('frank', id, 'submit', { summary: ordinary }))).status, 'submitted');
});

void test('stopping a card with a key in the reason is refused and says the card has not stopped; an ordinary reason stops it', async (t) => {
  const id = await card();
  await refusedOnCard(t, 'bob', id, (reason) => onCard('bob', id, 'cancel', { reason }), keyRefusalMessages.cardStop);
  assert.equal((await cardNow(id)).status, 'pending');
  assert.equal((await done(onCard('bob', id, 'cancel', { reason: ordinary }))).status, 'stopped');
});

void test('a note on a parent work item with a key in it is refused and changes nothing; an ordinary one is saved', async (t) => {
  const parent = await rollup();
  await refused(t, 'bob', (note) => writeNote('bob', parent, note), keyRefusalMessages.edited);
  assert.deepEqual(await noteNow(parent), { note: null, version: 1 });
  const saved = await writeNote('bob', parent, ordinary);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(dispatchRollup.parse(saved.json).note, ordinary);
});

void test('a stored note with a key in it can be cleared', async () => {
  const parent = await rollup('部署用 ' + keys[0][1]);
  const cleared = await writeNote('bob', parent, null);
  assert.equal(cleared.status, 200);
  assert.equal((await noteNow(parent)).note, null);
});

void test('someone who cannot see the schedule, card or parent work item gets the same 404 with a key in the text as without', async () => {
  const [scheduleId, cardId, parent] = [await scheduled(), await card(), await rollup()];
  const attempts: readonly (readonly [string, Send])[] = [
    ['Agent of a new schedule', (instructions) => schedule('hank', { instructions })],
    ['schedule', (instructions) => reschedule('hank', scheduleId, { instructions })],
    ['card', (reason) => onCard('hank', cardId, 'return', { return_code: 'other', reason })],
    ['card to stop', (reason) => onCard('hank', cardId, 'cancel', { reason })],
    ['parent work item', (note) => writeNote('hank', parent, note)],
  ];
  for (const [name, attempt] of attempts) {
    const without = await attempt(ordinary);
    assert.equal(without.status, 404, name);
    assert.deepEqual(await attempt('部署用 ' + keys[0][1]), without, name);
  }
});

void test('an old version, or a person who may read but not write, gets the same answer with a key in the text as without', async () => {
  const [returned, handedIn, stopped, parent] = [await card(), await card(), await card(), await rollup()];
  await done(onCard('frank', handedIn, 'accept'));
  // Frank reads the note on the work item he was given, and only Bob, its owner, writes it.
  const given = (await sql<{ item: string }>`select work_item_id as item from dispatch_cards
    where tenant_id = ${tenantId} and id = ${await card()}`.execute(admin)).rows[0].item;
  await rollup(null, given);
  const message = await posted(await room(), '大家早');
  const old = { expected_version: 99 };
  const attempts: readonly (readonly [string, number, Send])[] = [
    ['reason on an old card', 409, (reason) => onCard('frank', returned, 'return', { return_code: 'other', reason, ...old })],
    ['summary on an old card', 409, (summary) => onCard('frank', handedIn, 'submit', { summary, ...old })],
    ['reason to stop an old card', 409, (reason) => onCard('bob', stopped, 'cancel', { reason, ...old })],
    ['old note', 409, (note) => call('bob', '/work-items/' + parent + '/rollup/note', { expected_version: 99, note }, 'PUT')],
    ["note on another's work item", 403, (note) => writeNote('frank', given, note)],
    ["another's message", 403, (text) => edit('alice', message.id, mention(fixtures.team) + ' ' + text)],
  ];
  for (const [name, status, attempt] of attempts) {
    const without = await attempt(ordinary);
    assert.equal(without.status, status, name + ': ' + JSON.stringify(without.json));
    assert.deepEqual(await attempt('部署用 ' + keys[0][1]), without, name);
  }
});

/** The steps on cards that take words: each on a card, or at a time, where the server says no whatever the words are. */
async function sameAnswerOnCards(status: number, attempts: readonly (readonly [string, string, Send])[]) {
  for (const [name, id, attempt] of attempts) {
    const before = await cardNow(id);
    const without = await attempt(ordinary);
    assert.equal(without.status, status, name + ': ' + JSON.stringify(without.json));
    assert.deepEqual(await attempt('部署用 ' + keys[0][1]), without, name);
    assert.deepEqual(await cardNow(id), before, name);
  }
}
/** Frank's request to hand the card on, which waits for Bob. */
async function requested(id: string) {
  const request = (await done(onCard('frank', id, 'transfer-requests', transferTo('請下一位接手')))).pending_transfer?.id;
  assert.ok(request);
  return 'transfer-requests/' + request;
}
async function submitted() {
  const id = await card();
  await done(onCard('frank', id, 'accept'));
  await done(onCard('frank', id, 'submit', { summary: '名單好了' }));
  return id;
}

void test("a step on a card that is another person's to take gets the same 403 with a key in the text as without", async () => {
  const [given, accepted, asked, handedIn] = [await card(), await card(), await card(), await submitted()];
  await done(onCard('frank', accepted, 'accept'));
  const request = await requested(asked);
  await sameAnswerOnCards(403, [
    ['return', given, (reason) => onCard('bob', given, 'return', { return_code: 'other', reason })],
    ['request to hand on', given, (reason) => onCard('bob', given, 'transfer-requests', transferTo(reason))],
    ['hand in', accepted, (summary) => onCard('bob', accepted, 'submit', { summary })],
    ['answer to a request', asked, (note) => onCard('frank', asked, request + '/decide', { approve: false, note })],
    ['stop', given, (reason) => onCard('frank', given, 'cancel', { reason })],
    ['send back', handedIn, (note) => onCard('frank', handedIn, 'review', { accept: false, note })],
  ]);
});

void test('a step that the card is not ready for or is past gets the same 409 with a key in the text as without', async () => {
  const [given, asked, handedIn, over] = [await card(), await card(), await submitted(), await card()];
  const request = await requested(asked);
  await done(onCard('frank', asked, request + '/withdraw'));
  await done(onCard('bob', over, 'cancel', { reason: '不用了' }));
  await sameAnswerOnCards(409, [
    ['return', handedIn, (reason) => onCard('frank', handedIn, 'return', { return_code: 'other', reason })],
    ['request to hand on', handedIn, (reason) => onCard('frank', handedIn, 'transfer-requests', transferTo(reason))],
    ['hand in', given, (summary) => onCard('frank', given, 'submit', { summary })],
    ['answer to a request', asked, (note) => onCard('bob', asked, request + '/decide', { approve: false, note })],
    ['stop', over, (reason) => onCard('bob', over, 'cancel', { reason })],
    ['send back', given, (note) => onCard('bob', given, 'review', { accept: false, note })],
  ]);
});

void test('sending work back with a key in the note is answered and recorded as not the reviewer or not handed in, when that is so', async () => {
  const [handedIn, given] = [await submitted(), await card()];
  const refusals = (id: string) => auditFor(id).filter((entry) => entry.action === 'dispatch.reviewed').map((entry) => entry.metadata);
  const sendBack = async (who: Who, id: string) =>
    (await onCard(who, id, 'review', { accept: false, note: '部署用 ' + keys[0][1] })).status;
  assert.deepEqual([await sendBack('frank', handedIn), refusals(handedIn)], [403, [{ refused: 'not_reviewer' }]]);
  assert.deepEqual([await sendBack('bob', given), refusals(given)], [409, [{ refused: 'not_submitted' }]]);
});
