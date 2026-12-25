import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { memoryBridgeSaveResult, memoryBridgeSearchResult } from '@brain-ripple/contracts/memory';
import { tableDetail, tableList, tableQaPage, tableRow, tableRowList, tableStaleRowError } from '@brain-ripple/contracts/tables';
import { admin, bot, user, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';
import type { DbTransaction } from '../src/db.ts';

/**
 * What a run that used the asker's own computer, or was given words of one, wrote in a shared table, given to a later run.
 * The table keeps a mark, and a run that is given its rows, or a name that such a run chose, is marked before it gets them:
 * it hands work on only to the asker's own Agents. The tables already stored get their marks from the migration. All data
 * is FAKE.
 */
const people = ['boss', 'mate'];
type Mark = 'local_touched' | 'local_notes_read';
type Scope = 'tenant' | 'channel' | 'personal';
interface Table { id: string; note: string }

const allowed = ['allowed', undefined];
const denied = ['denied', 'permission'];
const back = { return_code: 'other', reason: '做不完' };
const none = [false, false, false];
/** A run that was given such words, from a table that not the whole company reads. */
const given = [false, true, true];
const readOnly = [false, true, false];
/** [used local files, read something narrower than the company, was given words of a run that used local files] */
const flags = async (f: World, id: string) => {
  const row = await f.taskRow(id);
  return [row.local_touched, row.limited_touched, row.local_notes_read];
};
const mark = (f: World, id: string, column: Mark) =>
  sql`update agent_tasks set ${sql.ref(column)} = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
/** A running task that may write to tables. */
const run = async (f: World, agent: string, who = 'boss') => {
  const id = await f.task(agent, who);
  await sql`update agent_tasks set action_ceiling = 'A2' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  return id;
};
const markedRun = async (f: World, agent: string, column: Mark) => {
  const id = await run(f, agent);
  await mark(f, id, column);
  return id;
};
/** The run hands work on: the answer, and the new task. */
const hand = async (f: World, id: string, to: string) => {
  const result = await f.send('boss', id, { type: 'handoff_request', to_agent_id: to, title: '幫忙', instructions: '接著做',
    action_level: 'A0' });
  return [result.outcome, result.error_kind];
};
/** Why the run's handoffs were refused, from the audit records. */
const refusals = async (f: World, id: string) => (await sql<{ metadata: unknown }>`select metadata from audit_records
  where tenant_id = ${f.tenantId} and action = 'task.local_refused' and object_id = ${id} order by seq`.execute(admin)).rows
  .map((row) => row.metadata);
/** The run may hand work to an Agent of the asker only, and that it was refused another is recorded. */
const heldBack = async (f: World, id: string, what: string) => {
  assert.deepEqual(await hand(f, id, await f.agent('mate', 'team')), denied, what);
  assert.deepEqual(await refusals(f, id), [{ reason: 'handoff_other_agent_notes' }], what);
  assert.deepEqual(await hand(f, id, await f.agent('boss')), allowed, what + ": the asker's own Agent");
};

/** The table tools of a run: the answer, which has this status. */
const tool = async (f: World, id: string, path: string, body: object = {}, status = 200, who = 'boss') => {
  const got = await f.bridgeCall(who, '/tasks/' + id + '/tables' + path, body);
  assert.equal(got.status, status, path + ': ' + got.text);
  return got.json;
};
let names = 0;
const shape = (scope: Scope, channel?: string) => ({ name: 'FAKE 表 ' + String(names += 1), data_level: 'internal', scope,
  ...(channel && { channel_id: channel }), columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] });
const tableOf = (json: unknown): Table => {
  const made = tableDetail.parse(json);
  return { id: made.id, note: made.columns[0].id };
};
const byAgent = async (f: World, id: string, scope: Scope = 'personal') => tableOf(await tool(f, id, '/create', shape(scope), 201));
const byPerson = async (f: World, scope: Scope = 'personal', channel?: string) => {
  const made = await f.call('boss', '/tables', shape(scope, channel));
  assert.equal(made.status, 201, made.text);
  return tableOf(made.json);
};
const insert = async (f: World, id: string, into: Table, text = 'FAKE 列', who = 'boss') =>
  tableRowList.parse(await tool(f, id, '/' + into.id + '/rows', { rows: [{ [into.note]: text }] }, 201, who)).items[0];
