import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { memoryBridgeSaveResult, memoryBridgeSearchResult, memoryList, memoryRecord } from '@brain-ripple/contracts/memory';
import { scheduleRecord, scheduleRun } from '@brain-ripple/contracts/schedules';
import { tableDetail, tableList, tableQaPage, tableRow, tableRowList, tableStaleRowError } from '@brain-ripple/contracts/tables';
import { sql } from 'kysely';
import { startWorld } from './s6p-08-world.ts';

/**
 * A task that has read something not open to the whole company is marked (agent_tasks.limited_touched), and so is one that
 * runs on the asker's computer or took over from such a run (agent_tasks.local_touched), and one that was given words of
 * such a run (agent_tasks.local_notes_read). Naming or reading a narrower table sets the first mark, and a task with any of
 * them writes only to the asker's own personal tables. The tests of one mark have a task with that mark alone, so none can
 * stand in for another. A note that an Agent saves in a marked run marks each later run that gets it, by a search or
 * pinned. All data is FAKE.
 */

const world = await startWorld('table-personal-only');
after(world.close);

const scopes = ['tenant', 'channel', 'personal'] as const;
type Scope = (typeof scopes)[number];
interface Answer { status: number; text: string; json: unknown }

/** Everything the table tools may change: tables, columns, rows and their audit records. */
const stored = async (tenantId: string) => (await sql<{ everything: unknown }>`select jsonb_build_object(
    'tables', (select jsonb_agg(to_jsonb(t) order by t.id) from data_tables t where t.tenant_id = ${tenantId}),
    'columns', (select jsonb_agg(to_jsonb(c) order by c.id) from data_table_columns c where c.tenant_id = ${tenantId}),
    'rows', (select jsonb_agg(to_jsonb(r) order by r.id) from data_table_rows r where r.tenant_id = ${tenantId}),
    'audit', (select count(*) from audit_records a where a.tenant_id = ${tenantId} and a.action like 'table.%')) as everything`
  .execute(world.admin)).rows[0]?.everything;

/**
 * Ann, a channel of hers with Amy, and two agents that answer her alone in their direct messages: a company agent
 * and her personal agent, which runs on her own computer.
 */
