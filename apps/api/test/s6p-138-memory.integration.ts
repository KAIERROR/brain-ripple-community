import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { bridgePaths, eventsResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord } from '@brain-ripple/contracts/chat';
import {
  memoryApiPaths, memoryBridgeSaveResult, memoryBridgeSearchResult, memoryList, memoryRecord, memoryRefusalMessages,
  memorySearchMax,
} from '@brain-ripple/contracts/memory';
import { withSession } from '../src/db.ts';
import { AgentMemory } from '../src/memory-routes.ts';
import { readTaskRow } from '../src/orchestration.ts';
import {
  admin, agent, api, audited, base, bridgeCall, call, claim, complete, db, expectError, orchestrator, people, rawBridge,
  recordingAudit, send, serverSecret, tenantId, unique,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';

const as = (who: Who) => ({ tenantId, userId: people[who].id });
const memoryId = () => 'mem_' + randomUUID();

/** Inserts a note through the app role, as the API will (owner_id = the Agent's owner, filled by the server). */
async function note(who: Who, agentId: string, body: string, extra: { owner?: Who } = {}) {
  const id = memoryId();
  await withSession(db, as(who), (tx) => sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, written_by,
      data_level) values (${id}, ${tenantId}, ${agentId}, ${people[extra.owner ?? who].id}, ${body}, 'owner', 'internal')`
    .execute(tx));
  return id;
}
const visible = (who: Who, agentId: string) => withSession(db, as(who), async (tx) =>
  (await sql<{ id: string }>`select id from agent_memories where agent_id = ${agentId}`.execute(tx)).rows.map((r) => r.id));
const stored = async (id: string) => (await sql<{ n: string }>`select count(*) as n from agent_memories where id = ${id}`
  .execute(admin)).rows[0]?.n === '1';

void test("only the note's owner, while they own its Agent, reads or writes it; no admin or other person", async () => {
  const mine = await agent('carol', 'personal');
  const erins = await agent('erin', 'personal');
  const id = await note('carol', mine.id, unique('卡蘿的偏好：週報用表格'));
  assert.deepEqual(await visible('carol', mine.id), [id]);
  // Another member, and an admin, see nothing (no policy for them).
  assert.deepEqual(await visible('erin', mine.id), []);
  assert.deepEqual(await visible('alice', mine.id), []);
  // Nobody writes a note in someone else's name or on someone else's Agent.
  await assert.rejects(note('erin', mine.id, '冒名', { owner: 'carol' }), /row-level security/);
  await assert.rejects(note('erin', mine.id, '掛在別人的 Agent 上'), /row-level security/);
  await assert.rejects(note('carol', erins.id, '寫到別人的 Agent', { owner: 'carol' }), /row-level security/);
  // Only body, pinned, status and updated_at change; the Agent, owner, writer, level and sources do not.
  for (const column of ['agent_id', 'owner_id', 'written_by', 'data_level', 'source_task_id', 'external', 'tenant_id']) {
    await assert.rejects(withSession(db, as('carol'), (tx) =>
      sql`update agent_memories set ${sql.ref(column)} = ${sql.ref(column)} where id = ${id}`.execute(tx)),
    /permission denied/, column);
  }
  await withSession(db, as('carol'), (tx) => sql`update agent_memories set pinned = true, body = '改過', status = 'active',
    updated_at = now() where id = ${id}`.execute(tx));
  // Another person's update or delete touches no row.
  const touched = await withSession(db, as('erin'), async (tx) =>
    Number((await sql`delete from agent_memories where id = ${id}`.execute(tx)).numAffectedRows));
  assert.equal(touched, 0);
  assert.ok(await stored(id));
});

void test('when an Agent changes hands, its old notes are readable by nobody', async () => {
  const mine = await agent('carol', 'personal');
  const id = await note('carol', mine.id, unique('換主人前的記憶'));
  await sql`update agents set owner_id = ${people.erin.id} where tenant_id = ${tenantId} and id = ${mine.id}`.execute(admin);
  assert.deepEqual(await visible('carol', mine.id), [], 'the old owner no longer owns the Agent');
  assert.deepEqual(await visible('erin', mine.id), [], 'the new owner does not inherit them');
  assert.ok(await stored(id));
});

void test("a member who leaves takes their notes along; other people's stay", async () => {
  const hanks = await agent('hank', 'personal');
  const carols = await agent('carol', 'personal');
  const gone = await note('hank', hanks.id, unique('漢克的記憶'));
  const kept = await note('carol', carols.id, unique('卡蘿的記憶'));
  await sql`insert into agent_read_positions (tenant_id, user_id, agent_id, last_read_seq) values
    (${tenantId}, ${people.hank.id}, ${hanks.id}, 1), (${tenantId}, ${people.carol.id}, ${carols.id}, 1)
    on conflict do nothing`.execute(admin);
  const positions = async () => (await sql<{ agent_id: string }>`select agent_id from agent_read_positions
    where tenant_id = ${tenantId} and agent_id in (${hanks.id}, ${carols.id})`.execute(admin)).rows.map((row) => row.agent_id).sort();
  assert.deepEqual(await positions(), [hanks.id, carols.id].sort());
  assert.equal((await call('hank', workspaceApiPaths.leave.replace(/^\/api/, ''), {})).status, 204);
  assert.equal(await stored(gone), false);
  assert.ok(await stored(kept));
  assert.deepEqual(await positions(), [carols.id]);
});

const originOf = async (taskId: string) => (await sql<{ work_origin: string }>`select work_origin from agent_tasks
  where id = ${taskId}`.execute(admin)).rows[0]?.work_origin;

void test('MM-3: each way of creating work records where it came from, once', async () => {
  // An Agent DM.
  const mine = await agent('carol', 'personal');
  const dm = await send('carol', mine.id, '整理我的筆記');
  assert.equal(await originOf(dm.task.id), 'agent_dm');
  const team = await agent('alice', 'team', [], 'inner');
  const room = (await sql<{ home_channel_id: string }>`select home_channel_id from agents where id = ${team.id}`
    .execute(admin)).rows[0]?.home_channel_id;
  assert.ok(room);
  const posted = await call('alice', '/channels/' + room + '/messages', { topic: '一般', body: '@[' + team.name + '](' + team.id + ') 摘要' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const channelTask = (await sql<{ id: string; work_origin: string }>`select t.id, t.work_origin from agent_tasks t
    join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.agent_id = ${team.id} and h.body->'entry'->>'message_id' = ${(posted.json as { id: string }).id}`.execute(admin)).rows;
  assert.deepEqual(channelTask.map((row) => row.work_origin), ['channel']);
  // A 幕僚 request: the 幕僚's own task and what it hands out.
  const staff = await call('carol', '/staff/requests', { body: '@[' + mine.name + '](' + mine.id + ') 也看一下' });
  assert.ok(staff.status < 300, JSON.stringify(staff.json));
  const result = staffRequestResult.parse(staff.json);
  const staffIds = [...(result.task ? [result.task.id] : []), ...result.tasks.map((t) => t.id)];
  assert.ok(staffIds.length > 0, JSON.stringify(staff.json));
  assert.deepEqual([...new Set(await Promise.all(staffIds.map(originOf)))], ['staff']);
  // The 幕僚's own answer (no @, nothing fits an A0 question) is staff work too, not a DM.
  const ownTasks = async () => (await sql<{ work_origin: string }>`select t.work_origin from agent_tasks t
    join agents a on a.tenant_id = t.tenant_id and a.id = t.agent_id
    where a.tenant_id = ${tenantId} and a.owner_id = ${people.carol.id} and a.kind = 'staff'`.execute(admin)).rows;
  const ownBefore = (await ownTasks()).length;
  const plain = await call('carol', '/staff/requests', { body: '今天天氣如何' });
  assert.ok(plain.status < 300, JSON.stringify(plain.json));
  assert.equal(staffRequestResult.parse(plain.json).routing, 'self');
  const own = await ownTasks();
  assert.equal(own.length, ownBefore + 1);
  assert.deepEqual([...new Set(own.map((row) => row.work_origin))], ['staff']);
  // Written on insert only: the API role cannot change it, and the database takes no unknown value.
  await assert.rejects(withSession(db, as('carol'), (tx) =>
    sql`update agent_tasks set work_origin = 'agent_dm' where id = ${dm.task.id}`.execute(tx)), /permission denied/);
  await assert.rejects(sql`update agent_tasks set work_origin = 'elsewhere' where id = ${dm.task.id}`.execute(admin),
    /violates check constraint/);
  // A row written without it (work from before 089) is unknown, which gets no memory.
  const column = (await sql<{ column_default: string }>`select column_default from information_schema.columns
    where table_name = 'agent_tasks' and column_name = 'work_origin'`.execute(admin)).rows[0]?.column_default;
  assert.equal(column, "'unknown'::text");
});

// ---- a2: the owner's routes -------------------------------------------------------------------------------------

const list = async (who: Who, agentId: string, query = '') => {
  const got = await call(who, api(memoryApiPaths.list(agentId)) + query);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  return memoryList.parse(got.json);
};
const write = async (who: Who, agentId: string, body: object) => {
  const got = await call(who, api(memoryApiPaths.list(agentId)), body);
  assert.equal(got.status, 201, JSON.stringify(got.json));
  return memoryRecord.parse(got.json);
};
const edit = (who: Who, id: string, body: object) => call(who, api(memoryApiPaths.memory(id)), body, 'PATCH');
const auditOf = (id: string) => audited.filter((entry) => entry.objectId === id);
const staffOf = async (who: Who) => (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId}
  and owner_id = ${people[who].id} and kind = 'staff'`.execute(admin)).rows[0]?.id ?? '';
/** A note as the Bridge will write it (a3): through the database, so the owner routes can be tried on it. */
async function saved(who: Who, agentId: string, body: string,
  extra: { status?: string; level?: string; channel?: string; item?: string; pinned?: boolean; by?: 'owner' | 'agent' } = {}) {
  const id = memoryId();
  await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, status, written_by, data_level, external,
      source_channel_id, source_work_item_id, pinned)
    values (${id}, ${tenantId}, ${agentId}, ${people[who].id}, ${body}, ${extra.status ?? 'active'}, ${extra.by ?? 'agent'},
      ${extra.level ?? 'internal'}, ${extra.status === 'pending' ? ['no_tool_record'] : []}, ${extra.channel ?? null},
      ${extra.item ?? null}, ${extra.pinned ?? false})`.execute(admin);
  return id;
}

void test('the owner writes, reads, edits, pins and deletes; nobody else gets past 404', async () => {
  const mine = await agent('carol', 'personal');
  const text = unique('週報用表格，重點放最前面');
  const created = await write('carol', mine.id, { body: text });
  assert.deepEqual([created.status, created.written_by, created.data_level, created.pinned], ['active', 'owner', 'internal', false]);
  assert.deepEqual(created.source, { task_id: null, task_title: null, channel_id: null, channel_name: null, work_item_id: null,
    external: [] });
  assert.deepEqual((await list('carol', mine.id)).items.map((m) => m.id), [created.id]);

  // Another member, an admin and the owner's own 幕僚: the same 404 for every route.
  for (const who of ['erin', 'alice'] as const) {
    await expectError(call(who, api(memoryApiPaths.list(mine.id))), 404);
    await expectError(call(who, api(memoryApiPaths.list(mine.id)), { body: '別人寫的' }), 404);
    await expectError(edit(who, created.id, { body: '改掉', updated_at: created.updated_at }), 404);
    await expectError(call(who, api(memoryApiPaths.memory(created.id)), undefined, 'DELETE'), 404);
  }
  const staff = await staffOf('carol');
  assert.ok(staff);
  await expectError(call('carol', api(memoryApiPaths.list(staff))), 404);
  await expectError(call('carol', api(memoryApiPaths.list(staff)), { body: '幕僚的記憶' }), 404);
  // Nothing in the request picks the owner, the writer or the status.
  await expectError(call('carol', api(memoryApiPaths.list(mine.id)), { body: '多塞欄位', owner_id: people.erin.id }), 400);
  await expectError(call('carol', api(memoryApiPaths.list(mine.id)), { body: '多塞欄位', status: 'pending' }), 400);

  // Edit with the updated_at the owner saw; an old one is a conflict and changes nothing.
  const edited = await edit('carol', created.id, { body: text + '（月報也是）', updated_at: created.updated_at });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  const after = memoryRecord.parse(edited.json);
  assert.equal(after.body, text + '（月報也是）');
  await expectError(edit('carol', created.id, { pinned: true, updated_at: created.updated_at }), 409);
  const pinned = memoryRecord.parse((await edit('carol', created.id, { pinned: true, updated_at: after.updated_at })).json);
  assert.equal(pinned.pinned, true);
  assert.equal((await list('carol', mine.id)).pinned_bytes, Buffer.byteLength(after.body));
  await expectError(edit('carol', created.id, { updated_at: pinned.updated_at }), 400);

  const removed = await call('carol', api(memoryApiPaths.memory(created.id)), undefined, 'DELETE');
  assert.equal(removed.status, 204);
  await expectError(call('carol', api(memoryApiPaths.memory(created.id)), undefined, 'DELETE'), 404);
  assert.equal(await stored(created.id), false);

  assert.deepEqual(auditOf(created.id).map((entry) => entry.action),
    ['memory.created', 'memory.updated', 'memory.pinned', 'memory.deleted']);
  assert.equal(JSON.stringify(auditOf(created.id)).includes('週報'), false);
  assert.ok(auditOf(created.id).every((entry) => entry.actorId === people.carol.id));
});

void test('MM-7: a key, a password or a code is refused, nothing is stored, the audit has no text', async () => {
  const mine = await agent('carol', 'personal');
  const kept = await write('carol', mine.id, { body: unique('客戶喜歡簡短回覆') });
  const tries = ['lk_' + '0123456789abcdef'.repeat(2), '部署用 ' + serverSecret, '密碼：abc123', '驗證碼 482913', '482913',
    'Wi-Fi password is fake-pass-99'];
  for (const body of tries) {
    await expectError(call('carol', api(memoryApiPaths.list(mine.id)), { body }), 400, memoryRefusalMessages.secret);
    // An edit is checked again.
    await expectError(edit('carol', kept.id, { body, updated_at: kept.updated_at }), 400, memoryRefusalMessages.secret);
  }
  const notes = await list('carol', mine.id);
  assert.deepEqual(notes.items.map((m) => [m.id, m.body]), [[kept.id, kept.body]]);
  const refused = audited.filter((entry) => entry.action === 'memory.refused' && entry.objectId === mine.id);
  assert.equal(refused.length, tries.length * 2);
  assert.ok(refused.every((entry) => (entry.metadata as { reason?: string }).reason === 'secret'));
  for (const body of tries) assert.equal(JSON.stringify(refused).includes(body.slice(-6)), false);
});

void test("notes above the owner's level are counted, not shown; a note above it cannot be written", async () => {
  const mine = await agent('carol', 'personal'); // carol is outer: reads up to internal
  await expectError(call('carol', api(memoryApiPaths.list(mine.id)), { body: '機密的備忘', data_level: 'confidential' }), 400,
    memoryRefusalMessages.not_allowed);
  const high = await saved('carol', mine.id, unique('機密等級的舊記憶'), { level: 'confidential' });
  const low = await saved('carol', mine.id, unique('一般的記憶'));
  const notes = await list('carol', mine.id);
  assert.deepEqual(notes.items.map((m) => m.id), [low]);
  assert.deepEqual([notes.total, notes.hidden_above_level, notes.max_data_level], [1, 1, 'internal']);
  assert.ok(!(await list('carol', mine.id, '?q=' + encodeURIComponent('機密等級'))).items.some((m) => m.id === high));
  // frank (inner) may write confidential.
  const franks = await agent('frank', 'personal');
  assert.equal((await write('frank', franks.id, { body: unique('機密的備忘'), data_level: 'confidential' })).data_level, 'confidential');
  assert.equal((await list('frank', franks.id)).max_data_level, 'confidential');
});

void test('MM-8: search uses plain text, syntax characters are just characters, at most 10 results', async () => {
  const mine = await agent('carol', 'personal');
  const tag = unique('報價');
  for (let i = 0; i < memorySearchMax + 2; i += 1) await saved('carol', mine.id, tag + ' 第' + String(i) + '則');
  const odd = await saved('carol', mine.id, '客戶 A&B | !重要 :* "引號" 的做法');
  const found = await list('carol', mine.id, '?q=' + encodeURIComponent(tag));
  assert.equal(found.items.length, memorySearchMax);
  assert.equal(found.total, memorySearchMax + 3, 'total counts the Agent\'s notes, not the hits');
  for (const q of ['A&B', '|', '!重要', ':*', '"引號"', "'", '\\']) {
    const got = await call('carol', api(memoryApiPaths.list(mine.id)) + '?q=' + encodeURIComponent(q));
    assert.equal(got.status, 200, q + ' ' + JSON.stringify(got.json));
  }
  assert.deepEqual((await list('carol', mine.id, '?q=' + encodeURIComponent('a&b'))).items.map((m) => m.id), [odd]);
  assert.deepEqual((await list('carol', mine.id, '?q=' + encodeURIComponent('重要 引號'))).items.map((m) => m.id), [odd]);
  assert.deepEqual((await list('carol', mine.id, '?q=' + encodeURIComponent('重要 沒有'))).items, []);
  await expectError(call('carol', api(memoryApiPaths.list(mine.id)) + '?q=' + 'x'.repeat(101)), 400);
});

void test('a pending note is confirmed or rejected, not edited', async () => {
  const mine = await agent('carol', 'personal');
  const pending = await saved('carol', mine.id, unique('從網頁看到的說法'), { status: 'pending' });
  const active = await saved('carol', mine.id, unique('已確認的'));
  const notes = await list('carol', mine.id);
  assert.equal(notes.pending_count, 1);
  assert.deepEqual((await list('carol', mine.id, '?status=pending')).items.map((m) => m.id), [pending]);
  const seen = notes.items.find((m) => m.id === pending);
  assert.ok(seen);
  assert.deepEqual(seen.source.external, ['no_tool_record']);
  await expectError(edit('carol', pending, { body: '改成確認', updated_at: seen.updated_at }), 400);
  await expectError(call('carol', api(memoryApiPaths.confirm(pending)), { updated_at: new Date(0).toISOString() }), 409);
  await expectError(call('erin', api(memoryApiPaths.confirm(pending)), { updated_at: seen.updated_at }), 404);
  const confirmed = await call('carol', api(memoryApiPaths.confirm(pending)), { updated_at: seen.updated_at });
  assert.equal(memoryRecord.parse(confirmed.json).status, 'active');
  await expectError(call('carol', api(memoryApiPaths.confirm(pending)), { updated_at: seen.updated_at }), 404);
  // Reject only takes a pending note.
  await expectError(call('carol', api(memoryApiPaths.reject(active)), {}), 404);
  assert.ok(await stored(active));
  const other = await saved('carol', mine.id, unique('另一則待確認'), { status: 'pending' });
  assert.equal((await call('carol', api(memoryApiPaths.reject(other)), {})).status, 204);
  assert.equal(await stored(other), false);
  assert.deepEqual(auditOf(pending).map((entry) => entry.action), ['memory.confirmed']);
  assert.deepEqual(auditOf(other).map((entry) => entry.action), ['memory.rejected']);
});

void test('64 notes per Agent and 8 KB pinned; a full Agent keeps every old note', async () => {
  const mine = await agent('carol', 'personal');
  // 500 characters of three bytes each: five pinned make 7 500 bytes; a sixth passes 8 192.
  const long = (n: number) => ('第' + String(n) + '則固定說明').padEnd(500, '說');
  const pins = [];
  for (let n = 0; n < 5; n += 1) pins.push(await write('carol', mine.id, { body: long(n), pinned: true }));
  await expectError(call('carol', api(memoryApiPaths.list(mine.id)), { body: long(5), pinned: true }), 400,
    memoryRefusalMessages.pinned_full);
  const loose = await write('carol', mine.id, { body: long(6) });
  await expectError(edit('carol', loose.id, { pinned: true, updated_at: loose.updated_at }), 400, memoryRefusalMessages.pinned_full);
  // Unpinning one makes room.
  const first = pins[0];
  assert.ok(first);
  assert.equal((await edit('carol', first.id, { pinned: false, updated_at: first.updated_at })).status, 200);
  assert.equal((await edit('carol', loose.id, { pinned: true, updated_at: loose.updated_at })).status, 200);

  for (let n = (await list('carol', mine.id)).total; n < 64; n += 1) await saved('carol', mine.id, '填滿用 ' + String(n));
  await expectError(call('carol', api(memoryApiPaths.list(mine.id)), { body: '第 65 則' }), 400, memoryRefusalMessages.agent_full);
  assert.equal((await list('carol', mine.id)).total, 64);
});

// ---- a3: the Bridge ---------------------------------------------------------------------------------------------

const save = async (token: string, taskId: string, body: object) => {
  const got = await bridgeCall(token, api(bridgePaths.memorySave(taskId)).replace(/^\/bridge/, ''), body);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  return memoryBridgeSaveResult.parse(got.json);
};
const search = async (token: string, taskId: string, query: string, limit?: number) => {
  const got = await bridgeCall(token, api(bridgePaths.memorySearch(taskId)).replace(/^\/bridge/, ''),
    { query, ...(limit && { limit }) });
  assert.equal(got.status, 200, JSON.stringify(got.json));
  return memoryBridgeSearchResult.parse(got.json);
};
const found = (result: ReturnType<typeof memoryBridgeSearchResult.parse>) => {
  if (result.outcome !== 'found') assert.fail(JSON.stringify(result));
  return result.items.map((item) => item.id);
};
const row = async (id: string) => (await sql<{ status: string; external: string[]; agent_id: string; owner_id: string;
  written_by: string; source_task_id: string | null }>`select status, external, agent_id, owner_id, written_by, source_task_id
  from agent_memories where id = ${id}`.execute(admin)).rows.at(0);
/** A task in a fresh DM conversation, claimed by the asker's own Bridge. */
async function running(who: Who, agentId: string, text: string, before?: (taskId: string) => Promise<void>) {
  const bridge = await rawBridge(who);
  const sent = await send(who, agentId, text, { conversation: 'new' });
  if (before) await before(sent.task.id);
  const job = await claim(bridge.token, sent.task.id);
  return { bridge, taskId: sent.task.id, job };
}

void test('MM-4: a task claimed in local mode is judged by tools_used only', async () => {
  const mine = await agent('carol', 'personal');
  const { bridge, taskId } = await running('carol', mine.id, '幫我記住在地偏好');
  assert.equal((await sql<{ local_touched: boolean }>`select local_touched from agent_tasks where id = ${taskId}`
    .execute(admin)).rows[0]?.local_touched, true);
  const tag = unique('在地');
  const tries = [[['mcp__kb__kb_search'], 'active', []], [[], 'active', []],
    [['Read'], 'pending', ['tool:Read']], [undefined, 'pending', ['no_tool_record']]] as const;
  for (const [tools, status, codes] of tries) {
    const got = await save(bridge.token, taskId, { body: tag + ' ' + String(tools), ...(tools && { tools_used: tools }) });
    assert.ok(got.outcome === 'saved' && got.status === status, String(tools) + ' ' + JSON.stringify(got));
    assert.deepEqual((await row(got.id))?.external, codes, String(tools));
  }
});

void test("a note saved in a run on the asker's computer is marked, also after the owner confirms, edits and pins it", async () => {
  const mine = await agent('carol', 'personal');
  const marked = async (id: string) => {
    const [note] = (await sql<{ from_limited: boolean; from_local: boolean }>`select from_limited, from_local from agent_memories
      where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows;
    assert.equal(note.from_local, note.from_limited, 'both marks: it is a local run');
    return note.from_limited;
  };
  const { bridge, taskId } = await running('carol', mine.id, '幫我記住週報的格式');
  // The run has the one mark only: it has read nothing that is not open to the whole company.
  assert.deepEqual((await sql<{ local_touched: boolean; limited_touched: boolean }>`select local_touched, limited_touched
    from agent_tasks where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin)).rows, [{ local_touched: true, limited_touched: false }]);
  const got = await save(bridge.token, taskId, { body: 'FAKE 週報固定用表格', tools_used: ['Read'] });
  assert.ok(got.outcome === 'saved' && got.status === 'pending', JSON.stringify(got));
  assert.equal(await marked(got.id), true, 'saved');
  const pending = (await list('carol', mine.id)).items.find((item) => item.id === got.id);
  assert.ok(pending);
  const confirmed = await call('carol', api(memoryApiPaths.confirm(got.id)), { updated_at: pending.updated_at });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.equal(await marked(got.id), true, 'confirmed');
  const edited = await edit('carol', got.id, { body: 'FAKE 週報改用條列', pinned: true,
    updated_at: memoryRecord.parse(confirmed.json).updated_at });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(await marked(got.id), true, 'edited and pinned');
  // The same text, written by the owner, has no mark.
  const own = await write('carol', mine.id, { body: 'FAKE 週報改用條列' });
  assert.equal(await marked(own.id), false, 'written by the owner');
});

void test('MM-4, MM-6, MM-7: a DM task saves; the server decides active or pending, the Agent and the owner', async () => {
  const mine = await agent('carol', 'personal');
  const pin = await write('carol', mine.id, { body: unique('回覆一律用繁體中文'), pinned: true });
  await write('carol', mine.id, { body: unique('沒有必帶的') });
  const { bridge, taskId, job } = await running('carol', mine.id, '幫我記住偏好');
  // The claim: tools on, the pinned note only.
  assert.deepEqual(job.memory, { tools: true, pinned: [{ id: pin.id, body: pin.body }] });

  const tag = unique('偏好');
  const kb = await save(bridge.token, taskId, { body: tag + ' 用表格', tools_used: ['mcp__kb__kb_search'] });
  assert.ok(kb.outcome === 'saved', JSON.stringify(kb));
  // The row first: when it is pending, its external codes say why.
  assert.deepEqual(await row(kb.id), { status: 'active', external: [], agent_id: mine.id, owner_id: people.carol.id,
    written_by: 'agent', source_task_id: taskId });
  // A missing record is "used something outside", not an empty list; so are the web and Drive.
  const tries = [[undefined, ['no_tool_record']], [['WebFetch'], ['tool:WebFetch']],
    [['mcp__kb__kb_read', 'mcp__kb__drive_search'], ['tool:mcp__kb__drive_search']]] as const;
  const pending: string[] = [];
  for (const [tools, codes] of tries) {
    const got = await save(bridge.token, taskId, { body: tag + ' 外部 ' + String(pending.length), ...(tools && { tools_used: tools }) });
    assert.ok(got.outcome === 'saved' && got.status === 'pending', JSON.stringify(got));
    assert.deepEqual((await row(got.id))?.external, codes);
    pending.push(got.id);
  }
  // Nothing in the request picks the Agent or the owner.
  const other = await agent('carol', 'personal');
  for (const extra of [{ agent_id: other.id }, { owner_id: people.erin.id }, { status: 'active' }]) {
    const got = await bridgeCall(bridge.token, api(bridgePaths.memorySave(taskId)).replace(/^\/bridge/, ''),
      { body: '多塞欄位', tools_used: [], ...extra });
    assert.equal(got.status, 400, JSON.stringify(got.json));
  }
  // MM-7 and the length: refused with a fixed reason, nothing stored, nothing counted.
  for (const [body, reason] of [['密碼：abc123', 'secret'], ['驗證碼 482913', 'secret'], ['lk_' + 'ab'.repeat(16), 'secret'],
    ['長'.repeat(501), 'body_too_long']] as const) {
    assert.deepEqual(await save(bridge.token, taskId, { body, tools_used: [] }), { outcome: 'refused', reason });
  }
  const last = await save(bridge.token, taskId, { body: tag + ' 第五則', tools_used: [] });
  assert.ok(last.outcome === 'saved' && last.status === 'active');
  assert.deepEqual(await save(bridge.token, taskId, { body: tag + ' 第六則', tools_used: [] }), { outcome: 'refused', reason: 'task_limit' });
  const stored = (await sql<{ id: string }>`select id from agent_memories where agent_id = ${mine.id} and written_by = 'agent'`
    .execute(admin)).rows.map((r) => r.id).sort();
  assert.deepEqual(stored, [kb.id, ...pending, last.id].sort());
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from agent_memories where agent_id = ${other.id}`
    .execute(admin)).rows[0]?.n, 0);

  assert.deepEqual(found(await search(bridge.token, taskId, tag)).sort(), [kb.id, last.id].sort());
  assert.deepEqual(found(await search(bridge.token, taskId, tag, 1)).length, 1);
  for (const q of ['A&B', '!' + tag, ':*', '"' + tag + '"', "' or 1=1 --"]) await search(bridge.token, taskId, q);
  const owned = memoryList.parse((await call('carol', api(memoryApiPaths.list(mine.id)) + '?q=' + encodeURIComponent('第五則'))).json);
  const fifth = owned.items[0];
  assert.ok(fifth);
  assert.equal((await edit('carol', fifth.id, { body: '改過的內容', updated_at: fifth.updated_at })).status, 200);
  assert.deepEqual(found(await search(bridge.token, taskId, tag)), [kb.id]);
  assert.equal((await call('carol', api(memoryApiPaths.memory(kb.id)), undefined, 'DELETE')).status, 204);
  assert.deepEqual(found(await search(bridge.token, taskId, tag)), []);

  const records = audited.filter((entry) => entry.action.startsWith('memory.') && JSON.stringify(entry.metadata).includes(taskId));
  assert.ok(records.length >= 9);
  assert.equal(JSON.stringify(records).includes(tag), false);
  assert.equal(JSON.stringify(records).includes('abc123'), false);

  const stranger = await rawBridge('carol');
  const strange = await bridgeCall(stranger.token, api(bridgePaths.memorySearch(taskId)).replace(/^\/bridge/, ''), { query: tag });
  assert.equal(strange.status, 404, JSON.stringify(strange.json));
  for (const path of ['/tasks/' + taskId + '/memories/' + pending[0], '/tasks/' + taskId + '/memories/pin']) {
    // Unregistered routes reach the app's session middleware before its 404 handler.
    const response = await fetch('http://' + base + '/api/bridge' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, cookie: 'dm_user=' + people.carol.id },
    });
    assert.equal(response.status, 404);
    await response.body?.cancel();
  }
  await complete(bridge.token, taskId, '完成');
  const ended = await bridgeCall(bridge.token, api(bridgePaths.memorySave(taskId)).replace(/^\/bridge/, ''), { body: '結束後', tools_used: [] });
  assert.equal(ended.status, 409, JSON.stringify(ended.json));
});