const update = (f: World, id: string, of: Table, row: { id: string; version: number }, status = 200) =>
  tool(f, id, '/' + of.id + '/rows/' + row.id, { cells: { [of.note]: 'FAKE 改過' }, version: row.version }, status);
/** The rows that the run is given. */
const query = async (f: World, id: string, from: Table, who = 'boss') =>
  tableQaPage.parse(await tool(f, id, '/' + from.id + '/query', {}, 200, who)).items.length;
const list = async (f: World, id: string) => tableList.parse(await tool(f, id, '/list')).items.map((item) => item.id);
/** [words of such a run in the table, its name is one of them] */
const marksOf = async (f: World, id: string) => {
  const { rows } = await sql<{ from_local_notes: boolean; name_from_local: boolean }>`select from_local_notes, name_from_local
    from data_tables where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  return [rows[0].from_local_notes, rows[0].name_from_local];
};
const setMark = (f: World, id: string, column: 'from_local_notes' | 'name_from_local') =>
  sql`update data_tables set ${sql.ref(column)} = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);

void test('what a run with local words writes in a table marks the run that reads it, which hands no work to others', async () => {
  for (const column of ['local_touched', 'local_notes_read'] as const) {
    const f = await world(people);
    const agent = await f.agent('boss');
    const writes = {
      create: async (id: string) => byAgent(f, id),
      insert: async (id: string) => {
        const table = await byPerson(f);
        await insert(f, id, table);
        return table;
      },
      update: async (id: string) => {
        const table = await byPerson(f);
        const row = await insert(f, await run(f, agent), table);
        assert.deepEqual(await marksOf(f, table.id), [false, false], 'control, a row of a plain run');
        await update(f, id, table, row);
        return table;
      },
    };
    for (const [name, write] of Object.entries(writes)) {
      const what = column + ', ' + name;
      const table = await write(await markedRun(f, agent, column));
      assert.deepEqual(await marksOf(f, table.id), [true, name === 'create'], what);
      const reader = await run(f, agent);
      assert.equal(await query(f, reader, table), name === 'create' ? 0 : 1, what);
      assert.deepEqual(await flags(f, reader), given, what);
      await heldBack(f, reader, what);
    }
  }
});

void test('a list marks the run for a name that a run with local words chose, and for nothing else in a table', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const local = await markedRun(f, agent, 'local_touched');
  const table = await byPerson(f);
  await insert(f, local, table);
  const reader = await run(f, agent);
  assert.deepEqual([await list(f, reader), await flags(f, reader)], [[table.id], readOnly], 'only its rows are such words');
  assert.deepEqual(await hand(f, reader, await f.agent('mate', 'team')), allowed);
  const named = await byAgent(f, local);
  const next = await run(f, agent);
  assert.deepEqual((await list(f, next)).toSorted(), [table.id, named.id].toSorted());
  assert.deepEqual(await flags(f, next), given);
  await heldBack(f, next, 'the name');
});

void test('a row that a change or stale_row hands back marks the run, and a refused change leaves the table unmarked', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const table = await byPerson(f);
  const row = await insert(f, await run(f, agent), table);
  const newer = tableRow.parse(await update(f, await run(f, agent), table, row));
  const late = await markedRun(f, agent, 'local_touched');
  assert.equal(tableStaleRowError.parse(await update(f, late, table, row, 409)).row.id, row.id);
  assert.deepEqual(await marksOf(f, table.id), [false, false], 'nothing was written');
  await insert(f, late, table);
  for (const [status, version] of [[409, row.version], [200, newer.version]] as const) {
    const reader = await run(f, agent);
    await update(f, reader, table, { id: row.id, version }, status);
    assert.deepEqual(await flags(f, reader), given, String(status));
    await heldBack(f, reader, String(status));
  }
});

