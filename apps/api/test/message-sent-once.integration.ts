// One message is received once (sent-once.ts): an app that did not see the answer sends the same message again with the
// same client_key, and gets the message that is already there. Migration 241's own rules are in message-client-key.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { ClientKey } from '@brain-ripple/contracts';
import { agentApiPaths, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { attachmentRecord, dmApiPaths, dmSendResult } from '@brain-ripple/contracts/dm';
import { channelRecord, dmFileUpload, dmPersonPaths, dmRecord } from '@brain-ripple/contracts/chat';
import { skillApiPaths, skillRecord } from '@brain-ripple/contracts/skills';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { createApp } from '../src/app.ts';
import { AgentDm } from '../src/dm.ts';
import { Orchestrator } from '../src/orchestration.ts';
import {
  access, admin, agent, api, appOptions, audited, base, call, card, claim, connect, db, expectError, fixtures, orchestrator, people,
  rawBridge, recordingAudit, resolveSession, scope, send, startWorld, tenantId, unique, upload, waitUntil, type Who,
} from './dm-world.ts';
import { settled } from './fga-test.ts';

type Table = 'staff_messages' | 'messages' | 'dm_messages';
type Answer = Awaited<ReturnType<typeof call>>;
/** Where a message goes, and the table that holds it. */
interface Place { table: Table; send: (body: object) => Promise<Answer> }

const to = (who: Who, table: Table, path: string): Place => ({ table, send: (body) => call(who, path, body) });
const toAgent = (who: Who, agentId: string) => to(who, 'staff_messages', api(dmApiPaths.messages(agentId)));
const toStaff = (who: Who) => to(who, 'staff_messages', api(agentApiPaths.staffRequests));
const toChannel = (who: Who, channelId: string) => to(who, 'messages', '/channels/' + channelId + '/messages');
const toPerson = (who: Who, dmId: string) => to(who, 'dm_messages', api(dmPersonPaths.messages(dmId)));
const mention = (target: { name: string; id: string }) => '@[' + target.name + '](' + target.id + ')';

const rowsWith = async (table: Table, key: string) => (await sql<{ id: string; stored: object }>`select m.id, to_jsonb(m) as stored
  from ${sql.table(table)} m where m.tenant_id = ${tenantId} and m.client_key = ${key} order by m.seq`.execute(admin)).rows;

/** Which message an answer is about, and the tasks it names. */
function ids({ json }: Answer) {
  const { id, message, tasks } = json as { id?: string; message?: { id: string }; tasks?: { id: string }[] };
  return { message: id ?? message?.id, tasks: tasks?.map((item) => item.id) };
}

/** The first time a key is used: the message is stored. */
async function first(place: Place, body: object, key: string = randomUUID()) {
  const answer = await place.send({ ...body, client_key: key });
  assert.equal(answer.status, 201, JSON.stringify(answer.json));
  return { key, answer };
}

/** Sent again with the same key: the message that is already there, and nothing new. */
async function receivedBefore(place: Place, body: object, sent: { key: string; answer: Answer }) {
  const again = await place.send({ ...body, client_key: sent.key });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual(ids(again), ids(sent.answer));
  assert.equal((await rowsWith(place.table, sent.key)).length, 1);
  return again;
}

// The whole answer: it says nothing of what was stored, nor the key.
const sentDifferently: Answer = { status: 409, json: { error: {
  code: 'SENT_DIFFERENTLY', message: '這則訊息之前可能已經送到，系統無法確認是不是同一則，這次沒有再送。請先看對話裡有沒有；確定要再送一次，再按送出。', retryable: false,
} } };

/** `other` with the key of `body` is refused and changes nothing; `body` itself is still the same message. */
async function refusedAsDifferent(place: Place, body: object, other: object) {
  const sent = await first(place, body);
  await receivedBefore(place, body, sent);
  const stored = await rowsWith(place.table, sent.key);
  assert.deepEqual(await place.send({ ...other, client_key: sent.key }), sentDifferently);
  assert.deepEqual(await rowsWith(place.table, sent.key), stored);
}

type AdminTx = Parameters<Parameters<ReturnType<typeof admin.transaction>['execute']>[0]>[0];

/** Resolves once `count` backends wait behind the locks of `tx`, directly or behind one that does. */
async function waitingBehind(tx: AdminTx, count: number) {
  const holder = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows.at(0)?.pid;
  assert.ok(holder);
  await waitUntil(async () => {
    const { rows } = await sql<{ pid: number }>`with recursive waiting as materialized (
        select pid, pg_blocking_pids(pid) as blockers from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      ), behind as (
        select pid from waiting where ${holder}::int = any(blockers)
        union
        select w.pid from waiting w join behind b on b.pid = any(w.blockers)
      ) select pid from behind`.execute(admin);
    return rows.length >= count ? true : undefined;
  }, 10_000, String(count) + ' sends waiting');
}

/**
 * The same body twice at the same time. Nothing can be stored in the table until both are under way: a send that looked
 * for the key before the other one stored it would store it too.
 */
async function bothAtOnce(place: Place, body: object) {
  const sends: Promise<Answer>[] = [];
  await admin.transaction().execute(async (tx) => {
    await sql`lock table ${sql.table(place.table)} in share mode`.execute(tx);
    sends.push(place.send(body), place.send(body));
    await waitingBehind(tx, 2);
  });
  const [one, other] = await Promise.all(sends);
  assert.deepEqual([one.status, other.status].sort(), [200, 201], JSON.stringify([one.json, other.json]));
  assert.deepEqual(ids(one), ids(other));
}

/** An internal channel of Alice's: Carol, as an outer person, may not make one. */
async function room(members: Who[]) {
  const { status, json } = await call('alice', '/channels',
    { name: unique('once'), visibility: 'public', member_ids: members.map((member) => people[member].id) });
  assert.equal(status, 201, JSON.stringify(json));
  const { id } = channelRecord.parse(json);
  await sql`update channels set data_level = 'internal' where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  await settled(admin, tenantId);
  return id;
}
async function conversation(who: Who, other: Who) {
  const { status, json } = await call(who, '/dms', { user_id: people[other].id });
  assert.ok(status === 200 || status === 201, JSON.stringify(json));
  return dmRecord.parse(json).id;
}
/** A file in a channel or a DM (`home` is its API path), not sent yet. */
async function fileIn(who: Who, home: string) {
  const form = new FormData();
  form.set('file', new File(['假資料 ' + randomUUID()], 'note.txt', { type: 'text/plain' }));
  const response = await fetch('http://' + base + '/api' + home + '/files',
    { method: 'POST', headers: { cookie: 'dm_user=' + people[who].id }, body: form });
  const json: unknown = await response.json();
  assert.equal(response.status, 201, JSON.stringify(json));
  const file = dmFileUpload.parse(json);
  assert.ok(file.status === 'ready', JSON.stringify(json));
  return file.id;
}
async function attachment(who: Who, agentId: string) {
  const { status, json } = await upload(who, agentId, 'note.txt', 'text/plain', Buffer.from('假資料 ' + randomUUID()));
  assert.equal(status, 201, JSON.stringify(json));
  return attachmentRecord.parse(json).id;
}
async function workItem() {
  const id = 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level, updated_at)
    values (${id}, ${tenantId}, '整理名單', '假資料', ${people.alice.id}, 'in_progress', ${people.alice.id}, 'internal', now())`
    .execute(admin);
  return id;
}
const ref = (id: string) => ({ type: 'work', id });
const ended = async (who: Who, taskId: string) => {
  assert.equal((await call(who, '/tasks/' + taskId + '/cancel', {})).status, 200);
};
async function lockOut(who: Who, agentId: string) {
  const { status, json } = await call('alice', '/agents/' + agentId, { excluded: [{ subject: 'user', user_id: people[who].id }] }, 'PATCH');
  assert.equal(status, 200, JSON.stringify(json));
  await settled(admin, tenantId);
}

const shared = {} as { channel: string; otherChannel: string; cloud: { id: string; name: string }; cloudHome: string };
before(async () => {
  await startWorld();
  shared.channel = await room(['carol', 'erin', 'hank']);
  shared.otherChannel = await room(['carol', 'erin']);
  shared.cloudHome = await room([]);
  const made = await call('alice', '/agents', {
    kind: 'team', name: unique('雲端').slice(0, 60), system_prompt: '假資料。', runtime: 'cloud', model: { engine: 'claude', model: '' },
    scope, capability: card, home_channel_id: shared.cloudHome, position: 'outer',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  shared.cloud = agentDetail.parse(made.json);
  await settled(admin, tenantId);
});

// ---- The same message again ---------------------------------------------------------------------------------

void test('a message to an Agent sent again is the one already received', async () => {
  const mine = await agent('carol', 'personal');
  const place = toAgent('carol', mine.id);
  const body = { body: '整理會議紀錄', attachment_ids: [await attachment('carol', mine.id)] };
  const sent = await first(place, body);
  const again = await receivedBefore(place, body, sent);
  assert.deepEqual(dmSendResult.parse(again.json).message, dmSendResult.parse(sent.answer.json).message);
  const tasks = await sql`select id from agent_tasks where tenant_id = ${tenantId} and agent_id = ${mine.id}`.execute(admin);
  assert.equal(tasks.rows.length, 1);
});

void test('a request to the 幕僚 sent again is the one already received, with its tasks', async () => {
  const body = { body: mention(fixtures.team) + ' 整理會議紀錄', action_level: 'A0', data_level: 'internal' };
  const sent = await first(toStaff('carol'), body);
  const before = staffRequestResult.parse(sent.answer.json);
  assert.equal(before.tasks.length, 1);
  const again = staffRequestResult.parse((await receivedBefore(toStaff('carol'), body, sent)).json);
  assert.deepEqual(again.message, before.message);
  assert.equal(again.task?.id, before.task?.id);
  const tasks = await sql`select id from agent_tasks where tenant_id = ${tenantId} and request_id = ${before.message.request_id}`.execute(admin);
  assert.equal(tasks.rows.length, 1);
});

void test('a channel message sent again is the one already received, also once the channel is archived', async () => {
  const channel = await room(['carol']);
  const place = toChannel('carol', channel);
  const body = { topic: '進度', body: '今天完成了', file_ids: [await fileIn('carol', '/channels/' + channel)], refs: [ref(await workItem())] };
  const sent = await first(place, body);
  assert.deepEqual((await receivedBefore(place, body, sent)).json, sent.answer.json);
  await sql`update channels set archived = true where tenant_id = ${tenantId} and id = ${channel}`.execute(admin);
  await receivedBefore(place, body, sent);
  await expectError(place.send({ ...body, file_ids: [], client_key: randomUUID() }), 409);
});

void test('a direct message sent again is the one already received', async () => {
  const dm = await conversation('carol', 'erin');
  const place = toPerson('carol', dm);
  const body = { body: '明天幾點？', file_ids: [await fileIn('carol', '/dms/' + dm)], refs: [ref(await workItem())] };
  const sent = await first(place, body);
  assert.deepEqual((await receivedBefore(place, body, sent)).json, sent.answer.json);
});

void test('two sends at the same time leave one message to an Agent', async () => {
  const mine = await agent('carol', 'personal');
  const key = randomUUID();
  await bothAtOnce(toAgent('carol', mine.id), { body: '整理', attachment_ids: [await attachment('carol', mine.id)], client_key: key });
  assert.equal((await rowsWith('staff_messages', key)).length, 1);
});

void test('two sends at the same time leave one request to the 幕僚', async () => {
  const key = randomUUID();
  await bothAtOnce(toStaff('carol'), { body: mention(fixtures.team) + ' 整理', client_key: key });
  assert.equal((await rowsWith('staff_messages', key)).length, 1);
});

void test('two sends at the same time leave one channel message', async () => {
  const key = randomUUID();
  await bothAtOnce(toChannel('carol', shared.channel), { topic: '進度', body: '完成了', client_key: key });
  assert.equal((await rowsWith('messages', key)).length, 1);
});

void test('two sends at the same time leave one direct message', async () => {
  const key = randomUUID();
  await bothAtOnce(toPerson('carol', await conversation('carol', 'erin')), { body: '收到', client_key: key });
  assert.equal((await rowsWith('dm_messages', key)).length, 1);
});

void test('a key in capital letters is the same key', async () => {
  const key = 'a' + randomUUID().slice(1);
  assert.equal(ClientKey.parse(key.toUpperCase()), key);
  const place = toChannel('carol', shared.channel);
  const body = { topic: '進度', body: '大寫' };
  const sent = await first(place, body, key);
  const again = await place.send({ ...body, client_key: key.toUpperCase() });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual(ids(again), ids(sent.answer));
});

// ---- The same key, not the same message: an Agent --------------------------------------------------------------

void test('to an Agent: the same key with other text is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await refusedAsDifferent(place, { body: '整理會議紀錄' }, { body: '刪掉會議紀錄' });
});

void test('to an Agent: the same key with another file is refused', async () => {
  const mine = await agent('carol', 'personal');
  const [one, other] = [await attachment('carol', mine.id), await attachment('carol', mine.id)];
  await refusedAsDifferent(toAgent('carol', mine.id), { body: '整理', attachment_ids: [one] }, { body: '整理', attachment_ids: [other] });
});

void test('to an Agent: the same key with another action level is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await refusedAsDifferent(place, { body: '整理', advanced: { action_level: 'A0' } }, { body: '整理', advanced: { action_level: 'A1' } });
});

void test('to an Agent: the same key without the action level that was chosen is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await refusedAsDifferent(place, { body: '整理', advanced: { action_level: 'A0' } }, { body: '整理' });
});