async function setup(visibility: 'public' | 'private' = 'private') {
  const t = await world.tenant({ ann: 'core', amy: 'inner' });
  const room = await t.channel('ann', visibility, ['amy']);
  const bridge = await t.bridge('ann');
  const company = await t.company('ann', { position: 'outer' });
  const own = await t.personal('ann');
  const where = (scope: Scope) => ({ scope, ...(scope === 'channel' && { channel_id: room.id }) });

  /** An internal table of Ann's with one row. */
  async function table(scope: Scope) {
    const made = tableDetail.parse(await t.ok(t.call('ann', '/tables', { name: 'FAKE 表 ' + scope, data_level: 'internal',
      ...where(scope), columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
    const note = made.columns[0]?.id ?? '';
    const row = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + made.id + '/rows', { rows: [{ [note]: 'FAKE 原本' }] }),
      201)).items[0];
    assert.ok(row);
    return { id: made.id, name: made.name, note, row };
  }
  type Table = Awaited<ReturnType<typeof table>>;
  /** Ann changes the row herself, so the version that a task holds is an old one. */
  const changeByAnn = (of: Table) => t.ok(t.call('ann', '/tables/' + of.id + '/rows/' + of.row.id,
    { cells: { [of.note]: 'FAKE 安改過' }, version: of.row.version }, 'PATCH'), 200);

  /** Ann's Bridge takes the task `id`. */
  const claim = (id: string) => t.until(async () => {
    const job = await bridge.claim();
    return job?.task_id === id && job;
  }, 'claim');
  /** The same; whether it got it as a local run. */
  const claimed = async (id: string) => (await claim(id)).local;
  /** The tools as the claimed task `id` has them, at internal and A2. */
  async function ready(id: string) {
    // FAKE: the same level and action limit for every task of these tests. The marks stay as they are.
    await sql`update agent_tasks set data_level = 'internal', action_ceiling = 'A2'
      where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
    return tools(id);
  }
  /** The tools as the claimed task `id` has them. */
  function tools(id: string) {
    const tool = (path: string, body: object = {}): Promise<Answer> => bridge.send('/tasks/' + id + '/tables' + path, body);
    const marks = async () => {
      const row = (await sql<{ local_touched: boolean; limited_touched: boolean }>`select local_touched, limited_touched
        from agent_tasks where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0];
      return { local: row.local_touched, limited: row.limited_touched };
    };
    return {
      id, marks,
      isMarked: async () => (await marks()).limited,
      list: () => tool('/list'),
      query: (from: Table) => tool('/' + from.id + '/query'),
      create: (scope: Scope, name: string) => tool('/create', { name, data_level: 'internal', ...where(scope),
        columns: [{ name: 'FAKE 新欄', kind: 'text', position: 0 }] }),
      insert: (into: Table) => tool('/' + into.id + '/rows', { rows: [{ [into.note]: 'FAKE 新列' }] }),
      update: (of: Table) => tool('/' + of.id + '/rows/' + of.row.id, { cells: { [of.note]: 'FAKE 改過' }, version: of.row.version }),
    };
  }
  const asked = async (agentId: string) =>
    (await t.askDm('ann', agentId, 'FAKE 整理表格', { action_level: 'A1' })).task?.id ?? '';
  /** A task of the company agent; `marked`: it has read something not open to everyone. */
  async function task(marked: boolean) {
    const id = await asked(company.id);
    assert.equal(await claimed(id), false, 'as claimed');
    // FAKE: only the mark differs between the tasks that this makes.
    await sql`update agent_tasks set limited_touched = ${marked} where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
    const ann = await ready(id);
    assert.deepEqual(await ann.marks(), { local: false, limited: marked });
    return ann;
  }
  /** The task `id` is given words of a run on Ann's computer. */
  const give = (id: string) => sql`update agent_tasks set local_notes_read = true where tenant_id = ${t.tenantId} and id = ${id}`
    .execute(world.admin);
  /** Whether it was given such words. */
  const given = async (id: string) => (await sql<{ local_notes_read: boolean }>`select local_notes_read from agent_tasks
    where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0].local_notes_read;
  /** A task of Ann's personal agent on her computer. Its mark comes from the claim. */
  async function localTask() {
    const id = await asked(own.id);
    assert.equal(await claimed(id), true, 'as claimed');
    const ann = await ready(id);
    assert.deepEqual(await ann.marks(), { local: true, limited: false });
    return ann;
  }
  /** A task that Ann starts by mentioning the company agent in the channel. */
  async function channelTask() {
    await t.ok(t.call('ann', '/channels/' + room.id + '/messages', { topic: 'FAKE', body: t.mention(company) + ' 整理表格' }), 201);
    const { rows } = await sql<{ id: string; local_touched: boolean; limited_touched: boolean }>`select id, local_touched, limited_touched
      from agent_tasks where tenant_id = ${t.tenantId}`.execute(world.admin);
    assert.equal(rows.length, 1, 'one task was created');
    const [queued] = rows;
    assert.ok(queued);
    assert.deepEqual({ local: queued.local_touched, limited: queued.limited_touched },
      { local: false, limited: visibility === 'private' }, 'when created');
    assert.equal(await claimed(queued.id), false, 'as claimed');
    return ready(queued.id);
  }
  /**
   * `parent` hands work over to another personal agent of Ann's, which her Bridge takes. The message that Ann asked with
   * can no longer be read by then: the mark that run has, it has from `parent`.
   */
  async function handedOver(parent: { id: string }) {
    const other = await t.personal('ann');
    const sent = await bridge.events(parent.id, [{ type: 'handoff_request', to_agent_id: other.id, title: 'FAKE 接手',
      instructions: 'FAKE 接著整理表格', action_level: 'A2' }]);
    const result = sent.results[0];
    assert.equal(result.outcome, 'allowed', sent.text);
    const id = result.task_id ?? '';
    // FAKE: the message loses its request, as one that is gone.
    const unread = await sql`update staff_messages set request_id = null where tenant_id = ${t.tenantId} and role = 'user'
      and request_id = (select request_id from agent_tasks where tenant_id = ${t.tenantId} and id = ${parent.id})`.execute(world.admin);
    assert.equal(Number(unread.numAffectedRows), 1);
    assert.equal(await claimed(id), false, 'as claimed');
    return ready(id);
  }
  /** A note that Ann's personal agent saves in a task on her computer, with the tools it used there. That task is over. */
  async function savedNote(body: string, toolsUsed: string[]) {
    const { id } = await localTask();
    const answer = await bridge.send('/tasks/' + id + '/memories/save', { body, tools_used: toolsUsed });
    assert.equal(answer.status, 200, answer.text);
    const note = memoryBridgeSaveResult.parse(answer.json);
    assert.ok(note.outcome === 'saved', answer.text);
    await bridge.complete(id, 'FAKE 完成');
    return note;
  }
  /** Ann's own changes to the notes of her personal agent, through the API. */
  const version = async (noteId: string) => memoryList.parse(await t.ok(t.call('ann', '/agents/' + own.id + '/memories'), 200))
    .items.find((item) => item.id === noteId)?.updated_at;
  const confirm = async (noteId: string) => memoryRecord.parse(await t.ok(t.call('ann', '/memories/' + noteId + '/confirm',
    { updated_at: await version(noteId) }), 200));
  const pin = async (noteId: string) => memoryRecord.parse(await t.ok(t.call('ann', '/memories/' + noteId,
    { pinned: true, updated_at: await version(noteId) }, 'PATCH'), 200));
  const writtenByAnn = async (body: string) => memoryRecord.parse(await t.ok(t.call('ann', '/agents/' + own.id + '/memories',
    { body, pinned: true }), 201));
  /**
   * A scheduled run of Ann's personal agent, as its schedule and the claim make it: nothing of it is set by hand. `pinned`:
   * the notes it got with the claim.
   */
  async function scheduled() {
    const schedule = scheduleRecord.parse(await t.ok(t.call('ann', '/schedules', { agent_id: own.id, title: 'FAKE 排程',
      instructions: 'FAKE 整理表格', trigger: { kind: 'cron', cron: '0 9 * * *' }, action_level: 'A2' }), 201));
    const run = scheduleRun.parse(await t.ok(t.call('ann', '/schedules/' + schedule.id + '/test-run', undefined, 'POST'), 202));
    const id = run.task_id ?? '';
    const job = await claim(id);
    assert.equal(job.local, false, 'as claimed');
    /** The notes that a search of this run finds. */
    const find = async (query: string) => {
      const answer = await bridge.send('/tasks/' + id + '/memories/search', { query });
      assert.equal(answer.status, 200, answer.text);
      const found = memoryBridgeSearchResult.parse(answer.json);
      assert.ok(found.outcome === 'found', answer.text);
      return found.items.map((item) => item.id);
    };
    return { ...tools(id), find, pinned: job.memory?.pinned.map((item) => item.id), done: () => bridge.complete(id, 'FAKE 完成') };
  }
  /** Refused with the fixed text, which names no table, column or document, and nothing is written. */
  async function refused(write: () => Promise<Answer>, what: string) {
    const before = await stored(t.tenantId);
    const answer = await write();
    assert.equal(answer.status, 403, what + ': ' + answer.text);
    assert.equal((answer.json as { error: { code: string } }).error.code, 'personal_only', what);
    assert.ok(!answer.text.includes('FAKE'), what + ': the answer names nothing: ' + answer.text);
    assert.deepEqual(await stored(t.tenantId), before, what + ': something was written');
    return answer.text;
  }
  return { table, changeByAnn, task, give, given, localTask, channelTask, handedOver, savedNote, confirm, pin, writtenByAnn, scheduled,
    refused, snapshot: () => stored(t.tenantId) };
}