void test('either mark of a table marks a run, also of a company-wide table that raises nothing else', async () => {
  for (const column of ['from_local_notes', 'name_from_local'] as const) {
    const f = await world(people);
    const agent = await f.agent('boss');
    const table = await byPerson(f, 'tenant');
    const row = await insert(f, await run(f, agent), table);
    // FAKE: no run can leave this mark on a company-wide table. It shows what the mark does by itself.
    await setMark(f, table.id, column);
    const reads = {
      list: (id: string) => list(f, id),
      query: (id: string) => query(f, id, table),
      update: (id: string) => update(f, id, table, row),
    };
    for (const [name, read] of Object.entries(reads)) {
      const reader = await run(f, agent);
      await read(reader);
      const marked = name !== 'list' || column === 'name_from_local';
      assert.deepEqual(await flags(f, reader), [false, false, marked], column + ', ' + name);
    }
  }
});

void test('tables without local words mark nothing but what they did before', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const writer = await run(f, agent);
  const [own, company] = [await byAgent(f, writer), await byAgent(f, writer, 'tenant')];
  for (const table of [own, company]) {
    const row = await insert(f, writer, table);
    const reader = await run(f, agent);
    assert.equal(await query(f, reader, table), 1);
    await update(f, reader, table, row);
    assert.deepEqual(await marksOf(f, table.id), [false, false]);
    assert.deepEqual(await flags(f, reader), table === own ? readOnly : none);
    assert.deepEqual([await hand(f, reader, await f.agent('mate', 'team')), await refusals(f, reader)], [allowed, []]);
  }
});

void test('the marks of a table are never taken back, and the app sets the one of its name only on a new table', async () => {
  const f = await world(people);
  const table = await byAgent(f, await markedRun(f, await f.agent('boss'), 'local_touched'));
  const plain = await byPerson(f);
  const turn = (id: string, column: string, to: boolean) => sql`update data_tables set ${sql.ref(column)} = ${to} where id = ${id}`;
  await f.as('boss', (tx) => turn(table.id, 'from_local_notes', false).execute(tx));
  assert.deepEqual(await marksOf(f, table.id), [true, true], 'the role of the app');
  await f.as('boss', (tx) => turn(plain.id, 'from_local_notes', true).execute(tx));
  assert.deepEqual(await marksOf(f, plain.id), [true, false], 'the role of the app sets it');
  for (const column of ['from_local_notes', 'name_from_local']) await turn(table.id, column, false).execute(admin);
  assert.deepEqual(await marksOf(f, table.id), [true, true], 'the owner of the tables');
  for (const to of [true, false]) {
    await assert.rejects(f.as('boss', (tx) => turn(plain.id, 'name_from_local', to).execute(tx)), { code: '42501' });
  }
});

/** Marks what is already stored, with the statements of the migration, in their order: how many rows each one wrote. */
const markStored = async (tx: DbTransaction) => {
  const migration = readFileSync(new URL('../migrations/197-table-local-marks.sql', import.meta.url), 'utf8');
  const statements = migration.replaceAll(/^\s*--.*$/gm, '').split(';').map((part) => part.trim())
    .filter((part) => /^(?:UPDATE|SET LOCAL|CREATE TEMP VIEW|DROP VIEW) /.test(part));
  const written: (bigint | undefined)[] = [];
  for (const statement of statements) {
    const { numAffectedRows } = await sql.raw(statement).execute(tx);
    if (statement.startsWith('UPDATE')) written.push(numAffectedRows);
  }
  assert.equal(written.length, 5);
  return written;
};
const nothing = Array.from({ length: 5 }, () => 0n);
interface Missing { runs?: string[]; records?: RawBuilder<boolean> }
/**
 * The same, for this company alone: views stand before the tables, so other tests keep their rows. What is written goes to
 * the tables themselves, with their triggers. `missing`: the runs that are gone, and the audit records that were never made.
 */