void test("MM-1, MM-3, MM-9: someone else's Agent, or work from elsewhere, gets no memory at all", async () => {
  // Bob asks Alice's company Agent: the asker is not the Agent's owner.
  const shared = await agent('alice', 'team', [], 'inner');
  await write('alice', shared.id, { body: unique('艾莉絲的必帶記憶'), pinned: true });
  const alicesNote = await saved('alice', shared.id, unique('艾莉絲的私事'));
  const bobs = await running('bob', shared.id, '問一下');
  assert.equal(bobs.job.memory, undefined);
  assert.deepEqual(await save(bobs.bridge.token, bobs.taskId, { body: '鮑伯想存', tools_used: [] }), { outcome: 'refused', reason: 'not_allowed' });
  assert.deepEqual(await search(bobs.bridge.token, bobs.taskId, '艾莉絲'), { outcome: 'refused', reason: 'not_allowed' });
  assert.ok(await stored(alicesNote));
  assert.ok(audited.some((entry) => entry.action === 'memory.refused' && (entry.metadata as { task_id?: string }).task_id === bobs.taskId));

  // Carol's own Agent, but the work came from a handoff, A2A or before 089: nothing either.
  const mine = await agent('carol', 'personal');
  await write('carol', mine.id, { body: unique('卡蘿的必帶'), pinned: true });
  for (const origin of ['handoff', 'a2a', 'staff', 'unknown']) {
    const got = await running('carol', mine.id, '來源 ' + origin, async (taskId) => {
      await sql`update agent_tasks set work_origin = ${origin} where id = ${taskId}`.execute(admin);
    });
    assert.equal(got.job.memory, undefined, origin);
    assert.deepEqual(await save(got.bridge.token, got.taskId, { body: '不該存 ' + origin, tools_used: [] }),
      { outcome: 'refused', reason: 'not_allowed' }, origin);
    assert.deepEqual(await search(got.bridge.token, got.taskId, '卡蘿'), { outcome: 'refused', reason: 'not_allowed' }, origin);
  }
});

