import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { tableDetail, tableList, tableQaPage, tableRow, tableRowList, tableRowsPage } from '@brain-ripple/contracts/tables';
import type { DbTransaction } from '../src/db.ts';
import { setExternalService } from '../src/external-services.ts';
import { openApi } from '../src/openapi.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import type { RateLimiter } from '../src/rate-limit.ts';
import { startWorld } from './s6p-08-world.ts';

/** While set, the audit store refuses the records whose action starts with it; everything before them works. */
let refusing: string | null = null;
let refusedRecords = 0;
/** Small limits while a test sets them; otherwise none worth naming. */
const strict: { post?: RateLimiter; read?: RateLimiter } = {};
const limit = (bucket: 'post' | 'read'): RateLimiter => {
  const relaxed = slidingWindowLimiter(1000, 1000);
  const now = () => strict[bucket] ?? relaxed;
  return { take: (key) => now().take(key), undo: (key) => now().undo(key) };
};
const world = await startWorld('tables-agent', {
  appAudit: { record: (tx, input) => {
    if (refusing === null || !input.action.startsWith(refusing)) return audit.record(tx, input);
    refusedRecords += 1;
    return Promise.reject(new Error('audit store down'));
  } },
  limits: { post: limit('post'), read: limit('read') },
});
after(world.close);

const refusal = (json: unknown) => (json as { error: { code: string } }).error.code;