void test('to an Agent: the same key with another data level is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await refusedAsDifferent(place, { body: '整理' }, { body: '整理', advanced: { data_level: 'public' } });
});

void test('to an Agent: the same key without the data level that was chosen is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await refusedAsDifferent(place, { body: '整理', advanced: { data_level: 'public' } }, { body: '整理' });
});

void test('to an Agent: the same key without the skill is refused', async () => {
  const mine = await agent('carol', 'personal');
  const made = await call('carol', api(skillApiPaths.list),
    { skill_md: '---\nname: ' + unique('重點') + '\ndescription: 測試用技能\n---\n\n用條列整理會議重點。\n' });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const skill = skillRecord.parse(made.json).id;
  assert.equal((await call('carol', api(skillApiPaths.install(skill)), { agent_ids: [mine.id] }, 'PUT')).status, 200);
  await refusedAsDifferent(toAgent('carol', mine.id), { body: '整理', skill_id: skill }, { body: '整理' });
});

void test('to an Agent: the same key with another background is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  const about = (topic: string) => ({ body: '整理', advanced: { data_level: 'internal', context: { channel_id: shared.channel, topic } } });
  await refusedAsDifferent(place, about('進度'), about('預算'));
});

void test('to an Agent: the same key for a new conversation is refused', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await refusedAsDifferent(place, { body: '整理' }, { body: '整理', conversation: 'new' });
});