void test('table_list: naming a table that not the whole company reads marks the task', async () => {
  for (const scope of ['channel', 'personal'] as const) {
    const { table, task, refused } = await setup();
    const company = await table('tenant');
    const narrow = await table(scope);
    const ann = await task(false);
    const answer = await ann.list();
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(new Set(tableList.parse(answer.json).items.map((item) => item.id)), new Set([company.id, narrow.id]), scope);
    assert.equal(await ann.isMarked(), true, scope + ': the list named the table, and the task is not marked');
    await refused(() => ann.insert(company), scope + ': what the list named, into a company-wide table');
  }
});

void test('table_query: rows of a table that not the whole company reads mark the task', async () => {
  for (const scope of ['channel', 'personal'] as const) {
    const { table, task, refused } = await setup();
    const company = await table('tenant');
    const narrow = await table(scope);
    const ann = await task(false);
    const answer = await ann.query(narrow);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(tableQaPage.parse(answer.json).items.map((item) => item.id), [narrow.row.id], scope);
    assert.equal(await ann.isMarked(), true, scope + ': the rows came back, and the task is not marked');
    await refused(() => ann.insert(company), scope + ': what the rows said, into a company-wide table');
  }
});

void test('table_create: a marked task makes a personal table only, and is not told whether a name is taken', async () => {
  const { table, task, refused } = await setup();
  const taken = { tenant: await table('tenant'), channel: await table('channel') };
  const ann = await task(true);
  for (const scope of ['tenant', 'channel'] as const) {
    const free = await refused(() => ann.create(scope, 'FAKE 沒人用的名字'), scope + ', a free name');
    assert.equal(await refused(() => ann.create(scope, taken[scope].name), scope + ', a taken name'), free, scope);
  }
  const own = await ann.create('personal', 'FAKE 自己的表');
  assert.equal(own.status, 201, own.text);
  assert.equal(tableDetail.parse(own.json).scope, 'personal');
});