async function setup() {
  const t = await world.tenant({ ann: 'core', amy: 'outer', bea: 'core' });
  const table = async (who: 'ann' | 'amy', level: string, scope: 'tenant' | 'personal' = 'tenant') =>
    tableDetail.parse(await t.ok(t.call(who, '/tables', { name: 'FAKE ' + level + ' ' + scope + ' ' + who, data_level: level, scope,
      columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
  const open = await table('ann', 'internal');
  const closed = await table('ann', 'confidential');
  const amys = await table('amy', 'internal', 'personal');
  const bridge = await t.bridge('ann');
  // A core agent: its tasks may hold secret, like Ann.
  const company = await t.company('ann', { position: 'core', confirmer: 'bea' });
  /**
   * A task at `level` of a company agent, or of `agent`, asked by Ann alone, claimed by her Bridge (or by `on`, another
   * one of hers), starting at internal.
   */
  async function task(level: 'A1' | 'A2', agent: { id: string } = company, on = bridge) {
    const sent = await t.askDm('ann', agent.id, 'FAKE 整理表格', { action_level: 'A1' });
    const id = sent.task?.id ?? '';
    const job = await t.until(async () => {
      const claimed = await on.claim();
      return claimed?.task_id === id && claimed;
    }, 'claim');
    // FAKE: the task starts at internal, so what the tools list and refuse is fixed here.
    await sql`update agent_tasks set data_level = 'internal' where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
    if (level === 'A2') {
      // The real way up: the runner asks, the asker approves.
      const asked = await on.events(id, [{ type: 'level_raise_request', to_level: 'A2', reason: 'FAKE 要寫表格' }]);
      assert.equal(asked.results[0]?.outcome, 'pending', asked.text);
      const raise = (await sql<{ id: string }>`select id from level_raises where tenant_id = ${t.tenantId} and task_id = ${id}`
        .execute(world.admin)).rows[0]?.id ?? '';
      await t.ok(t.call('ann', '/level-raises/' + raise, { decision: 'approve' }), 200);
    }
    const tool = (path: string, body: object = {}) => on.send('/tasks/' + id + '/tables' + path, body);
    /** The task's level raises in the audit, oldest first: who, and the whole metadata. */
    const raises = async () => (await t.auditRows('task.level_raised')).filter((entry) => entry.object_id === id)
      .map((entry) => [entry.actor_id, entry.metadata]);
    return { id, tool, raises, local: job.local };
  }
  return { t, open, closed, amys, bridge, task };
}

void test('an A1 task reads as its asker and raises its level, but writes nothing (needs_level)', async () => {
  const { t, open, closed, amys, task } = await setup();
  const { id, tool, raises } = await task('A1');
  const row = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + open.id + '/rows',
    { rows: [{ [open.columns[0]?.id ?? '']: 'FAKE 1' }] }), 201)).items[0];
  assert.ok(row);

  // The list holds what the task may already show: internal, not the confidential one, never Amy's personal table.
  const listed = tableList.parse((await tool('/list')).json).items.map((item) => item.id);
  assert.ok(listed.includes(open.id), JSON.stringify(listed));
  assert.ok(!listed.includes(closed.id), 'listing never raises the level, so the confidential table is not listed');
  assert.ok(!listed.includes(amys.id), 'another person\'s personal table is not listed');
  // A table the asker cannot read is the same 404 as one that does not exist.
  assert.equal((await tool('/' + amys.id + '/query')).status, 404);
  assert.equal((await tool('/dt_' + 'x'.repeat(24) + '/query')).status, 404);

  const page = tableRowsPage.parse((await tool('/' + open.id + '/query')).json);
  assert.deepEqual(page.items.map((item) => item.id), [row.id]);
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  assert.deepEqual(await raises(), [], 'reading at the task\'s own level raises nothing');
  const secret = await tool('/' + closed.id + '/query', { limit: 5 });
  assert.equal(secret.status, 200, secret.text);
  assert.equal((await t.taskRow(id)).data_level, 'confidential', 'reading the confidential table raised the task first');
  // The record can never be corrected, so it names the real source: a shared table, not the knowledge base.
  assert.equal((await tool('/' + closed.id + '/query')).status, 200);
  assert.deepEqual(await raises(), [[t.ids.ann, { from: 'internal', to: 'confidential', cause: 'table' }]],
    'one record for the raise, none for reading again at that level');
  assert.equal((await tool('/' + open.id + '/query', { limit: 51 })).status, 400, 'an Agent reads at most 50 rows a call');

  // Writes need A2: nothing is created, added or changed.
  const create = await tool('/create', { name: 'FAKE agent', data_level: 'internal', scope: 'personal', columns: [] });
  const insert = await tool('/' + open.id + '/rows', { rows: [{ [open.columns[0]?.id ?? '']: 'FAKE 2' }] });
  const update = await tool('/' + open.id + '/rows/' + row.id, { cells: { [open.columns[0]?.id ?? '']: 'FAKE x' }, version: 1 });
  for (const answer of [create, insert, update]) {
    assert.equal(answer.status, 403, answer.text);
    assert.equal(refusal(answer.json), 'needs_level');
  }
  assert.equal(await t.count(sql`select count(*) as n from data_tables where tenant_id = ${t.tenantId}
    and created_by_agent is not null`), 0);
  assert.equal(await t.count(sql`select count(*) as n from data_table_rows where tenant_id = ${t.tenantId}
    and table_id = ${open.id}`), 1);
});

void test('an A2 task writes as its asker, never below its level, and the audit names the agent and the task', async () => {
  const { t, open, closed, task } = await setup();
  const { id, tool, raises } = await task('A2');
  const note = open.columns[0]?.id ?? '';

  // A new table is at least the task's level and owned by the asker; the Agent is named as its maker.
  const asked = await tool('/create', { name: 'FAKE 代理建的表', data_level: 'public', scope: 'tenant',
    columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] });
  assert.equal(asked.status, 201, asked.text);
  const made = tableDetail.parse(asked.json);
  assert.equal(made.data_level, 'internal', 'never below the task level');
  assert.equal(made.owner_id, t.ids.ann);
  const agentId = (await sql<{ agent_id: string }>`select agent_id from agent_tasks where tenant_id = ${t.tenantId}
    and id = ${id}`.execute(world.admin)).rows[0]?.agent_id;
  assert.ok(agentId);
  assert.equal(made.by_agent, true, 'the answer says that an Agent made it, not which one');
  assert.equal((await sql<{ created_by_agent: string }>`select created_by_agent from data_tables
    where tenant_id = ${t.tenantId} and id = ${made.id}`.execute(world.admin)).rows[0]?.created_by_agent, agentId,
  'the database keeps which one');
  const listed = await tool('/list', {});
  assert.equal(listed.status, 200, listed.text);
  const label = new Map(tableList.parse(listed.json).items.map((item) => [item.id, item.by_agent]));
  assert.equal(label.get(made.id), true);
  assert.equal(label.get(open.id), false, 'Ann made this one herself');
  // The answers as sent, not parsed: the contract would drop a field it does not know.
  assert.doesNotMatch(asked.text + listed.text, /agt_/, 'neither a new table nor the list names an agent');

  const added = await tool('/' + open.id + '/rows', { rows: [{ [note]: 'FAKE 秘密內容' }, { [note]: 'FAKE 2' }] });
  assert.equal(added.status, 201, added.text);
  const [first] = tableRowList.parse(added.json).items;
  assert.ok(first);
  assert.equal((await tool('/' + open.id + '/rows', { rows: Array.from({ length: 21 }, () => ({ [note]: 'FAKE' })) })).status, 400,
    'an Agent adds at most 20 rows a call');
  const changed = await tool('/' + open.id + '/rows/' + first.id, { cells: { [note]: 'FAKE 改過' }, version: first.version });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(tableRow.parse(changed.json).version, first.version + 1);
  // The rows say an agent wrote them for Ann; which agent is only in the audit.
  for (const row of [...tableRowList.parse(added.json).items, tableRow.parse(changed.json)]) {
    assert.equal(row.by_agent, true, 'an Agent\'s add and change are both labelled');
    assert.equal(row.updated_by, open.owner_id, 'the asker stays responsible');
  }
  assert.ok(!added.text.includes(agentId) && !changed.text.includes(agentId), 'a row never names the agent');
  // Ann's own edit of that row takes the label off again.
  const [second] = tableRowList.parse(added.json).items.slice(1);
  const own = await t.ok(t.call('ann', '/tables/' + open.id + '/rows/' + second.id, { cells: { [note]: 'FAKE ann' },
    version: second.version }, 'PATCH'), 200);
  assert.equal(tableRow.parse(own).by_agent, false);

  // The audit names the agent and the task, and never carries a cell.
  for (const action of ['table.created', 'table.rows_added', 'table.row_updated']) {
    const rows = await t.auditRows(action);
    const mine = rows.filter((entry) => (entry.metadata as { task_id?: string }).task_id === id);
    assert.equal(mine.length, 1, action + ' ' + JSON.stringify(rows));
    assert.equal((mine[0]?.metadata as { agent_id?: string }).agent_id, agentId, action);
    assert.ok(!JSON.stringify(mine).includes('FAKE 秘密內容') && !JSON.stringify(mine).includes('FAKE 改過'), action);
  }

  const closedNote = closed.columns[0]?.id ?? '';
  const theirs = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + closed.id + '/rows',
    { rows: [{ [closedNote]: 'FAKE 機密' }] }), 201)).items[0];
  assert.ok(theirs);
  await t.ok(t.call('ann', '/tables/' + closed.id + '/rows/' + theirs.id, { cells: { [closedNote]: 'FAKE 機密 2' },
    version: theirs.version }, 'PATCH'), 200);
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  const stale = await tool('/' + closed.id + '/rows/' + theirs.id, { cells: { [closedNote]: 'FAKE 舊版' }, version: theirs.version });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(refusal(stale.json), 'stale_row');
  assert.equal((await t.taskRow(id)).data_level, 'confidential', 'the current row came back, so the task was raised first');
  assert.deepEqual(await raises(), [[t.ids.ann, { from: 'internal', to: 'confidential', cause: 'table' }]]);

  // Once the task has read confidential rows, it writes nothing into an internal table: not an add, not a change.
  const down = [
    await tool('/' + open.id + '/rows', { rows: [{ [note]: 'FAKE 洩漏' }] }),
    await tool('/' + open.id + '/rows/' + first.id, { cells: { [note]: 'FAKE 洩漏' }, version: first.version + 1 }),
  ];
  for (const answer of down) {
    assert.equal(answer.status, 403, answer.text);
    assert.equal(refusal(answer.json), 'level_down');
  }
  assert.equal(await t.count(sql`select count(*) as n from data_table_rows where tenant_id = ${t.tenantId}
    and table_id = ${open.id} and cells::text like '%洩漏%'`), 0);
  // A confidential table still takes it, and a new table now starts at confidential.
  assert.equal((await tool('/' + closed.id + '/rows', { rows: [{ [closedNote]: 'FAKE ok' }] })).status, 201);
  const later = await tool('/create', { name: 'FAKE 代理建的表 2', data_level: 'internal', scope: 'personal', columns: [] });
  assert.equal(tableDetail.parse(later.json).data_level, 'confidential');
});

void test('a change answers with the whole row, so it raises the task to the level of the table, once', async () => {
  const { t, open, task } = await setup();
  const { id, tool, raises } = await task('A2');
  const table = tableDetail.parse(await t.ok(t.call('ann', '/tables', { name: 'FAKE 機密兩欄', data_level: 'confidential',
    scope: 'tenant', columns: [{ name: 'FAKE note', kind: 'text', position: 0 }, { name: 'FAKE other', kind: 'text', position: 1 }] }), 201));
  const note = table.columns[0]?.id ?? '';
  const other = table.columns[1]?.id ?? '';
  const row = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + table.id + '/rows',
    { rows: [{ [note]: 'FAKE 1', [other]: 'FAKE 別人寫的' }] }), 201)).items[0];
  assert.ok(row);

  // In a table at the task's own level, a change raises nothing and leaves no record.
  const openNote = open.columns[0]?.id ?? '';
  const added = tableRowList.parse((await tool('/' + open.id + '/rows', { rows: [{ [openNote]: 'FAKE 1' }] })).json).items[0];
  assert.ok(added);
  const same = await tool('/' + open.id + '/rows/' + added.id, { cells: { [openNote]: 'FAKE 2' }, version: added.version });
  assert.equal(same.status, 200, same.text);
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  assert.deepEqual(await raises(), []);

  // An add answers with the cells it was sent and no others, so it raises nothing in a higher table either.
  const mine = await tool('/' + table.id + '/rows', { rows: [{ [note]: 'FAKE 自己寫的' }] });
  assert.equal(mine.status, 201, mine.text);
  assert.deepEqual(tableRowList.parse(mine.json).items.map((item) => item.cells), [{ [note]: 'FAKE 自己寫的' }]);
  assert.equal((await t.taskRow(id)).data_level, 'internal');

  // This task never queried the table; the change brings back a cell that it did not send.
  const changed = await tool('/' + table.id + '/rows/' + row.id, { cells: { [note]: 'FAKE 改過' }, version: row.version });
  assert.equal(changed.status, 200, changed.text);
  assert.deepEqual(tableRow.parse(changed.json).cells, { [note]: 'FAKE 改過', [other]: 'FAKE 別人寫的' });
  assert.equal((await t.taskRow(id)).data_level, 'confidential');
  const raised = [[t.ids.ann, { from: 'internal', to: 'confidential', cause: 'table' }]];
  assert.deepEqual(await raises(), raised);
  for (const [path, body] of [['/rows', { rows: [{ [openNote]: 'FAKE 往下' }] }],
    ['/rows/' + added.id, { cells: { [openNote]: 'FAKE 往下' }, version: added.version + 1 }]] as const) {
    const down = await tool('/' + open.id + path, body);
    assert.equal(down.status, 403, down.text);
    assert.equal(refusal(down.json), 'level_down');
  }

  const again = await tool('/' + table.id + '/rows/' + row.id, { cells: { [note]: 'FAKE 再改' }, version: row.version + 1 });
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(await raises(), raised, 'already at that level: no second record');
});

void test('a change whose task cannot be raised answers 500 without a cell, at the current version and at an old one', async () => {
  const { t, closed, task } = await setup();
  const { id, tool, raises } = await task('A2');
  const note = closed.columns[0]?.id ?? '';
  const row = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + closed.id + '/rows', { rows: [{ [note]: 'FAKE 機密' }] }),
    201)).items[0];
  assert.ok(row);
  const change = () => tool('/' + closed.id + '/rows/' + row.id, { cells: { [note]: 'FAKE 改過' }, version: row.version });
  const failsToRaise = async (what: string) => {
    const before = await stored(t.tenantId);
    const seen = refusedRecords;
    refusing = 'task.level_raised';
    const failed = await change().finally(() => { refusing = null; });
    assert.equal(failed.status, 500, what + ': ' + failed.text);
    assert.equal(refusal(failed.json), 'INTERNAL', what);
    assert.ok(!failed.text.includes('FAKE'), what + ': no cell in the answer');
    assert.equal(refusedRecords, seen + 1, what + ': the raise is what failed');
    assert.deepEqual(await stored(t.tenantId), before, what + ': neither the change nor its audit record is stored');
    assert.equal((await t.taskRow(id)).data_level, 'internal', what);
  };
  await failsToRaise('current version');
  // Ann's own change makes the version that the Agent holds an old one.
  await t.ok(t.call('ann', '/tables/' + closed.id + '/rows/' + row.id, { cells: { [note]: 'FAKE 機密 2' }, version: row.version },
    'PATCH'), 200);
  await failsToRaise('old version');
  assert.deepEqual(await raises(), []);
  const stale = await change();
  assert.equal(stale.status, 409, stale.text);
  assert.equal(refusal(stale.json), 'stale_row');
  assert.equal((await t.taskRow(id)).data_level, 'confidential', 'control, the same call once the task can be raised');
});

void test('an answer going to a channel reads only tables every member there can read', async () => {
  const t = await world.tenant({ ann: 'core', amy: 'outer' });
  const table = async (level: string) =>
    tableDetail.parse(await t.ok(t.call('ann', '/tables', { name: 'FAKE ' + level, data_level: level, scope: 'tenant',
      columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
  const shared = await table('internal');
  const closed = await table('confidential');
  const personal = tableDetail.parse(await t.ok(t.call('ann', '/tables', { name: 'FAKE ann only', data_level: 'internal',
    scope: 'personal', columns: [] }), 201));
  const agent = await t.company('ann', { position: 'outer' });
  const room = await t.channel('ann', 'private', ['amy']);
  await t.ok(t.call('ann', '/channels/' + room.id + '/messages', { topic: 'FAKE', body: t.mention(agent) + ' 整理表格' }), 201);
  const bridge = await t.bridge('ann');
  const job = await t.until(async () => (await bridge.claim()) ?? undefined, 'claim the channel task');
  // FAKE: internal, the most an outer company agent may hold, so the internal tables are listed at all.
  await sql`update agent_tasks set data_level = 'internal' where tenant_id = ${t.tenantId} and id = ${job.task_id}`
    .execute(world.admin);
  const tool = (path: string, body: object = {}) => bridge.send('/tasks/' + job.task_id + '/tables' + path, body);

  // Ann can read all three; Amy (outer) only the internal company table. The channel answer gets only that one: Ann's
  // personal table is internal too, so it is the members' own read (not the level) that keeps it out.
  const listed = tableList.parse((await tool('/list')).json).items.map((item) => item.id);
  assert.deepEqual(listed.filter((tableId) => [shared.id, closed.id, personal.id].includes(tableId)), [shared.id]);
  assert.equal((await tool('/' + shared.id + '/query')).status, 200);
  assert.equal((await tool('/' + closed.id + '/query')).status, 404, 'Amy cannot read it, so the channel answer cannot');
  assert.equal((await tool('/' + personal.id + '/query')).status, 404, 'Ann\'s personal table stays out of a channel answer');
});

/** Everything the table tools may change: tables, columns, rows and their audit records. */
const stored = async (tenantId: string) => (await sql<{ everything: unknown }>`select jsonb_build_object(
    'tables', (select jsonb_agg(to_jsonb(t) order by t.id) from data_tables t where t.tenant_id = ${tenantId}),
    'columns', (select jsonb_agg(to_jsonb(c) order by c.id) from data_table_columns c where c.tenant_id = ${tenantId}),
    'rows', (select jsonb_agg(to_jsonb(r) order by r.id) from data_table_rows r where r.tenant_id = ${tenantId}),
    'audit', (select count(*) from audit_records a where a.tenant_id = ${tenantId} and a.action like 'table.%')) as everything`
  .execute(world.admin)).rows[0]?.everything;

void test('a run that may hold web search never reads a secret table; one that cannot search reads the same table', async () => {
  const { t, open, amys, bridge, task } = await setup();
  const closed = tableDetail.parse(await t.ok(t.call('ann', '/tables', { name: 'FAKE 絕密', data_level: 'secret', scope: 'tenant',
    columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
  const note = closed.columns[0]?.id ?? '';
  const row = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + closed.id + '/rows', { rows: [{ [note]: 'FAKE 絕密內容' }] }),
    201)).items[0];
  assert.ok(row);
  // A company agent that may itself read secret, asked in its own DM: no channel member and no agent level is in the
  // way, and the run is not local to Ann's computer, so web search alone decides.
  const company = await t.company('ann', { position: 'core', confirmer: 'bea' });
  /** What the claim recorded: only a run on the asker's own computer with their own agent is local, and it never searches. */
  const claimedLocal = async (id: string) => (await sql<{ claimed_local: boolean }>`select claimed_local from agent_tasks
    where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0]?.claimed_local;
  const refusedLikeAnyOther = async (tool: (path: string, body?: object) => Promise<{ status: number; text: string }>, when: string) => {
    // A query, an add and a change (at the current version and at a stale one: both would hand the row back) answer
    // exactly as for a table Ann cannot read and for one that does not exist: nothing says why.
    for (const [path, body] of [['/query', {}], ['/rows', { rows: [{}] }],
      ['/rows/' + row.id, { cells: {}, version: row.version }],
      ['/rows/' + row.id, { cells: {}, version: row.version + 1 }]] as const) {
      const [secret, unreadable, missing] = [await tool('/' + closed.id + path, body), await tool('/' + amys.id + path, body),
        await tool('/dt_' + 'x'.repeat(24) + path, body)].map(({ status, text }) => ({ status, text }));
      assert.equal(secret.status, 404, when + ' ' + path + ': ' + secret.text);
      assert.deepEqual(secret, unreadable, when + ' ' + path);
      assert.deepEqual(secret, missing, when + ' ' + path);
    }
  };
  const readsSecret = async (run: Awaited<ReturnType<typeof task>>, when: string) => {
    const read = await run.tool('/' + closed.id + '/query');
    assert.equal(read.status, 200, when + ': ' + read.text);
    assert.deepEqual(tableRowsPage.parse(read.json).items.map((item) => item.id), [row.id], when);
    assert.equal((await t.taskRow(run.id)).data_level, 'secret', when);
    assert.deepEqual(await run.raises(), [[t.ids.ann, { from: 'internal', to: 'secret', cause: 'table' }]], when);
  };

  await setExternalService(world.admin, audit, t.tenantId, 'web_search', true);
  const searching = await task('A2', company);
  assert.equal(await claimedLocal(searching.id), false, 'not a local run, so it may hold web search');
  await refusedLikeAnyOther(searching.tool, 'switch on');
  assert.equal((await searching.tool('/' + open.id + '/query')).status, 200, 'the limit is on the level, not on tables');
  const untouched = async (id: string, raises: () => Promise<unknown[]>) => {
    assert.equal((await t.taskRow(id)).data_level, 'internal');
    assert.deepEqual(await raises(), [], 'a refused read raises nothing');
    await bridge.complete(id, 'FAKE 完成');
  };
  await untouched(searching.id, searching.raises);

  // A second task, claimed with the switch still on: both rounds together are more calls than one task may make.
  const claimedBefore = await task('A2', company);
  assert.equal(await claimedLocal(claimedBefore.id), false, 'not a local run either');
  await setExternalService(world.admin, audit, t.tenantId, 'web_search', false);
  await refusedLikeAnyOther(claimedBefore.tool, 'switched off after the claim');
  await untouched(claimedBefore.id, claimedBefore.raises);

  // The same agent, asked the same way once the switch is off: nothing else was in the way.
  const offline = await task('A1', company);
  assert.equal(await claimedLocal(offline.id), false);
  await readsSecret(offline, 'switch off before the task');
  await bridge.complete(offline.id, 'FAKE 完成');

  // A local run never holds web search, whatever the switch says, so it reads the table.
  await setExternalService(world.admin, audit, t.tenantId, 'web_search', true);
  const local = await task('A1', await t.personal('ann'));
  assert.equal(await claimedLocal(local.id), true);
  await readsSecret(local, 'local run, switch on');
});

type Tenant = Awaited<ReturnType<typeof setup>>['t'];
const columnsLock = sql`lock table data_table_columns in access exclusive mode`;
const tablesLock = sql`lock table data_tables in access exclusive mode`;
const rowsLock = sql`lock table data_table_rows in access exclusive mode`;
const setLevel = (t: Tenant, id: string, level: string) =>
  sql`update data_tables set data_level = ${level} where tenant_id = ${t.tenantId} and id = ${id}`;

interface Answer { status: number; text: string; json: unknown }
type LockedWork = (tx: DbTransaction, waiting: (count?: number) => Promise<unknown>, pid: number) => Promise<void>;
/** A transaction as Ann. `waiting` returns once another connection (or `count`) waits for a lock that this one holds. */
const asAnn = (t: Tenant, work: LockedWork): Promise<void> =>
  world.admin.transaction().execute(async (tx) => {
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid, set_config('app.tenant_id', ${t.tenantId}, true),
      set_config('app.user_id', ${t.ids.ann}, true)`.execute(tx)).rows[0]?.pid;
    assert.ok(pid);
    await work(tx, (count = 1) => t.until(async () => await blockedBy(pid) >= count, 'a request that waits'), pid);
  });
const blockedBy = async (pid: number) => Number((await sql<{ n: string }>`select count(*) as n from pg_stat_activity
  where ${pid}::int = any(pg_blocking_pids(pid))`.execute(world.admin)).rows[0]?.n);
/** Whether `pid` waits behind `ahead`, so it gets the lock only after `ahead` and everyone queued before it. */
const behind = async (pid: number, ahead: number) => pid > 0 && (await sql<{ waits: boolean }>`select
  ${ahead}::int = any(pg_blocking_pids(${pid}::int)) as waits`.execute(world.admin)).rows[0]?.waits;

/** An internal table of Ann's with one row, changed once (so version 1 is an old one). It is company-wide, or as `where` says. */
async function changedTable(t: Tenant, name: string, where: object = { scope: 'tenant' }) {
  const table = tableDetail.parse(await t.ok(t.call('ann', '/tables', { name, data_level: 'internal', ...where,
    columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
  const note = table.columns[0]?.id ?? '';
  const added = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + table.id + '/rows', { rows: [{ [note]: 'FAKE 儲存格' }] }),
    201)).items[0];
  assert.ok(added);
  const row = tableRow.parse(await t.ok(t.call('ann', '/tables/' + table.id + '/rows/' + added.id,
    { cells: { [note]: 'FAKE 儲存格 2' }, version: added.version }, 'PATCH'), 200));
  return { id: table.id, note, row };
}

void test('a table raised while it is queried: the task is raised to the level its rows were read at', async () => {
  const { t, task } = await setup();
  const { id, tool, raises } = await task('A1');
  const table = await changedTable(t, 'FAKE 查詢時調高');
  const asked: Promise<Answer>[] = [];
  await asAnn(t, async (tx, waiting) => {
    // The query has read the level and waits for the columns, before it reads a row.
    await columnsLock.execute(tx);
    asked.push(tool('/' + table.id + '/query'));
    await waiting();
    await setLevel(t, table.id, 'confidential').execute(tx);
  });
  const [answer] = await Promise.all(asked);
  assert.ok(answer);
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(tableRowsPage.parse(answer.json).items.map((item) => item.id), [table.row.id]);
  assert.equal((await t.taskRow(id)).data_level, 'confidential', 'the rows were read at confidential, so the task is there too');
  assert.deepEqual(await raises(), [[t.ids.ann, { from: 'internal', to: 'confidential', cause: 'table' }]]);
});

/** The task was given words of a run that used the asker's computer. */
const localNotesOf = async (t: Tenant, id: string) => (await sql<{ local_notes_read: boolean }>`select local_notes_read from agent_tasks
  where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0].local_notes_read;
/** The table holds such words. */
const localTableOf = async (t: Tenant, id: string) => (await sql<{ from_local_notes: boolean }>`select from_local_notes from data_tables
  where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0].from_local_notes;

void test('a table that gets its mark of local words while it is queried marks the run with the rows that it is given', async () => {
  const { t, task } = await setup();
  // Before the columns are read, and between them and the rows.
  for (const [name, lock] of [['columns', columnsLock], ['rows', rowsLock]] as const) {
    // An agent of its own: the next task of the same conversation in direct messages takes over the mark of the one before it.
    const { id, tool } = await task('A1', await t.company('ann', { position: 'outer' }));
    const table = await changedTable(t, 'FAKE 查詢時加記號 ' + name);
    assert.equal(await localNotesOf(t, id), false, name + ': control, the task before the query');
    const asked: Promise<Answer>[] = [];
    await asAnn(t, async (tx, waiting) => {
      await lock.execute(tx);
      asked.push(tool('/' + table.id + '/query'));
      await waiting();
      await sql`update data_tables set from_local_notes = true where tenant_id = ${t.tenantId} and id = ${table.id}`.execute(tx);
    });
    const [answer] = await Promise.all(asked);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(tableRowsPage.parse(answer.json).items.map((item) => item.id), [table.row.id]);
    assert.equal(await localNotesOf(t, id), true, name);
  }
});

void test('the mark of local words is stored with the write or not at all', async () => {
  const { t, task } = await setup();
  const { id, tool } = await task('A2');
  await sql`update agent_tasks set local_notes_read = true where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
  for (const action of ['table.rows_added', 'table.row_updated']) {
    const table = await changedTable(t, 'FAKE 寫不成 ' + action, { scope: 'personal' });
    const write = () => action === 'table.rows_added' ? tool('/' + table.id + '/rows', { rows: [{ [table.note]: 'FAKE 新的' }] })
      : tool('/' + table.id + '/rows/' + table.row.id, { cells: { [table.note]: 'FAKE 改過' }, version: table.row.version });
    const before = await stored(t.tenantId);
    const seen = refusedRecords;
    refusing = action;
    const failed = await write().finally(() => { refusing = null; });
    assert.equal(failed.status, 500, action + ': ' + failed.text);
    assert.equal(refusedRecords, seen + 1, action + ': the record is what failed');
    assert.deepEqual(await stored(t.tenantId), before, action + ': neither the write nor the mark');
    const done = await write();
    assert.equal(done.status, action === 'table.rows_added' ? 201 : 200, done.text);
    assert.equal(await localTableOf(t, table.id), true, action + ': control, the same write once it can be recorded');
  }
});

void test('a table made secret while a run that may hold web search queries it: the same answer as for a missing table', async () => {
  const { t, task } = await setup();
  await setExternalService(world.admin, audit, t.tenantId, 'web_search', true);
  const { id, tool, raises } = await task('A1', await t.company('ann', { position: 'core', confirmer: 'bea' }));
  const table = await changedTable(t, 'FAKE 查詢時改絕密');
  assert.equal((await tool('/' + table.id + '/query')).status, 200, 'control, this run reads the table while it is internal');
  const asked: Promise<Answer>[] = [];
  await asAnn(t, async (tx, waiting) => {
    await columnsLock.execute(tx);
    asked.push(tool('/' + table.id + '/query'));
    await waiting();
    await setLevel(t, table.id, 'secret').execute(tx);
  });
  const [answer] = await Promise.all(asked);
  assert.ok(answer);
  const missing = await tool('/dt_' + 'x'.repeat(24) + '/query');
  assert.deepEqual([answer.status, answer.text], [404, missing.text]);
  assert.ok(!answer.text.includes('FAKE'), 'no cell in the answer');
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  assert.deepEqual(await raises(), []);
});

void test('a table whose level changes again while the query is repeated: CONFLICT without a row, and the task stays', async () => {
  const { t, task } = await setup();
  const { id, tool, raises } = await task('A1');
  const table = await changedTable(t, 'FAKE 連續調高');
  const asked: Promise<Answer>[] = [];
  const second: Promise<void>[] = [];
  await asAnn(t, async (first, waiting, firstPid) => {
    await columnsLock.execute(first);
    asked.push(tool('/' + table.id + '/query'));
    await waiting();
    // Queued behind the query's first read and ahead of its second.
    let queued = 0;
    second.push(asAnn(t, async (tx, waitingAgain, pid) => {
      queued = pid;
      await columnsLock.execute(tx);
      // An answer before that would be one read at the first change's level; the checks below refuse it.
      await Promise.race([waitingAgain(), ...asked]);
      await setLevel(t, table.id, 'secret').execute(tx);
    }));
    await t.until(() => behind(queued, firstPid), 'the second change to queue');
    await setLevel(t, table.id, 'confidential').execute(first);
  });
  await Promise.all(second);
  const [answer] = await Promise.all(asked);
  assert.ok(answer);
  assert.equal(answer.status, 409, answer.text);
  assert.equal(refusal(answer.json), 'CONFLICT');
  assert.ok(!answer.text.includes('FAKE'), 'no cell in the answer');
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  assert.deepEqual(await raises(), []);
});

void test('a table lowered only while the members of a channel are asked: not found for a channel answer, and no row', async () => {
  const { t, bridge } = await setup();
  const table = await changedTable(t, 'FAKE 查成員時調低');
  await t.ok(t.call('ann', '/tables/' + table.id, { data_level: 'confidential', expected_data_level: 'internal' }, 'PATCH'), 200);
  // A company agent that may itself read secret, in a private channel: only Amy's own access keeps the table out.
  const agent = await t.company('ann', { position: 'core', confirmer: 'bea' });
  const room = await t.channel('ann', 'private', ['amy']);
  await t.ok(t.call('ann', '/channels/' + room.id + '/messages', { topic: 'FAKE', body: t.mention(agent) + ' 整理表格' }), 201);
  const id = (await t.until(async () => (await bridge.claim()) ?? undefined, 'claim the channel task')).task_id;
  await sql`update agent_tasks set data_level = 'internal' where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
  const query = () => bridge.send('/tasks/' + id + '/tables/' + table.id + '/query', {});
  const missing = await bridge.send('/tasks/' + id + '/tables/dt_' + 'x'.repeat(24) + '/query', {});
  assert.equal(missing.status, 404, missing.text);
  const raises = async () => (await t.auditRows('task.level_raised')).filter((entry) => entry.object_id === id);
  const before = await raises();

  const asked: Promise<Answer>[] = [];
  const changes: Promise<void>[] = [];
  /** Takes the tables after everyone who waits for them now; returns once it is in the queue. */
  const queue = async (ahead: number, work: LockedWork) => {
    let queued = 0;
    changes.push(asAnn(t, async (tx, waiting, pid) => {
      queued = pid;
      await tablesLock.execute(tx);
      await work(tx, waiting, pid);
    }));
    await t.until(() => behind(queued, ahead), 'the next change to queue');
  };
  // Nothing else may read the tables meanwhile, so only the query is in the queue.
  await world.sync.withRetryPaused(async () => {
    await asAnn(t, async (first, waiting, firstPid) => {
      await tablesLock.execute(first);
      asked.push(query());
      await waiting();
      // The query reads the table at confidential, then asks for Ann and for Amy, who both wait for the first change.
      await queue(firstPid, async (lower, members, lowerPid) => {
        await members(2);
        await setLevel(t, table.id, 'internal').execute(lower);
        // Both are answered at internal. The table is back at confidential before the query can read a row.
        await queue(lowerPid, async (restore) => { await setLevel(t, table.id, 'confidential').execute(restore); });
      });
    });
    for (const change of changes) await change;
  });
  const [answer] = await Promise.all(asked);
  assert.ok(answer);
  assert.deepEqual([answer.status, answer.text], [404, missing.text]);
  assert.ok(!answer.text.includes('FAKE'), 'no cell in the answer');
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  assert.deepEqual(await raises(), before, 'no record of a raise');

  // Control: once Amy may read confidential too, the same query is answered, so nothing else was in the way.
  await t.setTier('amy', 'core');
  const shared = await query();
  assert.equal(shared.status, 200, shared.text);
  assert.deepEqual(tableRowsPage.parse(shared.json).items.map((item) => item.id), [table.row.id]);
});

interface Cell { row: string; note: string }
for (const { what, call, then } of [
  { what: 'a change at an old version', then: 409, call: ({ row, note }: Cell) =>
    ['/rows/' + row, { cells: { [note]: 'FAKE 新' }, version: 1 }] as const },
  { what: 'a change at the current version', then: 200, call: ({ row, note }: Cell) =>
    ['/rows/' + row, { cells: { [note]: 'FAKE 新' }, version: 2 }] as const },
  { what: 'an add', then: 201, call: ({ note }: Cell) => ['/rows', { rows: [{ [note]: 'FAKE 新' }] }] as const },
]) {
  void test('a table raised while an Agent writes, ' + what + ': CONFLICT without a row, and nothing is written', async () => {
    const { t, task } = await setup();
    const { id, tool, raises } = await task('A2');
    const table = await changedTable(t, 'FAKE 寫入時調高');
    const rows = async () => (await sql`select * from data_table_rows where tenant_id = ${t.tenantId} and table_id = ${table.id}
      order by id`.execute(world.admin)).rows;
    const before = await rows();
    const [path, body] = call({ row: table.row.id, note: table.note });
    const asked: Promise<Answer>[] = [];
    await asAnn(t, async (tx, waiting) => {
      // Not committed: the write still finds the table internal, then waits for the table's own row.
      await setLevel(t, table.id, 'confidential').execute(tx);
      asked.push(tool('/' + table.id + path, body));
      await waiting();
    });
    const [answer] = await Promise.all(asked);
    assert.ok(answer);
    assert.equal(answer.status, 409, answer.text);
    assert.equal(refusal(answer.json), 'CONFLICT', answer.text);
    assert.ok(!answer.text.includes('FAKE'), 'no cell in the answer');
    assert.deepEqual(await rows(), before, 'nothing written');
    assert.equal((await t.taskRow(id)).data_level, 'internal');
    assert.deepEqual(await raises(), []);
    // Control: the same call once the level stands is answered as usual (the old version with the current row).
    const again = await tool('/' + table.id + path, body);
    assert.equal(again.status, then, again.text);
    if (then === 409) assert.equal(refusal(again.json), 'stale_row');
  });
}

void test('an Agent can never archive a table, change its level or remove a column, whoever asks', async () => {
  const t = await world.tenant({ ann: 'core', amy: 'outer' });
  const room = await t.channel('ann', 'private', ['amy']);
  const table = tableDetail.parse(await t.ok(t.call('ann', '/tables', { name: 'FAKE 頻道表', data_level: 'internal', scope: 'channel',
    channel_id: room.id, columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
  const column = table.columns[0]?.id ?? '';
  const row = tableRowList.parse(await t.ok(t.call('ann', '/tables/' + table.id + '/rows', { rows: [{ [column]: 'FAKE 1' }] }),
    201)).items[0];
  assert.ok(row);
  // One company agent for both who ask.
  const agent = await t.company('ann', { position: 'outer' });
  // Ann owns the table and may do all three herself; Amy writes rows as a channel member and may do none of them.
  for (const who of ['ann', 'amy'] as const) {
    const bridge = await t.bridge(who);
    const sent = await t.askDm(who, agent.id, 'FAKE 整理表格', { action_level: 'A1' });
    const id = sent.task?.id ?? '';
    await t.until(async () => (await bridge.claim())?.task_id === id, 'claim');
    const asked = await bridge.events(id, [{ type: 'level_raise_request', to_level: 'A2', reason: 'FAKE 要寫表格' }]);
    assert.equal(asked.results[0]?.outcome, 'pending', asked.text);
    const raise = (await sql<{ id: string }>`select id from level_raises where tenant_id = ${t.tenantId} and task_id = ${id}`
      .execute(world.admin)).rows[0]?.id ?? '';
    await t.ok(t.call(who, '/level-raises/' + raise, { decision: 'approve' }), 200);
    const tools = '/tasks/' + id + '/tables';
    const added = await bridge.send(tools + '/' + table.id + '/rows', { rows: [{ [column]: 'FAKE ' + who }] });
    assert.equal(added.status, 201, 'control, the same task does write rows: ' + added.text);

    const before = await stored(t.tenantId);
    const manage = [
      ['PATCH', '/' + table.id, { archived: true }], ['PATCH', '/' + table.id, { data_level: 'public' }],
      ['PATCH', '/' + table.id, { data_level: 'confidential' }], ['DELETE', '/' + table.id + '/columns/' + column, undefined],
    ] as const;
    for (const [method, path, body] of manage) {
      const what = who + ' ' + method + ' ' + JSON.stringify(body ?? path);
      // No tool does it: nothing below the task answers, so the call reaches the check for a person's sign-in (401).
      for (const as of new Set([method, 'POST'])) {
        assert.equal((await bridge.request(as, '/bridge' + tools + path, body ?? {})).status, 401, what + ' as a tool, ' + as);
      }
      // The path that people use asks for the same sign-in, and a Bridge's token is not one.
      assert.equal((await bridge.request(method, '/tables' + path, body)).status, 401, what + ' as its asker');
    }
    // A write tool takes cells and nothing else, so a table's settings cannot ride along.
    const mixed = await bridge.send(tools + '/' + table.id + '/rows/' + row.id,
      { cells: { [column]: 'FAKE x' }, version: row.version, archived: true, data_level: 'public' });
    assert.equal(mixed.status, 400, mixed.text);
    assert.deepEqual(await stored(t.tenantId), before, who + ': nothing changed');
  }
  // Control: the same actions on the same table, by the people. Amy is refused, Ann is not.
  for (const body of [{ archived: true }, { data_level: 'confidential', expected_data_level: 'internal' }]) {
    assert.equal((await t.call('amy', '/tables/' + table.id, body, 'PATCH')).status, 403, JSON.stringify(body));
  }
  assert.equal((await t.call('amy', '/tables/' + table.id + '/columns/' + column, undefined, 'DELETE')).status, 403);
  await t.ok(t.call('ann', '/tables/' + table.id + '/columns/' + column, undefined, 'DELETE'), 204);
  await t.ok(t.call('ann', '/tables/' + table.id, { archived: true }, 'PATCH'), 200);
});

void test('read limit: the list and query of an Agent count as reads of its asker, 429 past it; others and writes go on', async () => {
  const { t, open, task } = await setup();
  const { tool } = await task('A2');
  const own = () => t.call('ann', '/tables/' + open.id + '/rows/query', {});
  strict.read = slidingWindowLimiter(3, 60_000);
  try {
    // Two reads of the Agent and one of Ann herself use up the one limit they share.
    for (const read of [() => tool('/list'), () => tool('/' + open.id + '/query'), own]) assert.equal((await read()).status, 200);
    for (const read of [() => tool('/list'), () => tool('/' + open.id + '/query'), own]) {
      const limited = await read();
      assert.equal(limited.status, 429, JSON.stringify(limited.json));
      assert.equal(refusal(limited.json), 'RATE_LIMITED');
    }
    assert.equal((await t.call('amy', '/tables/' + open.id + '/rows/query', {})).status, 200, 'someone else');
    assert.equal((await tool('/' + open.id + '/rows', { rows: [{}] })).status, 201, 'a write is not counted as a read');
  } finally { delete strict.read; }
});

void test('write limit: the writes of an Agent count as writes of its asker, 429 past it and nothing changes; others and reads go on', async () => {
  const { t, open, amys, task } = await setup();
  const { tool } = await task('A2');
  const note = open.columns[0]?.id ?? '';
  const create = () => tool('/create', { name: 'FAKE agent', data_level: 'internal', scope: 'personal', columns: [] });
  const insert = () => tool('/' + open.id + '/rows', { rows: [{ [note]: 'FAKE 1' }] });
  strict.post = slidingWindowLimiter(3, 60_000);
  try {
    assert.equal((await create()).status, 201);
    const added = await insert();
    assert.equal(added.status, 201, added.text);
    const row = tableRowList.parse(added.json).items[0];
    assert.ok(row);
    const update = (version: number) =>
      tool('/' + open.id + '/rows/' + row.id, { cells: { [note]: 'FAKE v' + String(version) }, version });
    assert.equal((await update(row.version)).status, 200);
    const before = await stored(t.tenantId);
    const own = () => t.call('ann', '/tables/' + open.id + '/rows', { rows: [{ [note]: 'FAKE ann' }] });
    for (const write of [create, insert, () => update(row.version + 1), own]) {
      const limited = await write();
      assert.equal(limited.status, 429, JSON.stringify(limited.json));
      assert.equal(refusal(limited.json), 'RATE_LIMITED');
    }
    assert.deepEqual(await stored(t.tenantId), before, 'a refused write changes nothing');
    assert.equal((await t.call('amy', '/tables/' + amys.id + '/rows', { rows: [{}] })).status, 201, 'someone else');
    assert.equal((await tool('/' + open.id + '/query')).status, 200, 'a read is not counted as a write');
  } finally { delete strict.post; }
});

void test('audit store down: every Agent write answers 500 and stores nothing; with the store back the same call works', async () => {
  const { t, open, task } = await setup();
  const { tool } = await task('A2');
  const note = open.columns[0]?.id ?? '';
  const write = async (what: string, path: string, body: object, done: number) => {
    const before = await stored(t.tenantId);
    const seen = refusedRecords;
    refusing = 'table.';
    const failed = await tool(path, body).finally(() => { refusing = null; });
    assert.equal(failed.status, 500, what + ': ' + failed.text);
    assert.equal(refusal(failed.json), 'INTERNAL', what);
    assert.ok(!failed.text.includes('FAKE'), what + ': no name or cell in the answer');
    assert.equal(refusedRecords, seen + 1, what + ': the audit record is what failed');
    assert.deepEqual(await stored(t.tenantId), before, what + ': nothing stored');
    const worked = await tool(path, body);
    assert.equal(worked.status, done, what + ': ' + worked.text);
    assert.notDeepEqual(await stored(t.tenantId), before, what + ': control, the same call stores something');
    return worked.json;
  };
  await write('create', '/create', { name: 'FAKE agent', data_level: 'internal', scope: 'personal', columns: [] }, 201);
  const row = tableRowList.parse(await write('insert', '/' + open.id + '/rows', { rows: [{ [note]: 'FAKE 1' }] }, 201)).items[0];
  assert.ok(row);
  await write('update', '/' + open.id + '/rows/' + row.id, { cells: { [note]: 'FAKE 2' }, version: row.version }, 200);
});

const missingTable = '/dt_' + 'x'.repeat(24) + '/query';

void test('a query answers with the columns, so an Agent can add to a table it has never seen; people get rows only', async () => {
  const { t, amys, closed, task } = await setup();
  const { id, tool, raises } = await task('A2');
  const theirs = tableDetail.parse(await t.ok(t.call('bea', '/tables', { name: 'FAKE bea 的空表', data_level: 'internal', scope: 'tenant',
    columns: [{ name: 'FAKE 狀態', kind: 'select', options: { choices: ['FAKE 開', 'FAKE 關'] }, position: 1, required: true },
      { name: 'FAKE 說明', kind: 'text', position: 0 }] }), 201));
  const empty = await tool('/' + theirs.id + '/query');
  assert.equal(empty.status, 200, empty.text);
  const page = tableQaPage.parse(empty.json);
  assert.deepEqual([page.items, page.total, page.next_cursor], [[], 0, null]);
  assert.deepEqual(page.columns, theirs.columns, 'ids, names, kinds, options and which are required, in the order of the table');
  assert.equal(page.columns.length, 2);
  // Only what the answer holds is used for the add.
  const row = Object.fromEntries(page.columns.map((column) => [column.id, column.options?.choices[0] ?? 'FAKE 代理寫的']));
  const added = await tool('/' + theirs.id + '/rows', { rows: [row] });
  assert.equal(added.status, 201, added.text);
  const read = tableQaPage.parse((await tool('/' + theirs.id + '/query')).json);
  assert.deepEqual(read.items.map((item) => item.cells), [row]);
  assert.deepEqual(read.columns, theirs.columns);
  const own = await t.ok(t.call('ann', '/tables/' + theirs.id + '/rows/query', {}), 200) as object;
  assert.deepEqual(Object.keys(own).sort(), ['items', 'next_cursor', 'total'], 'the route that people use stays as it was');

  // What the columns are called is content too: an empty confidential table raises the task like one with rows.
  assert.deepEqual(await raises(), []);
  const secret = tableQaPage.parse((await tool('/' + closed.id + '/query')).json);
  assert.deepEqual([secret.items, secret.columns], [[], closed.columns]);
  assert.equal((await t.taskRow(id)).data_level, 'confidential');
  assert.deepEqual(await raises(), [[t.ids.ann, { from: 'internal', to: 'confidential', cause: 'table' }]]);

  const [hidden, missing] = [await tool('/' + amys.id + '/query'), await tool(missingTable)];
  assert.deepEqual([hidden.status, hidden.text], [404, missing.text], 'a table Ann cannot read is one that does not exist');
});

void test('a query whose task cannot be raised answers 500 without a row or the name of a column', async () => {
  const { t, closed, task } = await setup();
  const { id, tool, raises } = await task('A1');
  const note = closed.columns[0]?.id ?? '';
  const query = () => tool('/' + closed.id + '/query');
  const failsToRaise = async (what: string) => {
    const seen = refusedRecords;
    refusing = 'task.level_raised';
    const failed = await query().finally(() => { refusing = null; });
    assert.equal(failed.status, 500, what + ': ' + failed.text);
    assert.equal(refusal(failed.json), 'INTERNAL', what);
    assert.ok(!failed.text.includes('FAKE') && !failed.text.includes(note), what + ': nothing of the table in the answer');
    assert.equal(refusedRecords, seen + 1, what + ': the raise is what failed');
    assert.equal((await t.taskRow(id)).data_level, 'internal', what);
  };
  await failsToRaise('an empty table');
  await t.ok(t.call('ann', '/tables/' + closed.id + '/rows', { rows: [{ [note]: 'FAKE 機密' }] }), 201);
  await failsToRaise('a table with a row');
  assert.deepEqual(await raises(), []);
  const answer = await query();
  assert.equal(answer.status, 200, 'control, the same call once the task can be raised: ' + answer.text);
  assert.deepEqual(tableQaPage.parse(answer.json).columns.map((column) => column.name), ['FAKE note']);
  assert.equal((await t.taskRow(id)).data_level, 'confidential');
});

void test('columns read while a table was confidential never come with rows read once it is internal again', async () => {
  const { t, task } = await setup();
  const { id, tool, raises } = await task('A1');
  const table = await changedTable(t, 'FAKE 欄位與列不同級');
  const rename = (name: string) => sql`update data_table_columns set name = ${name}
    where tenant_id = ${t.tenantId} and table_id = ${table.id} and id = ${table.note}`;
  const asked: Promise<Answer>[] = [];
  await asAnn(t, async (second, waitingForRows) => {
    await rowsLock.execute(second);
    await asAnn(t, async (first, waitingForColumns) => {
      await columnsLock.execute(first);
      asked.push(tool('/' + table.id + '/query'));
      await waitingForColumns();
      await setLevel(t, table.id, 'confidential').execute(first);
      await rename('FAKE 機密欄名').execute(first);
    });
    // The query has read the columns at confidential and waits for the rows.
    await waitingForRows();
    await setLevel(t, table.id, 'internal').execute(second);
    await rename('FAKE note').execute(second);
  });
  const [answer] = await Promise.all(asked);
  assert.ok(answer);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(!answer.text.includes('FAKE 機密欄名'), 'the name that the column had while the table was confidential');
  const page = tableQaPage.parse(answer.json);
  assert.deepEqual([page.columns.map((column) => column.name), page.items.map((item) => item.id)], [['FAKE note'], [table.row.id]]);
  assert.equal((await t.taskRow(id)).data_level, 'internal');
  assert.deepEqual(await raises(), []);
});

/**
 * A write tool call that the server has let in (it counted the call) and whose body it waits for: `change` runs there,
 * so it always comes after the task was first checked and before the transaction that writes.
 */
async function changedBeforeBody(t: Tenant, token: string, taskId: string, path: string, body: object,
  change: () => Promise<unknown>): Promise<Answer> {
  const calls = () => t.count(sql`select tool_calls as n from agent_tasks where tenant_id = ${t.tenantId} and id = ${taskId}`);
  const before = await calls();
  const payload = Buffer.from(JSON.stringify(body));
  const call = request('http://' + world.base + '/api/bridge/tasks/' + taskId + '/tables' + path, { method: 'POST', agent: false,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': payload.length } });
  const answered = new Promise<IncomingMessage>((resolve, reject) => { call.once('response', resolve); call.once('error', reject); });
  // Looked at below; without this a call given up early would count as an unhandled failure.
  answered.catch(() => undefined);
  try {
    call.flushHeaders();
    await t.until(async () => await calls() > before, 'the server to let the call in');
    await change();
    call.end(payload);
    const response = await answered;
    const answer = await text(response);
    return { status: response.statusCode ?? 0, text: answer, json: JSON.parse(answer) as unknown };
  } catch (error) {
    call.destroy();
    throw error;
  }
}

/** Each write tool once: a new table, a new row and a change at the current version. */
const eachWrite = ({ id, note, row }: Awaited<ReturnType<typeof changedTable>>) => [
  { what: 'create', path: '/create', done: 201, body: { name: 'FAKE 代理的新表', data_level: 'internal', scope: 'personal', columns: [] } },
  { what: 'insert', path: '/' + id + '/rows', done: 201, body: { rows: [{ [note]: 'FAKE 新列' }] } },
  { what: 'update', path: '/' + id + '/rows/' + row.id, done: 200, body: { cells: { [note]: 'FAKE 改過' }, version: row.version } },
] as const;

/**
 * A task of Ann's that answers in a channel, at A2, with two tables that every member of the channel may read: one of the
 * whole company, and one of the channel or of Ann alone. For the personal table Ann is the only member.
 */
async function channelTask(visibility: 'public' | 'private', scope: 'channel' | 'personal') {
  const { t, bridge } = await setup();
  const agent = await t.company('ann', { position: 'outer' });
  const others = scope === 'channel' ? ['amy' as const] : [];
  const room = await t.channel('ann', visibility, others);
  const company = await changedTable(t, 'FAKE 全公司表');
  const narrow = await changedTable(t, 'FAKE 較窄的表', { scope, ...(scope === 'channel' && { channel_id: room.id }) });
  for (const who of ['ann', ...others] as const) {
    for (const table of [company, narrow]) await t.ok(t.call(who, '/tables/' + table.id), 200);
  }
  await t.ok(t.call('ann', '/channels/' + room.id + '/messages', { topic: 'FAKE', body: t.mention(agent) + ' 整理表格' }), 201);
  const id = (await t.until(async () => (await bridge.claim()) ?? undefined, 'claim the channel task')).task_id;
  // FAKE: the level of both tables, and A2, which a channel task does not start with: only the channel is in the way.
  await sql`update agent_tasks set data_level = 'internal', action_ceiling = 'A2' where tenant_id = ${t.tenantId} and id = ${id}`
    .execute(world.admin);
  const tool = (path: string, body: object = {}): Promise<Answer> => bridge.send('/tasks/' + id + '/tables' + path, body);
  const listed = async () => tableList.parse((await tool('/list')).json).items.map((item) => item.id);
  /**
   * The table is listed, its row is read, and a row is added and changed. `writable` false: both writes are refused, as
   * for a task that has read a table not open to the whole company (table-tools-personal-only.integration.ts).
   */
  const works = async (table: typeof company, what: string, writable = true) => {
    assert.ok((await listed()).includes(table.id), what + ': listed');
    const page = await tool('/' + table.id + '/query');
    assert.equal(page.status, 200, what + ': ' + page.text);
    assert.deepEqual(tableQaPage.parse(page.json).items.map((item) => item.id), [table.row.id], what);
    for (const write of eachWrite(table).filter((one) => one.what !== 'create')) {
      const answer = await tool(write.path, write.body);
      if (writable) assert.equal(answer.status, write.done, what + ', ' + write.what + ': ' + answer.text);
      else assert.deepEqual([answer.status, refusal(answer.json)], [403, 'personal_only'], what + ', ' + write.what + ': ' + answer.text);
    }
  };
  return { t, company, narrow, tool, listed, works };
}

void test('a run claimed on the computer of its asker writes to the asker\'s own personal tables only', async () => {
  const { t, open, task } = await setup();
  const personal = await changedTable(t, 'FAKE 安自己的表', { scope: 'personal' });
  const { id, tool, local } = await task('A2', await t.personal('ann'));
  // Both come from the claim; the test sets neither.
  assert.equal(local, true, 'the Bridge got it as a local run');
  assert.deepEqual((await sql`select local_touched, limited_touched from agent_tasks where tenant_id = ${t.tenantId}
    and id = ${id}`.execute(world.admin)).rows, [{ local_touched: true, limited_touched: false }]);
  const before = await stored(t.tenantId);
  for (const [what, path, body] of [
    ['create', '/create', { name: 'FAKE 代理的新表', data_level: 'internal', scope: 'tenant', columns: [] }],
    ['insert', '/' + open.id + '/rows', { rows: [{ [open.columns[0]?.id ?? '']: 'FAKE 新列' }] }],
  ] as const) {
    const answer = await tool(path, body);
    assert.deepEqual([answer.status, refusal(answer.json)], [403, 'personal_only'], what + ': ' + answer.text);
  }
  assert.deepEqual(await stored(t.tenantId), before, 'nothing written');
  for (const { what, path, body, done } of eachWrite(personal)) {
    const answer = await tool(path, body);
    assert.equal(answer.status, done, what + ', her own: ' + answer.text);
  }
});

void test('in a public channel an Agent uses company-wide tables only, also when every member can read a narrower one', async () => {
  for (const scope of ['channel', 'personal'] as const) {
    const { t, company, narrow, tool, listed, works } = await channelTask('public', scope);
    assert.ok(!(await listed()).includes(narrow.id), scope + ': not listed');
    const before = await stored(t.tenantId);
    const { note, row } = narrow;
    // A query, an add and a change (at the current version and at an old one: both would hand the row back).
    for (const [path, body] of [['/query', {}], ['/rows', { rows: [{ [note]: 'FAKE 新列' }] }],
      ['/rows/' + row.id, { cells: { [note]: 'FAKE 改過' }, version: row.version }],
      ['/rows/' + row.id, { cells: { [note]: 'FAKE 改過' }, version: 1 }]] as const) {
      const [answer, missing] = [await tool('/' + narrow.id + path, body), await tool('/dt_' + 'x'.repeat(24) + path, body)];
      assert.equal(missing.status, 404, missing.text);
      assert.deepEqual([answer.status, answer.text], [404, missing.text], scope + ' ' + path + ': as for a table that does not exist');
    }
    assert.deepEqual(await stored(t.tenantId), before, scope + ': nothing written');
    await works(company, scope + ', the company-wide table');
  }
});

void test('in a private channel an Agent uses every table that all its members can read', async () => {
  for (const scope of ['channel', 'personal'] as const) {
    const { company, narrow, works } = await channelTask('private', scope);
    // Listing the narrower table marks the task: from then on only Ann's own personal table takes a row.
    await works(narrow, scope, scope === 'personal');
    await works(company, scope + ', the company-wide table', false);
  }
});

void test('a task that read confidential data while its write came in: a new table is confidential, no internal table is written', async () => {
  const { t, closed, bridge, task } = await setup();
  const table = await changedTable(t, 'FAKE 寫入前讀機密');
  for (const { what, path, body } of eachWrite(table)) {
    const { id, tool } = await task('A2', await t.company('ann', { position: 'core', confirmer: 'bea' }));
    const before = await stored(t.tenantId);
    const answer = await changedBeforeBody(t, bridge.token, id, path, body, async () => {
      const read = await tool('/' + closed.id + '/query');
      assert.equal(read.status, 200, read.text);
      assert.equal((await t.taskRow(id)).data_level, 'confidential');
    });
    if (what === 'create') {
      assert.equal(answer.status, 201, answer.text);
      const made = tableDetail.parse(answer.json);
      assert.equal(made.data_level, 'confidential', 'the level of the task as it is when the table is made');
      assert.deepEqual((await t.auditRows('table.created')).filter((entry) => entry.object_id === made.id)
        .map((entry) => (entry.metadata as { data_level?: string }).data_level), ['confidential']);
    } else {
      assert.deepEqual([answer.status, refusal(answer.json)], [403, 'level_down'], what + ': ' + answer.text);
      assert.deepEqual(await stored(t.tenantId), before, what + ': nothing written');
    }
    await t.ok(t.call('ann', '/tasks/' + id + '/cancel', {}), 200);
  }
});

type Change = (t: Tenant, taskId: string) => Promise<unknown>;
for (const { when, status, code, change } of [
  { when: 'was cancelled', status: 409, code: 'CONFLICT', change: (t, taskId) =>
    t.ok(t.call('ann', '/tasks/' + taskId + '/cancel', {}), 200) },
  // FAKE: the rest is set directly; what counts is what the write finds.
  { when: 'went to another Bridge', status: 404, code: 'NOT_FOUND', change: (t, taskId) =>
    sql`update agent_tasks set claimed_by_bridge = (select id from bridges where tenant_id = ${t.tenantId}
      and owner_id = ${t.ids.bea}) where tenant_id = ${t.tenantId} and id = ${taskId}`.execute(world.admin) },
  { when: 'lost its A2', status: 403, code: 'needs_level', change: (t, taskId) =>
    sql`update agent_tasks set action_ceiling = 'A1' where tenant_id = ${t.tenantId} and id = ${taskId}`.execute(world.admin) },
  { when: 'became a planning task', status: 403, code: 'FORBIDDEN', change: (t, taskId) =>
    sql`update agent_tasks set origin = 'staff_plan' where tenant_id = ${t.tenantId} and id = ${taskId}`.execute(world.admin) },
  { when: 'had its Bridge revoked', status: 401, code: 'UNAUTHORIZED', change: (t, taskId) =>
    sql`update bridges set revoked_at = now() where tenant_id = ${t.tenantId}
      and id = (select claimed_by_bridge from agent_tasks where tenant_id = ${t.tenantId} and id = ${taskId})`.execute(world.admin) },
] satisfies { when: string; status: number; code: string; change: Change }[]) {
  void test('a task that ' + when + ' while its write came in writes nothing', async () => {
    const { t, bridge, task } = await setup();
    await t.bridge('bea');
    let on = bridge;
    for (const { what, path, body } of eachWrite(await changedTable(t, 'FAKE 寫入前'))) {
      const { id, raises } = await task('A2', await t.company('ann', { position: 'core', confirmer: 'bea' }), on);
      const before = await stored(t.tenantId);
      const answer = await changedBeforeBody(t, on.token, id, path, body, () => change(t, id));
      assert.deepEqual([answer.status, refusal(answer.json)], [status, code], what + ': ' + answer.text);
      assert.ok(!answer.text.includes('FAKE'), what + ': nothing of a table in the answer');
      assert.deepEqual(await stored(t.tenantId), before, what + ': nothing written');
      assert.deepEqual(await raises(), [], what);
      // FAKE: an ordinary task again, so that its asker can end it and the next one can start.
      await sql`update agent_tasks set origin = 'person' where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
      if (when !== 'was cancelled') await t.ok(t.call('ann', '/tasks/' + id + '/cancel', {}), 200);
      // A revoked Bridge stays revoked: the next task runs on a new one of Ann's.
      if (when === 'had its Bridge revoked') on = await t.bridge('ann');
    }
  });
}

void test('a task given words of a run on local files while its write came in writes to personal tables only', async () => {
  const { t, bridge, task } = await setup();
  const [company, own] = [await changedTable(t, 'FAKE 全公司的表'), await changedTable(t, 'FAKE 安自己的表', { scope: 'personal' })];
  const marks = async (id: string) => (await sql<{ local: boolean; limited: boolean; given: boolean }>`select local_touched as local,
      limited_touched as limited, local_notes_read as given
    from agent_tasks where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0];
  const writes = [
    ...eachWrite(company).map((write) => ({ ...write, personal: false,
      body: write.what === 'create' ? { ...write.body, scope: 'tenant' } : write.body })),
    ...eachWrite(own).map((write) => ({ ...write, personal: true })),
  ];
  for (const { what, path, body, done, personal } of writes) {
    const { id } = await task('A2', await t.company('ann', { position: 'core', confirmer: 'bea' }));
    const before = await stored(t.tenantId);
    assert.deepEqual(await marks(id), { local: false, limited: false, given: false }, what + ': the task before the write');
    const answer = await changedBeforeBody(t, bridge.token, id, path, body, () =>
      // FAKE: the mark is set directly; what counts is what the write finds.
      sql`update agent_tasks set local_notes_read = true where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin));
    if (personal) {
      assert.equal(answer.status, done, what + ', personal: ' + answer.text);
    } else {
      assert.deepEqual([answer.status, refusal(answer.json)], [403, 'personal_only'], what + ', company-wide: ' + answer.text);
      assert.deepEqual(await stored(t.tenantId), before, what + ': nothing written');
      assert.deepEqual(await marks(id), { local: false, limited: false, given: true }, what + ': it has that mark alone');
    }
    await t.ok(t.call('ann', '/tasks/' + id + '/cancel', {}), 200);
  }
});