const upgrade = (f: World, missing: Missing = {}) => admin.transaction().execute(async (tx) => {
  const gone = missing.runs?.length ? sql`id not in (${sql.join(missing.runs.map((id) => sql.lit(id)))})` : sql`true`;
  const views = {
    data_tables: sql`true`, data_table_rows: sql`true`, agent_memories: sql`true`, dispatch_card_events: sql`true`,
    agent_tasks: gone, audit_records: missing.records ? sql`not (${missing.records})` : sql`true`,
  };
  for (const [name, kept] of Object.entries(views)) {
    await sql`create temp view ${sql.table(name)} as select * from ${sql.table('public.' + name)}
      where tenant_id = ${sql.lit(f.tenantId)} and ${kept}`.execute(tx);
  }
  const written = await markStored(tx);
  for (const name of Object.keys(views)) await sql`drop view ${sql.table('pg_temp.' + name)}`.execute(tx);
  return written;
});
/** What a run wrote before the tables had marks: the run was marked, and what it wrote was not. */
const wrote = async <T>(f: World, agent: string, write: (id: string) => Promise<T>) => {
  const id = await run(f, agent);
  const written = await write(id);
  await mark(f, id, 'local_touched');
  return written;
};
/** The run ended this long after now, or before it. */
const ended = async (f: World, id: string, minutes: number, who = 'boss') => {
  await f.finish(id, who);
  await sql`update agent_tasks set finished_at = now() + make_interval(mins => ${minutes}::int)
    where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
};
const madeEarlier = (f: World, table: Table, days: number) =>
  sql`update data_tables set created_at = now() - make_interval(days => ${days}::int)
    where tenant_id = ${f.tenantId} and id = ${table.id}`.execute(admin);
const givenLocal = async (f: World, id: string) => (await f.taskRow(id)).local_notes_read;

void test('tables already stored are marked by the runs that wrote in them, also after a person changed the row', async () => {
  const f = await world(people);
  const [agent, other] = [await f.agent('boss'), await f.agent('boss')];
  const changed = await byPerson(f);
  const inserted = await byPerson(f);
  const first = await insert(f, await run(f, other), changed);
  const made = await wrote(f, agent, async (id) => {
    const row = await insert(f, id, inserted);
    await update(f, id, changed, first);
    const cleared = await f.call('boss', '/tables/' + inserted.id + '/rows/' + row.id,
      { cells: { [inserted.note]: 'FAKE 本人改過' }, version: row.version }, 'PATCH');
    assert.equal(cleared.status, 200, cleared.text);
    return byAgent(f, id);
  });
  const before = [await marksOf(f, made.id), await marksOf(f, inserted.id), await marksOf(f, changed.id)];
  assert.deepEqual(before, [[false, false], [false, false], [false, false]]);
  await upgrade(f);
  assert.deepEqual([await marksOf(f, made.id), await marksOf(f, inserted.id), await marksOf(f, changed.id)],
    [[true, true], [true, false], [true, false]]);
});

void test('marking what is stored a second time writes nothing, and a part that has its marks does not stop the rest', async () => {
  const f = await world(people);
  const [local, helper] = [await f.agent('boss'), await f.agent('boss')];
  const source = await wrote(f, local, (id) => byAgent(f, id));
  const reader = await run(f, helper);
  await query(f, reader, source);
  const copy = await byAgent(f, reader);
  await saveNote(f, reader, noteText);
  await returned(f, reader, helper);
  // As if a part had been done before.
  await setMark(f, source.id, 'from_local_notes');
  assert.deepEqual(await upgrade(f), [2n, 1n, 2n, 1n, 1n]);
  const state = async () => [await marksOf(f, source.id), await marksOf(f, copy.id), await flags(f, reader),
    (await sql`select id, updated_at from data_tables where tenant_id = ${f.tenantId} order by id`.execute(admin)).rows];
  const after = await state();
  assert.deepEqual(after.slice(0, 3), [[true, true], [true, true], given]);
  assert.deepEqual(await upgrade(f), nothing);
  assert.deepEqual(await state(), after, 'the time of a table does not change either');
});

/** Words no other text here has, so that a search finds only this note. */
const noteText = '演練固定在第三週舉行';
const saveNote = async (f: World, id: string, body: string) => {
  const got = await f.bridgeCall('boss', '/tasks/' + id + '/memories/save', { body, tools_used: [] });
  assert.equal(got.status, 200, got.text);
  const saved = memoryBridgeSaveResult.parse(got.json);
  assert.ok(saved.outcome === 'saved' && saved.status === 'active', got.text);
  return saved.id;
};
const noteMarked = async (f: World, id: string) => (await sql<{ from_local: boolean }>`select from_local from agent_memories
  where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin)).rows[0].from_local;
