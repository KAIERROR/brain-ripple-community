// Where the result of a run that looked colleagues up for a change draft may go: to the asker alone. Each way out has a
// twin that goes through without the mark. Only people_touched is set here, never the marks that such a run has as well,
// so that no other rule can be what stops it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { memoryBridgeSaveResult } from '@brain-ripple/contracts/memory';
import { tableDetail, tableRowList } from '@brain-ripple/contracts/tables';
import { readTaskRow } from '../src/orchestration.ts';
import { admin, bot, orchestrator, request, user, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';

const denied = ['denied', 'local_only'];
const allowed = ['allowed', undefined];
const mark = (f: World, id: string) =>
  sql`update agent_tasks set people_touched = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
/** A running task of the Agent for `boss` that has looked colleagues up. */
const lookedUp = async (f: World, agentId: string, workItem?: string) => {
  const id = await f.task(agentId, 'boss', { workItem });
  await mark(f, id);
  return id;
};
const isMarked = async (f: World, id: string) => (await sql<{ marked: boolean }>`select people_touched as marked from agent_tasks
  where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin)).rows[0].marked;
/** Why the results of this task were kept from somewhere, in order. */
const keptFrom = async (f: World, id: string) => (await sql<{ metadata: { reason?: string } }>`select metadata from audit_records
  where tenant_id = ${f.tenantId} and action = 'task.local_refused' and object_id = ${id} order by seq`.execute(admin)).rows
  .map((row) => row.metadata.reason);
const cards = async (f: World) => (await sql`select id from dispatch_cards where tenant_id = ${f.tenantId}`.execute(admin)).rows.length;
const handOver = (to: string) => ({ type: 'handoff_request', to_agent_id: to, title: '幫忙', instructions: '接著做', action_level: 'A0' });

// ---- The six ways out --------------------------------------------------------------------------------------------------

void test('a run that looked people up keeps nothing in the memory of its Agent', async () => {
  const f = await world(['boss']);
  const agent = await f.agent('boss');
  const save = async (run: string) => {
    const answer = await f.bridgeCall('boss', '/tasks/' + run + '/memories/save', { body: '週報固定在星期五整理', tools_used: [] });
    assert.equal(answer.status, 200, answer.text);
    return memoryBridgeSaveResult.parse(answer.json);
  };
  assert.deepEqual(await save(await lookedUp(f, agent)), { outcome: 'refused', reason: 'not_allowed' });
  const kept = async () => (await sql`select id from agent_memories where tenant_id = ${f.tenantId}`.execute(admin)).rows.length;
  assert.equal(await kept(), 0);
  assert.equal((await save(await f.task(agent))).outcome, 'saved');
  assert.equal(await kept(), 1);
});

void test('a run that looked people up writes to no table, not even to the asker\'s own', async () => {
  const f = await world(['boss']);
  const agent = await f.agent('boss');
  const input = { name: '測試表', data_level: 'internal', scope: 'personal', columns: [{ name: '備註', kind: 'text', position: 0 }] };
  const made = await f.call('boss', '/tables', input);
  assert.equal(made.status, 201, made.text);
  const table = tableDetail.parse(made.json);
  const note = table.columns[0].id;
  const filled = await f.call('boss', '/tables/' + table.id + '/rows', { rows: [{ [note]: '原本' }] });
  assert.equal(filled.status, 201, filled.text);
  const row = tableRowList.parse(filled.json).items[0];
  /** Tables, columns, rows and what is recorded about them. */
  const stored = async () => (await sql<{ everything: unknown }>`select jsonb_build_object(
      'tables', (select jsonb_agg(to_jsonb(t) order by t.id) from data_tables t where t.tenant_id = ${f.tenantId}),
      'columns', (select jsonb_agg(to_jsonb(c) order by c.id) from data_table_columns c where c.tenant_id = ${f.tenantId}),
      'rows', (select jsonb_agg(to_jsonb(r) order by r.id) from data_table_rows r where r.tenant_id = ${f.tenantId}),
      'audit', (select count(*) from audit_records a where a.tenant_id = ${f.tenantId} and a.action like 'table%')) as everything`
    .execute(admin)).rows[0].everything;
  /** What each tool answers this run; only the mark differs between the two runs. */
  const answers = async (run: string) => {
    await sql`update agent_tasks set action_ceiling = 'A2' where tenant_id = ${f.tenantId} and id = ${run}`.execute(admin);
    const tool = async (path: string, body: object) => {
      const answer = await f.bridgeCall('boss', '/tasks/' + run + '/tables' + path, body);
      return [answer.status, (answer.json as { error?: { code: string } }).error?.code];
    };
    return [await tool('/' + table.id + '/query', {}), await tool('/create', { ...input, name: '另一張表' }),
      await tool('/' + table.id + '/rows', { rows: [{ [note]: '名單在這裡' }] }),
      await tool('/' + table.id + '/rows/' + row.id, { cells: { [note]: '名單在這裡' }, version: row.version })];
  };
  const before = await stored();
  const no = [403, 'people_looked_up'];
  assert.deepEqual(await answers(await lookedUp(f, agent)), [[200, undefined], no, no, no]);
  assert.deepEqual(await stored(), before);
  assert.deepEqual(await answers(await f.task(agent)), [[200, undefined], [201, undefined], [201, undefined], [200, undefined]]);
});