void test('a write whose body comes late is done as usual when its task is as it was', async () => {
  const { t, bridge, task } = await setup();
  const { id } = await task('A2');
  for (const { what, path, body, done } of eachWrite(await changedTable(t, 'FAKE 慢慢寫'))) {
    const answer = await changedBeforeBody(t, bridge.token, id, path, body, () => Promise.resolve());
    assert.equal(answer.status, done, what + ': ' + answer.text);
  }
});

void test('a new table above what the answer may hold: the same 404 whether or not its name is taken, and nothing is stored', async () => {
  const { t, bridge, task } = await setup();
  // Ann's own secret table. The agent may hold internal at most, and so may what it answers to her or to a channel.
  const taken = 'FAKE 絕密專案';
  await t.ok(t.call('ann', '/tables', { name: taken, data_level: 'secret', scope: 'tenant', columns: [] }), 201);
  const agent = await t.company('ann', { position: 'outer' });
  const direct = await task('A2', agent);
  /** `companyWide` false: at a level that the answer may hold, a table for the whole company is refused as well. */
  const refusedAlike = async (tool: (path: string, body?: object) => Promise<Answer>, where: string, companyWide = true) => {
    const missing = await tool(missingTable);
    assert.equal(missing.status, 404, where + ': ' + missing.text);
    const records = () => t.count(sql`select count(*) as n from audit_records where tenant_id = ${t.tenantId}`);
    const before = [await stored(t.tenantId), await records()];
    for (const level of ['secret', 'confidential']) {
      for (const name of [taken, 'FAKE 沒人用的名字']) {
        const answer = await tool('/create', { name, data_level: level, scope: 'tenant', columns: [] });
        assert.deepEqual([answer.status, answer.text], [404, missing.text], where + ' ' + level + ' ' + name);
      }
    }
    assert.deepEqual([await stored(t.tenantId), await records()], before, where + ': no table and no record');
    const create = (name: string) => tool('/create', { name, data_level: 'internal', scope: 'tenant', columns: [] });
    const made = await create('FAKE ' + where);
    if (companyWide) assert.equal(made.status, 201, where + ', control, at a level that the answer may hold: ' + made.text);
    else {
      assert.deepEqual([made.status, refusal(made.json)], [403, 'personal_only'], where + ', at a level that the answer may hold: ' + made.text);
      const named = await create(taken);
      assert.deepEqual([named.status, named.text], [made.status, made.text], where + ': the same when the name is taken');
      assert.deepEqual([await stored(t.tenantId), await records()], before, where + ': still no table and no record');
    }
  };
  await refusedAlike(direct.tool, 'direct message');
  await bridge.complete(direct.id, 'FAKE 完成');

  // A task of a channel that is not public makes no table for the whole company, at any level.
  for (const visibility of ['public', 'private'] as const) {
    const room = await t.channel('ann', visibility, ['bea']);
    await t.ok(t.call('ann', '/channels/' + room.id + '/messages', { topic: 'FAKE', body: t.mention(agent) + ' 整理表格' }), 201);
    const id = (await t.until(async () => (await bridge.claim()) ?? undefined, 'claim the channel task')).task_id;
    // FAKE: A2, which a channel task does not start with, so that its level and its channel are all that is in the way.
    await sql`update agent_tasks set data_level = 'internal', action_ceiling = 'A2' where tenant_id = ${t.tenantId} and id = ${id}`
      .execute(world.admin);
    await refusedAlike((path, body = {}) => bridge.send('/tasks/' + id + '/tables' + path, body), visibility + ' channel',
      visibility === 'public');
    await bridge.complete(id, 'FAKE 完成');
  }
});

