import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { tableDetail, tableList, tableQaPage, tableRow, tableRowList, tableStaleRowError } from '@brain-ripple/contracts/tables';
import { sql } from 'kysely';
import { startWorld } from './s6p-08-world.ts';

/**
 * A task that has read something not open to the whole company is marked (agent_tasks.limited_touched). Tables follow
 * the rule of documents and cards: naming or reading a narrower table marks the task, and a marked task writes only to
 * the asker's own personal tables. All data is FAKE.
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

/** Ann, a private channel of hers with Amy, and her personal agent, which answers her alone. */
async function setup() {
  const t = await world.tenant({ ann: 'core', amy: 'inner' });
  const room = await t.channel('ann', 'private', ['amy']);
  const bridge = await t.bridge('ann');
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

  /** A task of Ann's at internal and A2, claimed by her Bridge; `marked`: it has read something not open to everyone. */
  async function task(marked: boolean) {
    const id = (await t.askDm('ann', own.id, 'FAKE 整理表格', { action_level: 'A1' })).task?.id ?? '';
    await t.until(async () => (await bridge.claim())?.task_id === id, 'claim');
    // FAKE: only the mark differs between the tasks of these tests.
    await sql`update agent_tasks set data_level = 'internal', action_ceiling = 'A2', limited_touched = ${marked}
      where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
    const tool = (path: string, body: object = {}): Promise<Answer> => bridge.send('/tasks/' + id + '/tables' + path, body);
    return {
      isMarked: async () => (await sql<{ limited_touched: boolean }>`select limited_touched from agent_tasks
        where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0]?.limited_touched,
      list: () => tool('/list'),
      query: (from: Table) => tool('/' + from.id + '/query'),
      create: (scope: Scope, name: string) => tool('/create', { name, data_level: 'internal', ...where(scope),
        columns: [{ name: 'FAKE 新欄', kind: 'text', position: 0 }] }),
      insert: (into: Table) => tool('/' + into.id + '/rows', { rows: [{ [into.note]: 'FAKE 新列' }] }),
      update: (of: Table) => tool('/' + of.id + '/rows/' + of.row.id, { cells: { [of.note]: 'FAKE 改過' }, version: of.row.version }),
    };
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
  return { table, changeByAnn, task, refused };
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