void test('a run that looked people up opens no dispatch card, not even for the asker', async () => {
  const f = await world(['boss', 'mate']);
  const [agent, helper] = [await f.agent('boss'), await f.agent('boss')];
  const run = await lookedUp(f, agent);
  for (const to of [user(f.ids.mate), user(f.ids.boss), bot(helper)]) assert.deepEqual(await f.said('boss', run, request(to)), denied, to.id);
  assert.equal(await cards(f), 0);
  await f.dispatch(await f.task(agent), user(f.ids.boss));
  assert.equal(await cards(f), 1);
});

void test('a run that looked people up writes nothing on a dispatch card, not even among the asker\'s own', async () => {
  const f = await world(['boss']);
  const helper = await f.agent('boss');
  const card = await f.place(user(f.ids.boss), bot(helper));
  const [run, plain] = [await lookedUp(f, helper), await f.task(helper)];
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', card, { return_code: 'other', reason: '名單在這裡' })), denied);
  assert.deepEqual(await f.said('boss', plain, await f.on('dispatch_accept', card)), allowed);
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_submit', card, { summary: '名單在這裡' })), denied);
  assert.deepEqual(await f.marks(card), [['accepted', false]]);
  assert.deepEqual(await f.said('boss', plain, await f.on('dispatch_submit', card, { summary: '整理好了' })), allowed);
});

void test('a run that looked people up hands no work on, not even to another Agent of the asker', async () => {
  const f = await world(['boss']);
  const [agent, helper] = [await f.agent('boss'), await f.agent('boss')];
  const run = await lookedUp(f, agent);
  const refused = await f.send('boss', run, handOver(helper));
  assert.deepEqual([refused.outcome, refused.error_kind, refused.task_id], ['denied', 'permission', undefined]);
  assert.deepEqual(await keptFrom(f, run), ['handoff_other_agent']);
  const passed = await f.send('boss', await f.task(agent), handOver(helper));
  assert.equal(passed.outcome, 'allowed', passed.error_kind);
});