void test('migration 167 marks every old task that has a knowledge level, in every workspace, and changes nothing else', async () => {
  const tenants = [await world.tenant({ ann: 'core' }), await world.tenant({ ann: 'core' })];
  const marked: string[] = [];
  const others: string[] = [];
  for (const t of tenants) {
    const agent = await t.personal('ann');
    for (const level of ['internal', 'confidential', null]) {
      const id = (await t.askDm('ann', agent.id, 'FAKE 舊工作', { action_level: 'A1' })).task?.id;
      assert.ok(id);
      // FAKE: a row as it was before the column: a level from the knowledge base or Drive, or none, and no mark.
      await sql`update agent_tasks set kb_level = ${level}, kb_read = false where tenant_id = ${t.tenantId} and id = ${id}`
        .execute(world.admin);
      (level ? marked : others).push(id);
    }
  }
  const ids = [...marked, ...others];
  // The statements that fill the old rows, as the migration has them; the column itself is there already.
  const fill = readFileSync(new URL('../migrations/167-task-kb-read.sql', import.meta.url), 'utf8').replaceAll(/^--.*$/gm, '')
    .split(';').map((statement) => statement.trim()).filter((statement) => statement && !/^(?:alter table|grant) /i.test(statement));
  const read = async (tx: DbTransaction) => (await sql<{ id: string; kb_read: boolean; rest: unknown }>`select t.id, t.kb_read,
    to_jsonb(t) - 'kb_read' as rest from agent_tasks t where t.id = any(${ids}::text[]) order by t.id collate "C"`.execute(tx)).rows;
  const undo = new Error('roll back');
  /** Runs the statements, then looks; nothing stays, so the file's other tests see no difference. */
  const filled = async (as: 'the migration' | 'the app', look: (tx: DbTransaction) => Promise<void>) => {
    await assert.rejects(world.admin.transaction().execute(async (tx) => {
      if (as === 'the app') await sql`set local role brain_ripple_app`.execute(tx);
      for (const statement of fill) await sql.raw(statement).execute(tx);
      await look(tx);
      throw undo;
    }), (error) => {
      if (error !== undo) throw error;
      return true;
    });
  };
  const before = await world.admin.transaction().execute(read);
  assert.deepEqual(before.filter((row) => row.kb_read), [], 'control, nothing is marked before');
  await filled('the migration', async (tx) => {
    const after167 = await read(tx);
    assert.deepEqual(after167.filter((row) => row.kb_read).map((row) => row.id), [...marked].sort());
    assert.deepEqual(after167.map((row) => row.rest), before.map((row) => row.rest), 'no trigger changed anything else');
  });
  // Run by a role that row security limits, it stops; it never marks some workspaces and leaves out the others.
  await assert.rejects(filled('the app', () => Promise.resolve()), { code: '42501' });
});