/** Alice's (up to secret) Agent, and a way to make a task of hers have read confidential documents. */
const readConfidential = (taskId: string) => sql`update agent_tasks set kb_level = 'confidential' where id = ${taskId}`.execute(admin);

void test('to an Agent: an automatic data level counts what the conversation held before the message', async () => {
  const mine = await agent('alice', 'personal');
  await readConfidential((await send('alice', mine.id, '看機密文件')).task.id);
  const sent = await first(toAgent('alice', mine.id), { body: '再整理一次' });
  assert.equal(dmSendResult.parse(sent.answer.json).task.handoff.data_level, 'confidential');
  await receivedBefore(toAgent('alice', mine.id), { body: '再整理一次' }, sent);
});

void test('to an Agent: an automatic data level does not count what came after the message', async () => {
  const mine = await agent('alice', 'personal');
  const sent = await first(toAgent('alice', mine.id), { body: '整理' });
  assert.equal(dmSendResult.parse(sent.answer.json).task.handoff.data_level, 'internal');
  await readConfidential((await send('alice', mine.id, '看機密文件')).task.id);
  await receivedBefore(toAgent('alice', mine.id), { body: '整理' }, sent);
});

// ---- The same key, not the same message: the 幕僚 ---------------------------------------------------------------

void test('to the 幕僚: the same key with other text is refused', async () => {
  await refusedAsDifferent(toStaff('carol'), { body: mention(fixtures.team) + ' 整理' }, { body: mention(fixtures.team) + ' 刪除' });
});