void test('table_insert: a marked task adds rows to the personal tables of the asker only', async () => {
  const { table, task, refused } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel'), personal: await table('personal') };
  const ann = await task(true);
  for (const scope of ['tenant', 'channel'] as const) await refused(() => ann.insert(tables[scope]), scope);
  const own = await ann.insert(tables.personal);
  assert.equal(own.status, 201, own.text);
});

void test('table_update: a marked task changes rows in the personal tables of the asker only', async () => {
  const { table, task, refused } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel'), personal: await table('personal') };
  const ann = await task(true);
  for (const scope of ['tenant', 'channel'] as const) await refused(() => ann.update(tables[scope]), scope);
  const own = await ann.update(tables.personal);
  assert.equal(own.status, 200, own.text);
});

void test('table_update: the whole row that comes back from a narrower table marks the task', async () => {
  for (const scope of ['channel', 'personal'] as const) {
    const { table, task, refused } = await setup();
    const company = await table('tenant');
    const narrow = await table(scope);
    const ann = await task(false);
    const answer = await ann.update(narrow);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(tableRow.parse(answer.json).id, narrow.row.id);
    assert.equal(await ann.isMarked(), true, scope + ': the whole row came back, and the task is not marked');
    await refused(() => ann.insert(company), scope + ': what the row said, into a company-wide table');
  }
});

void test('table_update: the current row that stale_row hands back marks the task when the table is narrower', async () => {
  for (const scope of scopes) {
    const { table, changeByAnn, task, refused } = await setup();
    const company = await table('tenant');
    const asked = scope === 'tenant' ? company : await table(scope);
    await changeByAnn(asked);
    const ann = await task(false);
    const answer = await ann.update(asked);
    assert.equal(answer.status, 409, scope + ': ' + answer.text);
    const { error, row } = tableStaleRowError.parse(answer.json);
    assert.deepEqual([error.code, row.id, row.cells[asked.note]], ['stale_row', asked.row.id, 'FAKE 安改過'], scope);
    assert.equal(await ann.isMarked(), scope !== 'tenant', scope + ': the whole row came back; is the task marked?');
    const write = () => ann.insert(company);
    if (scope === 'tenant') assert.equal((await write()).status, 201, 'nothing narrower was read');
    else await refused(write, scope + ': what the row said, into a company-wide table');
  }
});

void test('a task that has read company-wide tables only is not marked, and may write to company-wide tables', async () => {
  const { table, task } = await setup();
  const company = await table('tenant');
  const ann = await task(false);
  const works = async (what: string, status: number, call: Promise<Answer>) => {
    const answer = await call;
    assert.equal(answer.status, status, what + ': ' + answer.text);
  };
  await works('list', 200, ann.list());
  await works('query', 200, ann.query(company));
  await works('insert, company-wide', 201, ann.insert(company));
  await works('update, company-wide', 200, ann.update(company));
  for (const scope of scopes) await works('create, ' + scope, 201, ann.create(scope, 'FAKE 新表 ' + scope));
  // Rows that go into a narrower table come back as the cells sent: nothing new is read.
  for (const scope of ['channel', 'personal'] as const) await works('insert, ' + scope, 201, ann.insert(await table(scope)));
  assert.equal(await ann.isMarked(), false, 'nothing narrower was read, and the task is marked');
  await works('insert, company-wide, at the end', 201, ann.insert(company));
});

void test('table_create: a task on the computer of its asker makes a personal table only, and is not told whether a name is taken', async () => {
  const { table, localTask, refused } = await setup();
  const taken = { tenant: await table('tenant'), channel: await table('channel') };
  const ann = await localTask();
  for (const scope of ['tenant', 'channel'] as const) {
    const free = await refused(() => ann.create(scope, 'FAKE 沒人用的名字'), scope + ', a free name');
    assert.equal(await refused(() => ann.create(scope, taken[scope].name), scope + ', a taken name'), free, scope);
  }
  assert.equal(await ann.isMarked(), false, 'nothing narrower was read: the local run is all that was in the way');
  const own = await ann.create('personal', 'FAKE 自己的表');
  assert.equal(own.status, 201, own.text);
  assert.equal(tableDetail.parse(own.json).scope, 'personal');
});