/** Whether the last words on the card are marked. */
const cardMarked = async (f: World, id: string) => (await sql<{ from_local_notes: boolean }>`select from_local_notes
  from dispatch_card_events where tenant_id = ${f.tenantId} and card_id = ${id} order by occurred_at desc, id desc limit 1`
  .execute(admin)).rows[0].from_local_notes;
/** The run returns a card with its words; the card. */
const returned = async (f: World, id: string, agent: string) => {
  const card = await f.place(user(f.ids.boss), bot(agent));
  assert.deepEqual(await f.said('boss', id, await f.on('dispatch_return', card, back)), allowed);
  return card;
};
/** A run with local words wrote in a table, and a plain run read it: all before the tables had marks. */
const readBefore = async () => {
  const f = await world(people);
  const [local, helper] = [await f.agent('boss'), await f.agent('boss')];
  const table = await byPerson(f);
  await wrote(f, local, (id) => insert(f, id, table));
  const reader = await run(f, helper);
  assert.equal(await query(f, reader, table), 1);
  assert.deepEqual(await flags(f, reader), readOnly);
  return { f, helper, reader };
};

void test('what a run copied from such a table into another one, before there were marks, marks the run that reads the copy', async () => {
  const { f, helper, reader } = await readBefore();
  const [rows, whole] = [await byPerson(f), await byAgent(f, reader)];
  await insert(f, reader, rows);
  await upgrade(f);
  assert.deepEqual([await marksOf(f, rows.id), await marksOf(f, whole.id)], [[true, false], [true, true]]);
  const later = await run(f, helper);
  assert.deepEqual([await query(f, later, rows), await flags(f, later)], [1, given]);
  await heldBack(f, later, 'the copy');
});

void test('a note that a run saved from such a table, before there were marks, marks the run that finds it', async () => {
  const { f, helper, reader } = await readBefore();
  const earlier = await run(f, helper);
  const [plain, copied] = [await saveNote(f, earlier, '週報固定在星期五整理'), await saveNote(f, reader, noteText)];
  await ended(f, earlier, -6);
  await upgrade(f);
  assert.deepEqual([await noteMarked(f, plain), await noteMarked(f, copied)], [false, true]);
  const later = await run(f, helper);
  const got = await f.bridgeCall('boss', '/tasks/' + later + '/memories/search', { query: '演練固定', limit: 5 });
  const found = memoryBridgeSearchResult.parse(got.json);
  assert.ok(found.outcome === 'found', got.text);
  assert.deepEqual([found.items.length, await givenLocal(f, later)], [1, true]);
  await heldBack(f, later, 'the note');
});