void test('the API description names exactly the 403 and 409 codes that the table tools answer, and what a 409 left undone', async () => {
  const t = await world.tenant({ ann: 'core', amy: 'inner' });
  const bridge = await t.bridge('amy');
  /** A table with one row. Amy may write to her own; Ann's is open to the whole workspace, and Amy may only read it. */
  const table = async (who: 'ann' | 'amy', level: string, scope: 'tenant' | 'personal') => {
    const { id, columns } = tableDetail.parse(await t.ok(t.call(who, '/tables', { name: 'FAKE ' + who + ' ' + level, data_level: level,
      scope, columns: [{ name: 'FAKE note', kind: 'text', position: 0 }] }), 201));
    const note = columns[0]?.id ?? '';
    const row = tableRowList.parse(await t.ok(t.call(who, '/tables/' + id + '/rows', { rows: [{ [note]: 'FAKE 1' }] }), 201)).items[0];
    assert.ok(row);
    return { id, note, row };
  };
  const anns = await table('ann', 'internal', 'tenant');
  const mine = await table('amy', 'internal', 'personal');
  const closed = await table('amy', 'confidential', 'personal');
  const amys = await table('amy', 'confidential', 'tenant');
  const claim = async (level: 'A1' | 'A2') => {
    const id = (await t.askDm('amy', (await t.personal('amy')).id, 'FAKE 整理表格', { action_level: 'A1' })).task?.id ?? '';
    await t.until(async () => (await bridge.claim())?.task_id === id, 'claim');
    // FAKE: the level the task starts at, so that what is below and above it is fixed here.
    await sql`update agent_tasks set data_level = 'internal' where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin);
    if (level === 'A2') {
      const asked = await bridge.events(id, [{ type: 'level_raise_request', to_level: 'A2', reason: 'FAKE 要寫表格' }]);
      assert.equal(asked.results[0]?.outcome, 'pending', asked.text);
      const raise = (await sql<{ id: string }>`select id from level_raises where tenant_id = ${t.tenantId} and task_id = ${id}`
        .execute(world.admin)).rows[0]?.id ?? '';
      await t.ok(t.call('amy', '/level-raises/' + raise, { decision: 'approve' }), 200);
    }
    const tool = (path: string, body: object = {}) => bridge.send('/tasks/' + id + '/tables' + path, body);
    return { id, tool };
  };
  type Target = typeof mine;
  type Tool = 'list' | 'query' | 'create' | 'insert' | 'update';
  const tools: Record<Tool, { path: string; call: (target: Target, level?: string) => [string, object] }> = {
    list: { path: '/list', call: () => ['/list', {}] },
    query: { path: '/{tableId}/query', call: ({ id }) => ['/' + id + '/query', {}] },
    // At a level of its own: a personal table, so that the level is all that is in the way.
    create: { path: '/create', call: (_, level) => ['/create', { name: 'FAKE 代理的新表', data_level: level ?? 'internal',
      scope: level ? 'personal' : 'tenant', columns: [] }] },
    insert: { path: '/{tableId}/rows', call: ({ id, note }) => ['/' + id + '/rows', { rows: [{ [note]: 'FAKE 2' }] }] },
    update: { path: '/{tableId}/rows/{rowId}', call: ({ id, note, row }) =>
      ['/' + id + '/rows/' + row.id, { cells: { [note]: 'FAKE 2' }, version: row.version }] },
  };
  const names = Object.keys(tools) as Tool[];

  /** The codes that real calls got, as "tool status code". Whatever the refusal, no table, row or record is added or changed. */
  const answered = new Set<string>();
  const refused = async (tool: Awaited<ReturnType<typeof claim>>['tool'], name: Tool, status: 403 | 409, code: string,
    target: Target = mine, level?: string) => {
    const before = await stored(t.tenantId);
    const [path, body] = tools[name].call(target, level);
    const answer = await tool(path, body);
    assert.deepEqual([answer.status, refusal(answer.json)], [status, code], name + ': ' + answer.text);
    assert.deepEqual(await stored(t.tenantId), before, name + ' ' + code + ': nothing written');
    answered.add([name, status, code].join(' '));
  };

  const reader = await claim('A1');
  for (const name of ['create', 'insert', 'update'] as const) await refused(reader.tool, name, 403, 'needs_level');
  assert.equal((await reader.tool('/' + closed.id + '/query')).status, 200);
  await t.setTier('amy', 'outer');
  await refused(reader.tool, 'list', 403, 'FORBIDDEN');
  await t.setTier('amy', 'inner');

  const writer = await claim('A2');
  await refused(writer.tool, 'create', 403, 'FORBIDDEN', mine, 'secret');
  for (const name of ['insert', 'update'] as const) await refused(writer.tool, name, 403, 'FORBIDDEN', anns);
  // Amy's own change makes the version that the Agent holds an old one.
  await t.ok(t.call('amy', '/tables/' + closed.id + '/rows/' + closed.row.id, { cells: { [closed.note]: 'FAKE 3' },
    version: closed.row.version }, 'PATCH'), 200);
  await refused(writer.tool, 'update', 409, 'stale_row', closed);
  assert.equal((await t.taskRow(writer.id)).data_level, 'confidential', 'stale_row raised the task to the level of the table');
  for (const name of ['insert', 'update'] as const) await refused(writer.tool, name, 403, 'level_down');
  // This run is local to Amy's computer, which alone refuses what follows; table-tools-personal-only tests what stale_row marks.
  await refused(writer.tool, 'create', 403, 'personal_only');
  for (const name of ['insert', 'update'] as const) await refused(writer.tool, name, 403, 'personal_only', amys);
  await sql`update agent_tasks set people_touched = true where tenant_id = ${t.tenantId} and id = ${writer.id}`.execute(world.admin);
  for (const name of ['create', 'insert', 'update'] as const) await refused(writer.tool, name, 403, 'people_looked_up');
  await t.setTier('amy', 'outer');
  await refused(writer.tool, 'query', 403, 'FORBIDDEN');
  assert.equal((await t.taskRow(writer.id)).status, 'failed', 'that answer also ended the task');
  for (const name of names) await refused(writer.tool, name, 409, 'CONFLICT');

  const paths = openApi().paths as Partial<Record<string, { post?: { responses: Partial<Record<string, { description: string }>> } }>>;
  const described = (name: Tool, status: 403 | 409) =>
    paths['/api/bridge/tasks/{taskId}/tables' + tools[name].path]?.post?.responses[String(status)]?.description ?? '';
  const documented = names.flatMap((name) => ([403, 409] as const).flatMap((status) =>
    [...new Set(described(name, status).match(/\b(?:FORBIDDEN|CONFLICT|needs_level|level_down|personal_only|people_looked_up|stale_row)\b/g))]
      .map((code) => [name, status, code].join(' '))));
  assert.deepEqual(documented.sort(), [...answered].sort());

  // What a 409 left undone is said per tool: a read has nothing to write, and only a query holds back rows and columns.
  for (const name of ['list', 'query'] as const) assert.doesNotMatch(described(name, 409), /nothing was/, name);
  assert.match(described('query', 409), /No row and no column comes back/);
  assert.match(described('create', 409), /nothing was created/);
  for (const name of ['insert', 'update'] as const) assert.match(described(name, 409), /nothing was written/, name);
  assert.match(described('update', 409), /stale_row comes with the current row, and raises the task to the table's level/);
});