void test('table_insert: a task on the computer of its asker adds rows to the personal tables of the asker only', async () => {
  const { table, localTask, refused } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel'), personal: await table('personal') };
  const ann = await localTask();
  for (const scope of ['tenant', 'channel'] as const) await refused(() => ann.insert(tables[scope]), scope);
  assert.equal(await ann.isMarked(), false, 'nothing narrower was read: the local run is all that was in the way');
  const own = await ann.insert(tables.personal);
  assert.equal(own.status, 201, own.text);
});

void test('table_update: a task on the computer of its asker changes rows in the personal tables of the asker only', async () => {
  const { table, localTask, refused } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel'), personal: await table('personal') };
  const ann = await localTask();
  for (const scope of ['tenant', 'channel'] as const) await refused(() => ann.update(tables[scope]), scope);
  assert.equal(await ann.isMarked(), false, 'nothing narrower was read: the local run is all that was in the way');
  const own = await ann.update(tables.personal);
  assert.equal(own.status, 200, own.text);
});

void test('a task that took over from one on the computer of its asker writes to the personal tables of the asker only', async () => {
  const { table, localTask, handedOver, refused } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel'), personal: await table('personal') };
  const child = await handedOver(await localTask());
  for (const scope of ['tenant', 'channel'] as const) {
    await refused(() => child.create(scope, 'FAKE 接手的表'), 'create, ' + scope);
    await refused(() => child.insert(tables[scope]), 'insert, ' + scope);
    await refused(() => child.update(tables[scope]), 'update, ' + scope);
  }
  assert.deepEqual(await child.marks(), { local: true, limited: false }, 'taken over from the task before it, and nothing else');
  const own = await child.insert(tables.personal);
  assert.equal(own.status, 201, own.text);
});

void test('a task given words of a run on local files writes to the personal tables of the asker only', async () => {
  const { table, task, give, given, refused } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel'), personal: await table('personal') };
  const ann = await task(false);
  // The same writes before it is given them: nothing but the mark is in their way after it.
  for (const scope of ['tenant', 'channel'] as const) {
    for (const [what, write] of [
      ['create', () => ann.create(scope, 'FAKE 新表 ' + scope)], ['insert', () => ann.insert(tables[scope])],
    ] as const) {
      const before = await write();
      assert.equal(before.status, 201, 'without a mark, ' + what + ', ' + scope + ': ' + before.text);
    }
  }
  assert.equal(await given(ann.id), false);
  await give(ann.id);
  for (const scope of ['tenant', 'channel'] as const) {
    await refused(() => ann.create(scope, 'FAKE 另一張新表'), 'create, ' + scope);
    await refused(() => ann.insert(tables[scope]), 'insert, ' + scope);
    await refused(() => ann.update(tables[scope]), 'update, ' + scope);
  }
  assert.deepEqual([await ann.marks(), await given(ann.id)], [{ local: false, limited: false }, true], 'it has that mark alone');
  const made = await ann.create('personal', 'FAKE 自己的表');
  assert.equal(made.status, 201, made.text);
  assert.equal(tableDetail.parse(made.json).scope, 'personal');
  const added = await ann.insert(tables.personal);
  assert.equal(added.status, 201, added.text);
  const changed = await ann.update(tables.personal);
  assert.equal(changed.status, 200, changed.text);
});

void test('table tools in a channel: create, insert and update', async () => {
  const { table, channelTask } = await setup('public');
  const company = await table('tenant');
  const job = await channelTask();
  const made = await job.create('tenant', 'FAKE 頻道工作的表');
  assert.equal(made.status, 201, made.text);
  assert.equal(tableDetail.parse(made.json).scope, 'tenant');
  const added = await job.insert(company);
  assert.equal(added.status, 201, added.text);
  const changed = await job.update(company);
  assert.equal(changed.status, 200, changed.text);
  assert.deepEqual(tableRow.parse(changed.json).cells, { [company.note]: 'FAKE 改過' });
  assert.deepEqual(await job.marks(), { local: false, limited: false });
});