void test('to the 幕僚: the same key with another action level is refused', async () => {
  const body = mention(fixtures.team) + ' 整理';
  await refusedAsDifferent(toStaff('carol'), { body, action_level: 'A0' }, { body });
});

void test('to the 幕僚: the same key with another data level is refused', async () => {
  const body = mention(fixtures.team) + ' 整理';
  await refusedAsDifferent(toStaff('carol'), { body, data_level: 'public' }, { body });
});

void test('to the 幕僚: the same key with another background is refused', async () => {
  const about = (topic: string) => ({
    body: mention(fixtures.team) + ' 整理', data_level: 'internal', context: { channel_id: shared.channel, topic },
  });
  await refusedAsDifferent(toStaff('carol'), about('進度'), about('預算'));
});

void test('to the 幕僚: a request with a level that started no task cannot be told apart, so it is refused', async () => {
  const body = { body: 'zzzz', action_level: 'A1' };
  const sent = await first(toStaff('carol'), body);
  assert.deepEqual(staffRequestResult.parse(sent.answer.json).tasks, []);
  assert.deepEqual(await toStaff('carol').send({ ...body, client_key: sent.key }), sentDifferently);
});

void test('to the 幕僚: once the Agent may not be used any more, the same request is refused', async () => {
  const team = await agent('alice', 'team', [], 'outer');
  const body = { body: mention(team) + ' 整理', action_level: 'A0', data_level: 'internal' };
  const sent = await first(toStaff('hank'), body);
  assert.equal(staffRequestResult.parse(sent.answer.json).tasks.length, 1);
  await receivedBefore(toStaff('hank'), body, sent);
  await lockOut('hank', team.id);
  assert.deepEqual(await toStaff('hank').send({ ...body, client_key: sent.key }), sentDifferently);
});

/** The 幕僚 that asks an AI for a plan first. Nobody here has a Bridge, so every plan falls back to the rules. */
const planning = createApp(db, resolveSession, recordingAudit, { ...appOptions,
  orchestrator: new Orchestrator(db, recordingAudit, access, { staffAiPlan: true, log: () => undefined }) });