void test("MM-2, M-2: a channel task reads only that channel's notes and the owner's; nothing above its level", async () => {
  const mine = await agent('carol', 'personal');
  // Alice (core) opens the rooms with Carol in them, as dm-world does for its own rooms.
  const room = channelRecord.parse((await call('alice', '/channels', { name: unique('記憶房'), visibility: 'private',
    member_ids: [people.carol.id] })).json);
  const elsewhere = channelRecord.parse((await call('alice', '/channels', { name: unique('別的房'), visibility: 'private',
    member_ids: [people.carol.id] })).json);
  // The fixture defaults to a confidential channel. Use a room Carol can actually read at the task's level.
  await sql`update channels set data_level = 'internal' where tenant_id = ${tenantId} and id = ${room.id}`.execute(admin);
  const tag = unique('專案');
  const here = await saved('carol', mine.id, tag + ' 這個頻道的', { channel: room.id });
  const there = await saved('carol', mine.id, tag + ' 別的頻道的', { channel: elsewhere.id, pinned: true });
  const fromDm = await saved('carol', mine.id, tag + ' 私訊來的');
  const owners = await saved('carol', mine.id, tag + ' 主人寫的', { by: 'owner', pinned: true });
  const high = await saved('carol', mine.id, tag + ' 機密的', { level: 'confidential', by: 'owner', pinned: true });

  // A DM task: every note within its level.
  const dm = await running('carol', mine.id, '私訊工作');
  assert.deepEqual(found(await search(dm.bridge.token, dm.taskId, tag)).sort(), [here, there, fromDm, owners].sort());
  assert.deepEqual(dm.job.memory?.pinned.map((p) => p.id).sort(), [there, owners].sort());

  // The same Agent on work tied to the room: that room's notes and the owner's only.
  const inRoom = await running('carol', mine.id, '頻道工作', async (taskId) => {
    await sql`update handoffs h set body = jsonb_set(h.body, '{context,channel_id}', to_jsonb(${room.id}::text))
      from agent_tasks t where t.id = ${taskId} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
  });
  assert.deepEqual(found(await search(inRoom.bridge.token, inRoom.taskId, tag)).sort(), [here, owners].sort());
  assert.deepEqual(inRoom.job.memory?.pinned.map((p) => p.id), [owners]);
  const fromRoom = await save(inRoom.bridge.token, inRoom.taskId, { body: tag + ' 房裡存的', tools_used: [] });
  assert.ok(fromRoom.outcome === 'saved');
  assert.equal((await sql<{ c: string | null }>`select source_channel_id as c from agent_memories where id = ${fromRoom.id}`
    .execute(admin)).rows[0]?.c, room.id);

  await sql`update agent_tasks set data_level = 'confidential' where id = ${dm.taskId}`.execute(admin);
  assert.deepEqual(await save(dm.bridge.token, dm.taskId, { body: tag + ' 機密任務想存', tools_used: [] }),
    { outcome: 'refused', reason: 'confidential' });
  assert.ok(found(await search(dm.bridge.token, dm.taskId, tag)).includes(high));
  assert.ok(!found(await search(inRoom.bridge.token, inRoom.taskId, tag)).includes(high));
  const refused = audited.filter((entry) => entry.action === 'memory.refused'
    && (entry.metadata as { task_id?: string }).task_id === dm.taskId);
  assert.deepEqual(refused.map((entry) => entry.metadata), [{ agent_id: mine.id, reason: 'confidential', task_id: dm.taskId }]);
});

const stamp = async (id: string) => (await sql<{ u: Date }>`select updated_at as u from agent_memories where id = ${id}`
  .execute(admin)).rows[0]?.u.toISOString() ?? '';

/** A work item the person owns, at a level an outer member and their Agents read (the default is confidential). */
async function workItem(who: Who) {
  const { status, json } = await call(who, '/work-items', { title: unique('工作項目'), description: '', owner_id: people[who].id });
  assert.equal(status, 201, JSON.stringify(json));
  const { id } = json as { id: string };
  await sql`update work_items set data_level = 'internal' where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  return id;
}
/** Puts ids into the context of a task's handoff before it is claimed. */
const withContext = (context: { channel_id?: string; work_item_id?: string }) => async (taskId: string) => {
  await sql`update handoffs h set body = jsonb_set(h.body, '{context}', (h.body->'context') || ${JSON.stringify(context)}::jsonb)
    from agent_tasks t where t.id = ${taskId} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
};

void test("work with a channel and a work item reads only that channel's notes and the owner's; without a channel, the item's", async () => {
  const mine = await agent('carol', 'personal');
  const [room, elsewhere] = await Promise.all(['記憶房', '別的房'].map(async (name) => channelRecord.parse((await call('alice',
    '/channels', { name: unique(name), visibility: 'private', member_ids: [people.carol.id] })).json).id));
  assert.ok(room && elsewhere);
  await sql`update channels set data_level = 'internal' where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
  const item = await workItem('carol');
  const other = await workItem('carol');
  const tag = unique('項目');
  // A note the Agent saves in a direct message that carries the work item, pinned by the owner afterwards.
  const dm = await running('carol', mine.id, '私訊工作', withContext({ work_item_id: item }));
  const fromDm = await save(dm.bridge.token, dm.taskId, { body: tag + ' 私訊裡同一項目的', tools_used: [] });
  assert.ok(fromDm.outcome === 'saved' && fromDm.status === 'active', JSON.stringify(fromDm));
  assert.deepEqual((await sql`select source_channel_id as channel, source_work_item_id as item from agent_memories
    where id = ${fromDm.id}`.execute(admin)).rows, [{ channel: null, item }]);
  assert.equal((await edit('carol', fromDm.id, { pinned: true, updated_at: await stamp(fromDm.id) })).status, 200);
  const here = await saved('carol', mine.id, tag + ' 這個頻道的', { channel: room, pinned: true });
  await saved('carol', mine.id, tag + ' 別的項目的', { item: other, pinned: true });
  const owners = await saved('carol', mine.id, tag + ' 主人寫的', { by: 'owner', pinned: true });

  const reads = async (what: string, context: { channel_id?: string; work_item_id: string }, expected: string[]) => {
    const { bridge, taskId, job } = await running('carol', mine.id, '同一項目的工作', withContext(context));
    assert.deepEqual(found(await search(bridge.token, taskId, tag)).sort(), [...expected].sort(), what + ': search');
    assert.deepEqual(job.memory?.pinned.map((p) => p.id).sort(), [...expected].sort(), what + ': pinned');
  };
  await reads('control: the work item and no channel', { work_item_id: item }, [fromDm.id, owners]);
  await saved('carol', mine.id, tag + ' 別的頻道同一項目的', { channel: elsewhere, item, pinned: true });
  await reads('a channel and the work item', { channel_id: room, work_item_id: item }, [here, owners]);
});

void test("a channel mention that carries a work item reads only that channel's notes and the owner's", async () => {
  const team = await agent('alice', 'team', [], 'inner');
  const room = (await sql<{ home_channel_id: string }>`select home_channel_id from agents where id = ${team.id}`
    .execute(admin)).rows[0]?.home_channel_id;
  assert.ok(room);
  // Above what an inner Agent reads (confidential): the mention gets no thread, so only the task's entry names the channel.
  await sql`update channels set data_level = 'secret' where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
  const item = await workItem('alice');
  const tag = unique('提及');
  const here = await saved('alice', team.id, tag + ' 這個頻道的', { channel: room, pinned: true });
  const ofItem = await saved('alice', team.id, tag + ' 私訊裡同一項目的', { item, pinned: true });
  const owners = await saved('alice', team.id, tag + ' 主人寫的', { by: 'owner', pinned: true });
  const bridge = await rawBridge('alice');
  const posted = await call('alice', '/channels/' + room + '/messages', { topic: '一般', body: '@[' + team.name + '](' + team.id + ') 摘要' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const mentioned = (await sql<{ id: string; channel: string | null }>`select t.id, h.body->'context'->>'channel_id' as channel
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.agent_id = ${team.id} and h.body->'entry'->>'message_id' = ${(posted.json as { id: string }).id}`.execute(admin)).rows[0];
  assert.ok(mentioned);
  assert.equal(mentioned.channel, null, 'control: the context names no channel');
  await withContext({ work_item_id: item })(mentioned.id);
  const job = await claim(bridge.token, mentioned.id);
  assert.deepEqual(found(await search(bridge.token, mentioned.id, tag)).sort(), [here, owners].sort());
  assert.deepEqual(job.memory?.pinned.map((p) => p.id).sort(), [here, owners].sort());
  await complete(bridge.token, mentioned.id, '完成');

  const dm = await running('alice', team.id, '私訊工作');
  assert.deepEqual(found(await search(dm.bridge.token, dm.taskId, tag)).sort(), [here, ofItem, owners].sort(),
    'control: a direct message with neither reads all three');
});

void test("a note above the owner's level is not edited, pinned or confirmed (404, no text); delete and reject still work", async () => {
  const mine = await agent('carol', 'personal'); // carol is outer: reads up to internal
  const text = unique('機密等級的舊記憶');
  const high = await saved('carol', mine.id, text, { level: 'confidential' });
  const waiting = await saved('carol', mine.id, unique('機密等級的待確認'), { level: 'confidential', status: 'pending' });
  const at = await stamp(high);
  for (const change of [{ body: '改掉', updated_at: at }, { pinned: true, updated_at: at }]) {
    const got = await edit('carol', high, change);
    assert.equal(got.status, 404, JSON.stringify(got.json));
    assert.equal(JSON.stringify(got.json).includes(text), false);
  }
  const confirmed = await call('carol', api(memoryApiPaths.confirm(waiting)), { updated_at: await stamp(waiting) });
  assert.equal(confirmed.status, 404, JSON.stringify(confirmed.json));
  assert.deepEqual((await sql<{ body: string; pinned: boolean }>`select body, pinned from agent_memories where id = ${high}`
    .execute(admin)).rows[0], { body: text, pinned: false });
  assert.equal(await stamp(high), at);
  assert.equal((await row(waiting))?.status, 'pending');
  // Removing shows nothing, so the owner can still clear them out.
  assert.equal((await call('carol', api(memoryApiPaths.reject(waiting)), {})).status, 204);
  assert.equal((await call('carol', api(memoryApiPaths.memory(high)), undefined, 'DELETE')).status, 204);
  assert.equal(await stored(high), false);
  assert.equal(await stored(waiting), false);
});

void test('a tool name outside identifier shape is stored as tool:other, and the list still answers', async () => {
  const mine = await agent('carol', 'personal');
  const { bridge, taskId } = await running('carol', mine.id, '奇怪的工具名');
  const tries = [[['Web\nFetch'], ['tool:other']], [['a\u0000b'], ['tool:other']],
    [['Web Fetch', 'WebFetch'], ['tool:other', 'tool:WebFetch']]] as const;
  const ids: string[] = [];
  for (const [tools, codes] of tries) {
    const got = await save(bridge.token, taskId, { body: unique('工具名'), tools_used: tools });
    assert.ok(got.outcome === 'saved' && got.status === 'pending', JSON.stringify(got));
    assert.deepEqual((await row(got.id))?.external, codes, JSON.stringify(tools));
    ids.push(got.id);
  }
  const pending = await list('carol', mine.id, '?status=pending');
  assert.deepEqual(pending.items.map((m) => m.id).sort(), [...ids].sort());
  const created = audited.filter((entry) => entry.action === 'memory.created' && ids.includes(entry.objectId ?? ''));
  assert.equal(created.length, ids.length);
  assert.equal(JSON.stringify(created).includes('Fetch\\n'), false);
});

void test('webhook work, Drive, a guest or unreadable channel and A2A each make a save pending', async () => {
  // Frank is inner, so the shared task guard allows him to use confidential Drive data.
  const mine = await agent('frank', 'personal');
  const teammate = await agent('alice', 'team', [], 'inner');
  const guestRoom = channelRecord.parse((await call('alice', '/channels', { name: unique('有訪客的房'), visibility: 'private',
    member_ids: [people.frank.id] })).json);
  await sql`update channels set data_level = 'internal' where tenant_id = ${tenantId} and id = ${guestRoom.id}`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${guestRoom.id}, ${people.gina.id}, 'member')`.execute(admin);
  const closed = channelRecord.parse((await call('alice', '/channels', { name: unique('法蘭克不在的房'), visibility: 'private',
    member_ids: [people.bob.id] })).json);
  const withoutGuests = channelRecord.parse((await call('alice', '/channels', { name: unique('沒有訪客的房'),
    visibility: 'private', member_ids: [people.frank.id] })).json);
  // The database returns only a boolean for channels Frank can read. An unreadable and a missing channel look alike.
  const guestCheck = async (channelId: string) => withSession(db, as('frank'), async (tx) =>
    (await sql<{ has_guest: boolean | null }>`select br_memory_channel_has_guest(${channelId}) as has_guest`
      .execute(tx)).rows[0]?.has_guest);
  assert.equal(await guestCheck(guestRoom.id), true);
  assert.equal(await guestCheck(withoutGuests.id), false);
  assert.equal(await guestCheck(closed.id), null);
  assert.equal(await guestCheck('chn_' + randomUUID()), null);
  const handoffOf = (taskId: string, change: ReturnType<typeof sql>) => sql`update handoffs h set body = ${change}
    from agent_tasks t where t.id = ${taskId} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
  const inRoom = (channelId: string) => (taskId: string) =>
    handoffOf(taskId, sql`jsonb_set(h.body, '{context,channel_id}', to_jsonb(${channelId}::text))`);
  const cases: [string, (taskId: string) => Promise<unknown>][] = [
    ['webhook', (taskId) => sql`update agent_tasks set work_origin = 'webhook' where id = ${taskId}`.execute(admin)],
    ['drive', (taskId) => sql`update agent_tasks set drive_touched = true where id = ${taskId}`.execute(admin)],
    ['guest_channel', inRoom(guestRoom.id)],
    // The shared guard allows a company Agent on the chain and rejects another person's personal Agent.
    ['a2a', (taskId) => handoffOf(taskId, sql`jsonb_set(h.body, '{chain}', (h.body->'chain')
      || jsonb_build_array(jsonb_build_object('kind', 'agent', 'id', ${teammate.id}::text)))`)],
  ];
  for (const [code, setup] of cases) {
    // Each source starts without previous turns. A Drive turn would make later work confidential.
    const { bridge, taskId } = await running('frank', mine.id, '外部來源 ' + code);
    await setup(taskId);
    const got = await save(bridge.token, taskId, { body: unique('來源 ' + code), tools_used: [] });
    assert.ok(got.outcome === 'saved' && got.status === 'pending', code + ' ' + JSON.stringify(got));
    assert.deepEqual((await row(got.id))?.external, [code], code);
  }
  // The route rejects lost access. Test the memory service's own fallback separately with fake data.
  const unreadable = await running('frank', mine.id, '讀不到的頻道');
  await inRoom(closed.id)(unreadable.taskId);
  const session = as('frank');
  const memory = new AgentMemory(orchestrator, recordingAudit);
  const fallback = await withSession(db, session, async (tx) => {
    const task = await readTaskRow(tx, session, unreadable.taskId);
    assert.ok(task);
    return memory.bridgeSave(tx, session, task, { body: unique('讀不到的來源'), tools_used: [] });
  });
  assert.ok(fallback.outcome === 'saved' && fallback.status === 'pending', JSON.stringify(fallback));
  assert.deepEqual((await row(fallback.id))?.external, ['guest_channel']);
  const denied = await bridgeCall(unreadable.bridge.token,
    api(bridgePaths.memorySave(unreadable.taskId)).replace(/^\/bridge/, ''), { body: '不能留下這筆', tools_used: [] });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  const deniedSource = await sql`select id from agent_memories where source_task_id = ${unreadable.taskId}`.execute(admin);
  assert.deepEqual(deniedSource.rows, [{ id: fallback.id }]);

  // The same DM with none of them: active.
  const plain = await running('frank', mine.id, '沒有外部來源');
  const got = await save(plain.bridge.token, plain.taskId, { body: unique('沒有外部'), tools_used: [] });
  assert.ok(got.outcome === 'saved' && got.status === 'active', JSON.stringify(got));
});

void test("a handoff among the asker's own Agents is handoff work; one from A2A work stays a2a", async () => {
  const mine = await agent('carol', 'personal');
  const second = await agent('carol', 'personal');
  const handOff = async (token: string, taskId: string) => {
    const got = await bridgeCall(token, '/tasks/' + taskId + '/events', { events: [{ type: 'handoff_request',
      to_agent_id: second.id, title: '幫忙', instructions: '接著做', action_level: 'A0' }] });
    assert.equal(got.status, 200, JSON.stringify(got.json));
    const [result] = eventsResponse.parse(got.json).results;
    assert.ok(result.outcome === 'allowed' && result.task_id, JSON.stringify(result));
    return result.task_id;
  };
  const own = await running('carol', mine.id, '交給我另一個 Agent');
  assert.equal(await originOf(await handOff(own.bridge.token, own.taskId)), 'handoff');
  const fromA2a = await running('carol', mine.id, 'A2A 來的工作', async (taskId) => {
    await sql`update agent_tasks set work_origin = 'a2a' where id = ${taskId}`.execute(admin);
  });
  assert.equal(await originOf(await handOff(fromA2a.bridge.token, fromA2a.taskId)), 'a2a');
});

void test("a 幕僚 Agent's task gets no memory, even from an origin that would allow it", async () => {
  const mine = await agent('carol', 'personal');
  const staff = await staffOf('carol');
  assert.ok(staff);
  await write('carol', mine.id, { body: unique('卡蘿的偏好'), pinned: true });
  const { bridge, taskId } = await running('carol', mine.id, '幕僚的工作');
  // The task now belongs to Carol's 幕僚, from an Agent DM (an allowed origin), asked by its owner.
  await sql`update agent_tasks set agent_id = ${staff} where id = ${taskId}`.execute(admin);
  assert.equal(await originOf(taskId), 'agent_dm');
  assert.deepEqual(await save(bridge.token, taskId, { body: '幕僚想存', tools_used: [] }), { outcome: 'refused', reason: 'not_allowed' });
  assert.deepEqual(await search(bridge.token, taskId, '偏好'), { outcome: 'refused', reason: 'not_allowed' });
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from agent_memories where agent_id = ${staff}`
    .execute(admin)).rows[0]?.n, 0);
});

void test('MM-3: only the chat and promotion files name the DM tables in apps/api and apps/bridge', () => {
  // The memory paths read a task's own fields, never a person's DM history: a new reader of dm_messages or dm_files
  // must come through review (and this list), not slip into a prompt or a note.
  const readers: string[] = [];
  for (const dir of [new URL('../src/', import.meta.url), new URL('../../bridge/src/', import.meta.url)]) {
    for (const name of readdirSync(dir).filter((file) => file.endsWith('.ts'))) {
      if (/\bdm_(messages|files)\b/.test(readFileSync(new URL(name, dir), 'utf8'))) readers.push(name);
    }
  }
  assert.deepEqual(readers.sort(), ['chat.ts', 'promotions.ts']);
});