void test('table tools in a channel that is not public: create, insert and update', async () => {
  const { table, channelTask, refused, snapshot } = await setup();
  const tables = { tenant: await table('tenant'), channel: await table('channel') };
  const personal = await table('personal');
  const job = await channelTask();
  assert.deepEqual(await job.marks(), { local: false, limited: true });

  for (const scope of ['tenant', 'channel'] as const) {
    await refused(() => job.create(scope, 'FAKE 頻道工作的表 ' + scope), 'create, ' + scope);
    await refused(() => job.insert(tables[scope]), 'insert, ' + scope);
    await refused(() => job.update(tables[scope]), 'update, ' + scope);
  }

  const before = await snapshot();
  const added = await job.insert(personal);
  assert.equal(added.status, 404, added.text);
  const changed = await job.update(personal);
  assert.equal(changed.status, 404, changed.text);
  assert.deepEqual(await snapshot(), before, 'the existing personal table was not changed');

  const made = await job.create('personal', 'FAKE 自己的新表');
  assert.equal(made.status, 201, made.text);
  assert.equal(tableDetail.parse(made.json).scope, 'personal');
});

void test('the marks of a task after table_update, table_query and table_list', async () => {
  for (const scope of scopes) {
    const { table, task } = await setup();
    const read = await table(scope);
    const ann = await task(false);
    // The change first: it hands a whole row back, and a task that has read a narrower table may no longer make it.
    for (const [what, call] of [['update', () => ann.update(read)], ['query', () => ann.query(read)], ['list', ann.list]] as const) {
      const answer = await call();
      assert.equal(answer.status, 200, scope + ', ' + what + ': ' + answer.text);
      assert.deepEqual(await ann.marks(), { local: false, limited: scope !== 'tenant' }, scope + ', ' + what);
    }
  }
});

void test('a scheduled run that finds a note saved on the computer of its asker writes to the personal tables of the asker only', async () => {
  const { table, savedNote, confirm, scheduled, refused } = await setup();
  const company = await table('tenant');
  const personal = await table('personal');
  // A file tool was used: the note waits for Ann, and she confirms it.
  const note = await savedNote('FAKE 週報固定在星期五整理', ['Read']);
  assert.equal(note.status, 'pending');
  assert.equal((await confirm(note.id)).status, 'active');
  const run = await scheduled();
  assert.deepEqual(run.pinned, []);
  // The same write before the search: nothing but the note is in its way.
  const before = await run.insert(company);
  assert.equal(before.status, 201, before.text);
  assert.deepEqual(await run.marks(), { local: false, limited: false }, 'before the search');
  assert.deepEqual(await run.find('週報固定'), [note.id]);
  await refused(() => run.insert(company), 'after a search that found the note, into a company-wide table');
  assert.deepEqual(await run.marks(), { local: false, limited: true }, 'after the search');
  const own = await run.insert(personal);
  assert.equal(own.status, 201, own.text);
});

void test('a scheduled run that gets a pinned note saved on the computer of its asker writes to the personal tables of the asker only', async () => {
  const { table, savedNote, pin, scheduled, refused } = await setup();
  const company = await table('tenant');
  const personal = await table('personal');
  // No tool was used, so the note holds what was said in the direct message only, and it is active at once.
  const note = await savedNote('FAKE 週報固定在星期五整理', []);
  assert.equal(note.status, 'active');
  // The same run and write before Ann pins it: nothing but the note is in the way of the next one.
  const earlier = await scheduled();
  assert.deepEqual(earlier.pinned, []);
  const before = await earlier.insert(company);
  assert.equal(before.status, 201, before.text);
  await earlier.done();
  assert.equal((await pin(note.id)).pinned, true);
  const run = await scheduled();
  assert.deepEqual(run.pinned, [note.id]);
  await refused(() => run.insert(company), 'with the pinned note, into a company-wide table');
  assert.deepEqual(await run.marks(), { local: false, limited: true }, 'with the pinned note');
  const own = await run.insert(personal);
  assert.equal(own.status, 201, own.text);
});

void test('a scheduled run that gets a note its asker wrote still writes to a company-wide table', async () => {
  const { table, writtenByAnn, scheduled } = await setup();
  const company = await table('tenant');
  const note = await writtenByAnn('FAKE 週報固定在星期五整理');
  assert.equal(note.status, 'active');
  const run = await scheduled();
  assert.deepEqual(run.pinned, [note.id]);
  assert.deepEqual(await run.find('週報固定'), [note.id]);
  assert.deepEqual(await run.marks(), { local: false, limited: false }, 'pinned and found');
  const added = await run.insert(company);
  assert.equal(added.status, 201, added.text);
});