const toPlanning = (who: Who): Place => ({ table: 'staff_messages', send: async (body) => {
  const response = await planning.request(agentApiPaths.staffRequests, { method: 'POST',
    headers: { cookie: 'dm_user=' + people[who].id, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json() as unknown };
} });
/** A request that started no task, and a plan that says what it was sent with. */
async function planned(who: Who) {
  await agent(who, 'personal');
  const body = { body: 'zzzz', action_level: 'A1', data_level: 'public' };
  const sent = await first(toPlanning(who), body);
  const { message, tasks } = staffRequestResult.parse(sent.answer.json);
  assert.deepEqual(tasks, []);
  const plans = await sql`select id from staff_plans where tenant_id = ${tenantId} and request_id = ${message.request_id}`.execute(admin);
  assert.equal(plans.rows.length, 1);
  return { body, sent };
}

void test('to the 幕僚: a planned request sent again is told by its plan', async () => {
  const { body, sent } = await planned('hank');
  await receivedBefore(toPlanning('hank'), body, sent);
});

void test('to the 幕僚: the same key with other levels or background than its plan is refused', async () => {
  const { body, sent } = await planned('ivan');
  for (const other of [{ action_level: 'A0' }, { data_level: 'internal' }, { context: { channel_id: shared.channel } }]) {
    assert.deepEqual(await toPlanning('ivan').send({ ...body, ...other, client_key: sent.key }), sentDifferently, JSON.stringify(other));
  }
});

// ---- The same key, not the same message: channels and direct messages ------------------------------------------------

void test('in a channel: the same key with another topic is refused', async () => {
  await refusedAsDifferent(toChannel('carol', shared.channel), { topic: '進度', body: '完成了' }, { topic: '預算', body: '完成了' });
});

void test('in a channel: the same key with other text is refused', async () => {
  await refusedAsDifferent(toChannel('carol', shared.channel), { topic: '進度', body: '完成了' }, { topic: '進度', body: '還沒完成' });
});

void test('in a channel: the same key with another file is refused', async () => {
  const [one, other] = [await fileIn('carol', '/channels/' + shared.channel), await fileIn('carol', '/channels/' + shared.channel)];
  const body = { topic: '進度', body: '附件' };
  await refusedAsDifferent(toChannel('carol', shared.channel), { ...body, file_ids: [one] }, { ...body, file_ids: [other] });
});

void test('in a channel: the same key with another reference is refused', async () => {
  const [one, other] = [await workItem(), await workItem()];
  const body = { topic: '進度', body: '看這件' };
  await refusedAsDifferent(toChannel('carol', shared.channel), { ...body, refs: [ref(one)] }, { ...body, refs: [ref(other)] });
});

void test('to a person: the same key with other text is refused', async () => {
  await refusedAsDifferent(toPerson('carol', await conversation('carol', 'erin')), { body: '三點' }, { body: '四點' });
});

void test('to a person: the same key with another file is refused', async () => {
  const dm = await conversation('carol', 'erin');
  const [one, other] = [await fileIn('carol', '/dms/' + dm), await fileIn('carol', '/dms/' + dm)];
  await refusedAsDifferent(toPerson('carol', dm), { body: '附件', file_ids: [one] }, { body: '附件', file_ids: [other] });
});

void test('to a person: the same key with another reference is refused', async () => {
  const [one, other] = [await workItem(), await workItem()];
  await refusedAsDifferent(toPerson('carol', await conversation('carol', 'erin')),
    { body: '看這件', refs: [ref(one)] }, { body: '看這件', refs: [ref(other)] });
});

void test('a channel message that was edited since is still the one already received', async () => {
  const place = toChannel('carol', shared.channel);
  const sent = await first(place, { topic: '進度', body: '完成ㄌ' });
  const edited = await call('carol', '/messages/' + String(ids(sent.answer).message), { body: '完成了' }, 'PATCH');
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  await receivedBefore(place, { topic: '進度', body: '完成ㄌ' }, sent);
});

void test('a direct message that was deleted since is still the one already received', async () => {
  const place = toPerson('carol', await conversation('carol', 'erin'));
  const sent = await first(place, { body: '打錯了' });
  const deleted = await call('carol', '/dm-messages/' + String(ids(sent.answer).message), undefined, 'DELETE');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  await receivedBefore(place, { body: '打錯了' }, sent);
});

// ---- The same key somewhere else is another message -------------------------------------------------------------

void test('the same key may be used for another Agent', async () => {
  const { key } = await first(toAgent('carol', (await agent('carol', 'personal')).id), { body: '整理' });
  await first(toAgent('carol', (await agent('carol', 'personal')).id), { body: '整理' }, key);
});

void test('the same key may be used for an Agent and then for the 幕僚', async () => {
  const body = mention(fixtures.team) + ' 整理';
  const { key } = await first(toAgent('carol', fixtures.team.id), { body });
  await first(toStaff('carol'), { body }, key);
});

void test('the same key may be used in another channel', async () => {
  const body = { topic: '進度', body: '完成了' };
  const { key } = await first(toChannel('carol', shared.channel), body);
  await first(toChannel('carol', shared.otherChannel), body, key);
});

void test('the same key may be used for another person', async () => {
  const { key } = await first(toPerson('carol', await conversation('carol', 'erin')), { body: '三點' });
  await first(toPerson('carol', await conversation('carol', 'hank')), { body: '三點' }, key);
});

void test('the same key from someone else in the channel is their own message', async () => {
  const body = { topic: '進度', body: '完成了' };
  const { key } = await first(toChannel('carol', shared.channel), body);
  await first(toChannel('erin', shared.channel), body, key);
});

void test('the same key from the other person in a direct conversation is their own message', async () => {
  const dm = await conversation('carol', 'erin');
  const { key } = await first(toPerson('carol', dm), { body: '好' });
  await first(toPerson('erin', dm), { body: '好' }, key);
});

// ---- May the caller still write here: asked before the key is looked up ------------------------------------------------

void test('someone who may not use the Agent any more gets 404, not the message they sent', async () => {
  const team = await agent('alice', 'team', [], 'outer');
  const body = { body: '整理', advanced: { data_level: 'internal' } };
  const sent = await first(toAgent('erin', team.id), body);
  await receivedBefore(toAgent('erin', team.id), body, sent);
  await lockOut('erin', team.id);
  await expectError(toAgent('erin', team.id).send({ ...body, client_key: sent.key }), 404);
});

void test('someone who is not in the channel any more gets 403, not the message they sent', async () => {
  const channel = await room(['ivan']);
  const body = { topic: '進度', body: '完成了' };
  const sent = await first(toChannel('ivan', channel), body);
  assert.equal((await call('alice', '/channels/' + channel + '/members/' + people.ivan.id, undefined, 'DELETE')).status, 204);
  await expectError(toChannel('ivan', channel).send({ ...body, client_key: sent.key }), 403);
});

// Judy is used by no other test: she is gone after this one.
void test('once the other person has left, a direct message sent again is refused as any other', async () => {
  const place = toPerson('carol', await conversation('carol', 'judy'));
  const sent = await first(place, { body: '再見' });
  assert.equal((await call('alice', '/members/' + people.judy.id, undefined, 'DELETE')).status, 204);
  const refused = await place.send({ body: '再見', client_key: sent.key });
  assert.equal(refused.status, 409);
  assert.equal((refused.json as { error: { code: string } }).error.code, 'DM_PEER_LEFT');
});

/** `place` takes a message about a work item; then its author may not read that item any more. */
async function refOutOfReach(place: Place, body: object) {
  const item = await workItem();
  const withRef = { ...body, refs: [ref(item)] };
  const sent = await first(place, withRef);
  await sql`update work_items set data_level = 'confidential' where tenant_id = ${tenantId} and id = ${item}`.execute(admin);
  await expectError(place.send({ ...withRef, client_key: randomUUID() }), 404);
  await receivedBefore(place, withRef, sent);
}

void test('a channel message is the one already received when its author cannot read the reference any more', async () => {
  await refOutOfReach(toChannel('carol', shared.channel), { topic: '進度', body: '看這件' });
});

void test('a direct message is the one already received when its author cannot read the reference any more', async () => {
  await refOutOfReach(toPerson('carol', await conversation('carol', 'erin')), { body: '看這件' });
});

// ---- 「重試」: another attempt at a task --------------------------------------------------------------------------

/** One more attempt at `taskId`; its message is stored as attempt `number` of `first`. */
async function attempt(place: Place, body: object, taskId: string, firstTask: string, number: number) {
  const answer = await place.send({ ...body, retry_of: taskId });
  assert.equal(answer.status, 201, JSON.stringify(answer.json));
  const sent = dmSendResult.parse(answer.json);
  assert.deepEqual((await rowsWith('staff_messages', 'retry:' + firstTask + ':' + String(number))).map((row) => row.id), [sent.message.id]);
  return sent;
}
/** The attempt that has not ended is the answer to another 「重試」. */
async function stillThere(place: Place, body: object, taskId: string, attempted: { message: { id: string }; task: { id: string } }) {
  const answer = await place.send({ ...body, retry_of: taskId });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.deepEqual(ids(answer), { message: attempted.message.id, tasks: [attempted.task.id] });
}

void test('a retry of a task that has not ended is that task', async () => {
  const mine = await agent('carol', 'personal');
  const sent = await send('carol', mine.id, '整理', { client_key: randomUUID() });
  await stillThere(toAgent('carol', mine.id), { body: '整理' }, sent.task.id, sent);
});

void test('a retry that says something else while the task has not ended is refused', async () => {
  const mine = await agent('carol', 'personal');
  const sent = await send('carol', mine.id, '整理');
  assert.deepEqual(await toAgent('carol', mine.id).send({ body: '刪除', retry_of: sent.task.id }), sentDifferently);
});

void test('a retry of a task that ended is one more attempt, and only one', async () => {
  const mine = await agent('carol', 'personal');
  const place = toAgent('carol', mine.id);
  const sent = await send('carol', mine.id, '整理');
  await ended('carol', sent.task.id);
  const second = await attempt(place, { body: '整理' }, sent.task.id, sent.task.id, 1);
  assert.notEqual(second.task.id, sent.task.id);
  await stillThere(place, { body: '整理' }, sent.task.id, second);
});

void test('a retry of an attempt counts from the first task', async () => {
  const mine = await agent('carol', 'personal');
  const place = toAgent('carol', mine.id);
  const sent = await send('carol', mine.id, '整理');
  await ended('carol', sent.task.id);
  const second = await attempt(place, { body: '整理' }, sent.task.id, sent.task.id, 1);
  await ended('carol', second.task.id);
  const third = await attempt(place, { body: '整理' }, second.task.id, sent.task.id, 2);
  await stillThere(place, { body: '整理' }, sent.task.id, third);
});

void test('the tenth attempt comes after the ninth', async () => {
  const mine = await agent('carol', 'personal');
  const place = toAgent('carol', mine.id);
  const sent = await send('carol', mine.id, '整理');
  await ended('carol', sent.task.id);
  const second = await attempt(place, { body: '整理' }, sent.task.id, sent.task.id, 1);
  await sql`update staff_messages set client_key = ${'retry:' + sent.task.id + ':9'} where id = ${second.message.id}`.execute(admin);
  await ended('carol', second.task.id);
  const tenth = await attempt(place, { body: '整理' }, sent.task.id, sent.task.id, 10);
  await ended('carol', tenth.task.id);
  await attempt(place, { body: '整理' }, sent.task.id, sent.task.id, 11);
});

void test('two retries at the same time leave one attempt', async () => {
  const mine = await agent('carol', 'personal');
  const sent = await send('carol', mine.id, '整理');
  await ended('carol', sent.task.id);
  await bothAtOnce(toAgent('carol', mine.id), { body: '整理', retry_of: sent.task.id });
  assert.equal((await rowsWith('staff_messages', 'retry:' + sent.task.id + ':1')).length, 1);
});

void test('a retry that starts a new conversation is still the attempt that has not ended', async () => {
  const mine = await agent('carol', 'personal');
  const sent = await send('carol', mine.id, '整理');
  await stillThere(toAgent('carol', mine.id), { body: '整理', conversation: 'new' }, sent.task.id, sent);
});

void test('a retry of a task of someone else is answered like one that does not exist', async () => {
  const mine = await agent('carol', 'personal');
  const theirs = await send('alice', fixtures.alicesOwn.id, '整理');
  const missing = await toAgent('carol', mine.id).send({ body: '整理', retry_of: 'tsk_' + randomUUID() });
  assert.equal(missing.status, 404);
  assert.deepEqual(await toAgent('carol', mine.id).send({ body: '整理', retry_of: theirs.task.id }), missing);
});

void test('a retry of a task with another Agent is answered like one that does not exist', async () => {
  const [mine, other] = [await agent('carol', 'personal'), await agent('carol', 'personal')];
  const sent = await send('carol', other.id, '整理');
  await expectError(toAgent('carol', mine.id).send({ body: '整理', retry_of: sent.task.id }), 404);
});

// Frank has a Bridge only here, and no other test leaves him a task.
void test('a retry is held against the message the task was asked with, not a later line about it', async () => {
  const mine = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', mine.id, '整理');
  await claim(bridge.token, sent.task.id);
  const added = await call('frank', api(dmApiPaths.instructions(sent.task.id)), { body: '也列出日期' });
  assert.equal(added.status, 202, JSON.stringify(added.json));
  await stillThere(toAgent('frank', mine.id), { body: '整理' }, sent.task.id, sent);
  await bridge.retire();
});

// ---- What an app may send ----------------------------------------------------------------------------------------

/** The body from before 「進階」, which the server still reads. */
const olderBody = { body: '整理', action_level: 'A0', data_level: 'internal' };

void test('the older body of a message to an Agent may carry a key', async () => {
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  await receivedBefore(place, olderBody, await first(place, olderBody));
});

void test('the older body of a message to an Agent may be a retry', async () => {
  const mine = await agent('carol', 'personal');
  const sent = await send('carol', mine.id, '整理', { action_level: 'A0', data_level: 'internal' });
  await stillThere(toAgent('carol', mine.id), olderBody, sent.task.id, sent);
});

void test('a key and a retry in one message are refused, in the older body too', async () => {
  const mine = await agent('carol', 'personal');
  const sent = await send('carol', mine.id, '整理');
  for (const body of [{ body: '整理' }, olderBody]) {
    await expectError(toAgent('carol', mine.id).send({ ...body, client_key: randomUUID(), retry_of: sent.task.id }), 400);
  }
});

void test('the key is in no answer, list, realtime frame or audit record', async () => {
  const live = connect('carol');
  const frames: string[] = [];
  live.socket.on('message', (data: Buffer) => { frames.push(data.toString('utf8')); });
  await live.ready;
  const from = audited.length;
  const mine = await agent('carol', 'personal');
  const dm = await conversation('carol', 'erin');
  const places = [
    { place: toAgent('carol', mine.id), body: { body: '整理' }, list: api(dmApiPaths.messages(mine.id)) },
    { place: toStaff('carol'), body: { body: mention(fixtures.team) + ' 整理' }, list: api(agentApiPaths.staffMessages) },
    { place: toChannel('carol', shared.channel), body: { topic: '進度', body: '完成了' }, list: '/channels/' + shared.channel + '/messages' },
    { place: toPerson('carol', dm), body: { body: '三點' }, list: api(dmPersonPaths.messages(dm)) },
  ];
  for (const { place, body, list } of places) {
    const sent = await first(place, body);
    const again = await receivedBefore(place, body, sent);
    const { message } = ids(sent.answer);
    assert.ok(message);
    await waitUntil(() => frames.some((frame) => frame.includes(message)) ? true : undefined, 10_000, 'the frame of ' + message);
    const listed = await call('carol', list);
    assert.ok(JSON.stringify(listed.json).includes(message), 'the list shows ' + message);
    const records = audited.slice(from);
    assert.ok(records.length > 0);
    assert.ok(!JSON.stringify([sent.answer, again, listed, frames, records]).includes(sent.key), 'the key is shown for ' + list);
  }
  live.socket.close();
});

// ---- What a second send does not do again, and what it makes good ---------------------------------------------------------

/** Stands in for the cloud runner, and says how often a task was started. */
function starts(t: TestContext) {
  const { mock } = t.mock.method(orchestrator.cloud, 'start', () => undefined);
  return (taskId: string) => mock.calls.filter((started) => (started.arguments as unknown[])[1] === taskId).length;
}
/** The one cloud task asked with this message. */
async function cloudTask(text: string) {
  const { rows } = await sql<{ id: string; status: string }>`select t.id, t.status from agent_tasks t
      join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${tenantId} and t.agent_id = ${shared.cloud.id}
      and h.body -> 'task' ->> 'instructions' like ${'%' + text + '%'}`.execute(admin);
  assert.deepEqual(rows.map((row) => row.status), ['queued']);
  return rows[0].id;
}
/** Sent once and started once; then the server is asked again, before or after the task ended. */
async function startedAgain(t: TestContext, place: Place, more: object, end: boolean) {
  const count = starts(t);
  const text = unique('雲端工作');
  const body = { body: mention(shared.cloud) + ' ' + text, ...more };
  const sent = await first(place, body);
  const taskId = await cloudTask(text);
  assert.equal(count(taskId), 1);
  if (end) await ended('alice', taskId);
  await receivedBefore(place, body, sent);
  return count(taskId) - 1;
}

void test('a cloud task of an Agent message that no run has taken is started again by the second send', async (t) => {
  assert.equal(await startedAgain(t, toAgent('alice', shared.cloud.id), {}, false), 1);
});

void test('a cloud task of a 幕僚 request that no run has taken is started again by the second send', async (t) => {
  assert.equal(await startedAgain(t, toStaff('alice'), {}, false), 1);
});

void test('a cloud task of a channel message that no run has taken is started again by the second send', async (t) => {
  assert.equal(await startedAgain(t, toChannel('alice', shared.cloudHome), { topic: '雲端' }, false), 1);
});

void test('a cloud task of an Agent message that ended is not started again', async (t) => {
  assert.equal(await startedAgain(t, toAgent('alice', shared.cloud.id), {}, true), 0);
});

void test('a cloud task of a 幕僚 request that ended is not started again', async (t) => {
  assert.equal(await startedAgain(t, toStaff('alice'), {}, true), 0);
});

void test('a cloud task of a channel message that ended is not started again', async (t) => {
  assert.equal(await startedAgain(t, toChannel('alice', shared.cloudHome), { topic: '雲端' }, true), 0);
});

void test('a new conversation that was already received does not end the grants of the conversation again', async (t) => {
  const { mock } = t.mock.method(AgentDm.prototype, 'endGrants', () => Promise.resolve());
  const place = toAgent('carol', (await agent('carol', 'personal')).id);
  const body = { body: '整理', conversation: 'new' };
  const sent = await first(place, body);
  assert.equal(mock.callCount(), 1);
  await receivedBefore(place, body, sent);
  assert.equal(mock.callCount(), 1);
});