void test('a run that looked people up posts nothing in a channel', async () => {
  const f = await world(['boss']);
  const room = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${room}, ${f.tenantId}, ${'fake-' + room.slice(4, 12)}, '', 'public', ${f.ids.boss})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${room}, ${f.ids.boss}, 'owner') on conflict do nothing`.execute(admin);
  const agentId = await f.agent('boss');
  const session = { tenantId: f.tenantId, userId: f.ids.boss };
  const posts = async () => (await sql`select id from messages where tenant_id = ${f.tenantId} and channel_id = ${room}`.execute(admin)).rows.length;
  /** Both lines a task writes in its channel by itself; how many came. */
  const lines = async (marked: boolean) => {
    const { id } = await f.as('boss', (tx) => orchestrator.dispatchDirect(tx, session, {
      agentId, body: '頻道裡的工作', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
      entry: { kind: 'channel', channel_id: room, topic: '測試', message_id: 'msg_' + randomUUID() }, workOrigin: 'channel',
      context: { message_ids: [], source_ids: [] } }));
    if (marked) await mark(f, id);
    const before = await posts();
    await f.as('boss', async (tx) => {
      const row = await readTaskRow(tx, session, id);
      assert.ok(row);
      await orchestrator.channelSummary(tx, session, row, 'dispatch');
      await orchestrator.runnerNotice(tx, session, row, '本機 AI 額度用完，工作等待額度。');
    });
    return [await posts() - before, await keptFrom(f, id)];
  };
  assert.deepEqual(await lines(true), [0, ['channel', 'channel']]);
  assert.deepEqual(await lines(false), [2, []]);
});

void test('a run that looked people up writes no note on a work item', async () => {
  const f = await world(['boss']);
  const [lead, parent] = [await f.agent('boss'), await f.item('boss')];
  const run = await f.task(lead, 'boss', { workItem: parent });
  const card = await f.dispatch(run, user(f.ids.boss));
  for (const [step, body] of [['accept', {}], ['submit', { summary: '好了' }]] as const) {
    const answer = await f.step('boss', card, step, body);
    assert.equal(answer.status, 200, answer.text);
  }
  // Filing the result opens the rollup; a card to oneself may need no review.
  if ((await f.card(card)).status === 'submitted') {
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_review', card, { decision: 'accept' })), allowed);
  }
  const { rows } = await sql<{ version: number }>`select version from dispatch_rollups where tenant_id = ${f.tenantId}
    and parent_work_item_id = ${parent}`.execute(admin);
  const note = { type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: rows[0].version, note: '都完成了' };
  assert.deepEqual(await f.said('boss', await lookedUp(f, lead, parent), note), denied);
  assert.deepEqual(await f.said('boss', run, note), allowed);
});

// ---- What comes after it ----------------------------------------------------------------------------------------------

/** `boss` writes to their Agent; the task. */
const write = async (f: World, agent: string, extra: object = {}) => {
  const sent = await f.call('boss', '/agents/' + agent + '/direct-messages', { body: '接著整理', ...extra });
  assert.equal(sent.status, 201, sent.text);
  const id = staffRequestResult.parse(sent.json).task?.id;
  assert.ok(id);
  return id;
};
const claimed = async (f: World, id: string) => { assert.equal((await f.claim()).id, id); };

void test('the next message of the same conversation starts with the mark', async () => {
  const f = await world(['boss']);
  const [agent, other] = [await f.agent('boss'), await f.agent('boss')];
  const turn = async (of: string, looksUp: boolean) => {
    const id = await write(f, of);
    await claimed(f, id);
    if (looksUp) await mark(f, id);
    await f.finish(id);
  };
  await turn(agent, true);
  await turn(other, false);
  assert.deepEqual([await isMarked(f, await write(f, agent)), await isMarked(f, await write(f, other))], [true, false]);
  assert.equal(await isMarked(f, await write(f, agent, { conversation: 'new' })), false, 'it takes nothing along');
});

void test('a message sent before the look-up is marked when its run starts', async () => {
  const f = await world(['boss']);
  const next = async (looksUp: boolean) => {
    const agent = await f.agent('boss');
    const first = await write(f, agent);
    await claimed(f, first);
    const second = await write(f, agent);
    if (looksUp) await mark(f, first);
    await f.finish(first);
    const sent = await isMarked(f, second);
    await claimed(f, second);
    return [sent, await isMarked(f, second)];
  };
  assert.deepEqual([await next(false), await next(true)], [[false, false], [false, true]]);
});

void test('the next task of a card starts with the mark of the run that dispatched it', async () => {
  const f = await world(['boss']);
  const run = await f.task(await f.agent('boss'));
  const card = await f.dispatch(run, bot(await f.agent('boss')));
  const first = await f.start(card);
  assert.deepEqual(await f.said('boss', first, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })), allowed);
  await mark(f, run);
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_redispatch', card, { to: bot(await f.agent('boss')) })), allowed);
  const again = await f.start(card);
  assert.notEqual(again, first);
  assert.deepEqual([await isMarked(f, first), await isMarked(f, again)], [false, true]);
});