void test('what a run wrote on a card from such a table, before there were marks, marks the next run of the card', async () => {
  const { f, helper, reader } = await readBefore();
  const card = await returned(f, reader, helper);
  // Written before that run began, and by a run of another Agent that had ended before the table had such words.
  const other = await f.agent('boss');
  const [before, plain] = [await run(f, helper), await run(f, other)];
  const [early, apart] = [await returned(f, before, helper), await returned(f, plain, other)];
  await sql`update dispatch_card_events set occurred_at = now() - interval '1 hour'
    where tenant_id = ${f.tenantId} and card_id = ${early}`.execute(admin);
  await ended(f, before, -6);
  await ended(f, plain, -6);
  await upgrade(f);
  assert.deepEqual([await cardMarked(f, early), await cardMarked(f, apart), await cardMarked(f, card)], [false, false, true]);
  const sent = await f.step('boss', card, 'redispatch', { to: bot(await f.agent('boss')) });
  assert.equal(sent.status, 200, sent.text);
  const later = await f.start(card);
  assert.equal(await givenLocal(f, later), true);
  await heldBack(f, later, 'the card');
});

void test('marking what is stored goes by the scope of the table', async () => {
  const f = await world(people);
  const [local, helper] = [await f.agent('boss'), await f.agent('boss')];
  const channel = 'chn_' + f.tenantId.slice(f.tenantId.lastIndexOf('_') + 1);
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${channel}, ${f.tenantId}, ${channel.slice(4)}, '', 'private', ${f.ids.boss})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids.boss}, 'owner') on conflict do nothing`.execute(admin);
  // Who may write to a company-wide table that is not their own.
  await sql`update member_tiers set tier = 'core' where tenant_id = ${f.tenantId}`.execute(admin);
  const [team, company] = [await byPerson(f, 'channel', channel), await byPerson(f, 'tenant')];
  await wrote(f, local, async (id) => {
    await insert(f, id, team);
    await insert(f, id, company);
  });
  const reader = await run(f, helper);
  await query(f, reader, team);
  await upgrade(f);
  assert.deepEqual([await marksOf(f, team.id), await marksOf(f, company.id)], [[true, false], [false, false]]);
  assert.deepEqual(await flags(f, reader), readOnly, 'the run before');
  const later = await run(f, helper);
  assert.deepEqual([await query(f, later, team), await flags(f, later)], [1, given]);
  const theirs = await run(f, await f.agent('mate'), 'mate');
  assert.deepEqual([await query(f, theirs, company, 'mate'), await flags(f, theirs)], [1, none]);
  await insert(f, theirs, company, 'FAKE 寫回去', 'mate');
});

void test("only the owner's runs that had not ended five minutes before the first such words are taken as their readers", async () => {
  const f = await world(people);
  const [local, helper] = [await f.agent('boss'), await f.agent('boss')];
  const table = await byPerson(f);
  await madeEarlier(f, table, 2);
  const [before, close, after, running] = [await run(f, helper), await run(f, helper), await run(f, helper), await run(f, helper)];
  const theirs = await run(f, await f.agent('mate'), 'mate');
  await wrote(f, local, (id) => insert(f, id, table));
  await ended(f, before, -6);
  await ended(f, close, -2);
  await ended(f, after, 1);
  await upgrade(f);
  const marked = [];
  for (const id of [before, close, after, running, theirs]) marked.push(await givenLocal(f, id));
  assert.deepEqual(marked, [false, true, true, true, false], 'ended six and two minutes before, after, still running, of a colleague');
});

void test('a write of a run that is gone, or without a record, counts as one with local words', async () => {
  const f = await world(people);
  const [agent, second] = [await f.agent('boss'), await f.agent('boss')];
  const [plain, other] = [await run(f, agent), await run(f, second)];
  const lost = await run(f, agent);
  const control = await byAgent(f, plain);
  const kept = await insert(f, plain, control);
  const own = await byPerson(f);
  const typed = await f.call('boss', '/tables/' + own.id + '/rows', { rows: [{ [own.note]: 'FAKE 本人寫的' }] });
  assert.equal(typed.status, 201, typed.text);
  // Of the run that is gone: a table it made, and one it added a row to.
  const [made, added] = [await byAgent(f, lost), await byPerson(f)];
  await insert(f, lost, added);
  // Without a record: making a table, adding a row, changing one of two rows.
  const [unnamed, unnamedOpen] = [await byAgent(f, plain), await byAgent(f, plain, 'tenant')];
  const [filled, filledOpen] = [await byPerson(f), await byPerson(f, 'tenant')];
  for (const table of [filled, filledOpen]) await insert(f, plain, table);
  const edited = await byPerson(f);
  const [one, two] = [await insert(f, plain, edited), await insert(f, plain, edited)];
  // Two Agents added a row each, and one of them has no record.
  const mixed = await byPerson(f);
  await insert(f, plain, mixed);
  await insert(f, other, mixed);
  // Last, since the row that comes back limits the run to personal tables.
  for (const [table, row] of [[control, kept], [edited, one], [edited, two]] as const) await update(f, plain, table, row);
  // They ended before all of these were written: they could have read none of the marked ones.
  for (const id of [plain, other]) await ended(f, id, -6);
  await upgrade(f, { runs: [lost], records: sql<boolean>`
    action = 'table.created' and object_id in (${sql.lit(unnamed.id)}, ${sql.lit(unnamedOpen.id)})
    or action = 'table.rows_added' and object_id in (${sql.lit(filled.id)}, ${sql.lit(filledOpen.id)})
    or action = 'table.rows_added' and object_id = ${sql.lit(mixed.id)} and metadata->>'agent_id' = ${sql.lit(second)}
    or action = 'table.row_updated' and metadata->>'row_id' = ${sql.lit(two.id)}` });
  const tables = { control, own, made, added, unnamed, filled, edited, mixed, unnamedOpen, filledOpen };
  const marks: Record<string, unknown> = {};
  for (const [name, table] of Object.entries(tables)) marks[name] = await marksOf(f, table.id);
  assert.deepEqual(marks, {
    control: [false, false], own: [false, false], made: [true, true], added: [true, false], unnamed: [true, true],
    filled: [true, false], edited: [true, false], mixed: [true, false], unnamedOpen: [false, false], filledOpen: [false, false],
  });
});

void test('when a write cannot be placed in time, the runs since its table was made are taken as its readers', async () => {
  for (const kind of ['gone', 'no record of the table', 'no record of the row'] as const) {
    const f = await world(people);
    const agent = await f.agent('boss');
    const [writer, during, earlier] = [await run(f, agent), await run(f, agent), await run(f, agent)];
    const table = kind === 'no record of the table' ? await byAgent(f, writer) : await byPerson(f);
    if (kind !== 'no record of the table') await insert(f, writer, table);
    await madeEarlier(f, table, 2);
    await ended(f, during, -24 * 60);
    await ended(f, earlier, -3 * 24 * 60);
    const action = kind === 'no record of the table' ? 'table.created' : 'table.rows_added';
    await upgrade(f, kind === 'gone' ? { runs: [writer] } : { records: sql<boolean>`action = ${sql.lit(action)}` });
    assert.deepEqual([await givenLocal(f, during), await givenLocal(f, earlier)], [true, false], kind);
  }
});

void test('marking tables already stored stops with an error for a role that row security limits', async () => {
  const f = await world(people);
  const id = await run(f, await f.agent('boss'));
  const role = 'br_table_marks' + f.tenantId.slice(f.tenantId.lastIndexOf('_'));
  await assert.rejects(admin.transaction().execute(async (tx) => {
    // It owns the tables through its group, as a role that runs migrations may, and has no BYPASSRLS. It goes with the transaction.
    await sql.raw(`create role ${role} nologin nosuperuser nobypassrls in role brain_ripple`).execute(tx);
    await sql.raw(`set local role ${role}`).execute(tx);
    const { rows } = await sql`select id from agent_tasks where id = ${id}`.execute(tx);
    assert.deepEqual(rows, [], 'control, row security hides the run from this role without an error');
    throw new Error('no error; rows written: ' + (await markStored(tx)).join(', '));
  }), { code: '42501', message: /row-level security/ });
});
