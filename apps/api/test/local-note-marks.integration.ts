import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { memoryBridgeSaveResult, memoryBridgeSearchResult } from '@brain-ripple/contracts/memory';
import { admin, bot, request, user, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';
import type { DbTransaction } from '../src/db.ts';

/**
 * What a run that used the asker's own computer wrote, given to a later run: by a note, by the next direct message or by a
 * dispatch card. The later run is marked: it hands work on only to the asker's own Agents, gives work and writes on a card
 * only among the asker and their own Agents, and writes no note on a parent work item. What it writes on a dispatch card
 * keeps the mark, and the work item of a card it makes has a fixed title. Its line in a channel is in private-channels, the
 * tables it writes are in table-tools-personal-only.
 */
const people = ['boss', 'mate'];
const allowed = ['allowed', undefined];
const denied = ['denied', 'permission'];
/** [used local files, read a limited document, was given words of a run that used local files] */
const flags = async (f: World, id: string) => {
  const row = await f.taskRow(id);
  return [row.local_touched, row.limited_touched, row.local_notes_read];
};
const none = [false, false, false];
const given = [false, false, true];
const mark = (f: World, id: string, column: 'local_touched' | 'local_notes_read') =>
  sql`update agent_tasks set ${sql.ref(column)} = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
/** A running task of the Agent that used `boss`'s computer. */
const localRun = async (f: World, agent: string) => {
  const id = await f.task(agent);
  await mark(f, id, 'local_touched');
  return id;
};
/** A running task of the Agent that was given words of such a task, and read nothing itself. */
const givenRun = async (f: World, agent: string) => {
  const id = await f.task(agent);
  await mark(f, id, 'local_notes_read');
  return id;
};
/** The run hands work on: the answer, and the new task. */
const hand = async (f: World, run: string, to: string) => {
  const result = await f.send('boss', run, { type: 'handoff_request', to_agent_id: to, title: '幫忙', instructions: '接著做',
    action_level: 'A0' });
  return { said: [result.outcome, result.error_kind], task: result.task_id ?? '' };
};
/** Why the run's handoffs were refused, from the audit records. */
const refusals = async (f: World, run: string) => (await sql<{ metadata: unknown }>`select metadata from audit_records
  where tenant_id = ${f.tenantId} and action = 'task.local_refused' and object_id = ${run} order by seq`.execute(admin)).rows
  .map((row) => row.metadata);

const plainNote = '週報固定在星期五整理';
const localNote = '演練固定在第三週舉行';
/** The run saves a note; its two marks: [limited words, words of a run that used local files] */
const save = async (f: World, run: string, body: string) => {
  const got = await f.bridgeCall('boss', '/tasks/' + run + '/memories/save', { body, tools_used: [] });
  assert.equal(got.status, 200, got.text);
  const saved = memoryBridgeSaveResult.parse(got.json);
  assert.ok(saved.outcome === 'saved' && saved.status === 'active', got.text);
  const { rows } = await sql<{ from_limited: boolean; from_local: boolean }>`select from_limited, from_local from agent_memories
    where tenant_id = ${f.tenantId} and id = ${saved.id}`.execute(admin);
  return [rows[0].from_limited, rows[0].from_local];
};
/** The run looks for a note: how many it is given. */
const find = async (f: World, run: string, query: string) => {
  const got = await f.bridgeCall('boss', '/tasks/' + run + '/memories/search', { query, limit: 5 });
  assert.equal(got.status, 200, got.text);
  const found = memoryBridgeSearchResult.parse(got.json);
  assert.ok(found.outcome === 'found', got.text);
  return found.items.length;
};

void test('a note keeps whether the run that saved it used local files or was given words of one that did', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  assert.deepEqual(await save(f, await f.task(agent), '一般工作的筆記'), [false, false]);
  const limited = await f.task(agent);
  await f.open(limited, await f.doc('own'));
  assert.deepEqual(await save(f, limited, '讀過限定文件的筆記'), [true, false], 'a limited document is not a local file');
  assert.deepEqual(await save(f, await localRun(f, agent), '用過本機檔案的筆記'), [true, true]);
  assert.deepEqual(await save(f, await givenRun(f, agent), '讀過那種筆記再寫的筆記'), [false, true]);
});

void test('a run that finds a note of a local run is marked before it is given the note', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  await save(f, await f.task(agent), plainNote);
  await save(f, await localRun(f, agent), localNote);
  const run = await f.task(agent);
  assert.deepEqual([await find(f, run, '沒有人寫過的詞'), await flags(f, run)], [0, none]);
  assert.deepEqual([await find(f, run, '週報固定'), await flags(f, run)], [1, none]);
  assert.deepEqual([await find(f, run, '演練固定'), await flags(f, run)], [1, [false, true, true]], 'it did not use local files itself');
});

void test('a note of a local run marks also a run whose level and other marks stay as they are', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  await save(f, await localRun(f, agent), localNote);
  const run = await f.task(agent);
  await f.open(run, await f.doc('own'));
  assert.deepEqual(await flags(f, run), [false, true, false]);
  assert.equal(await find(f, run, '演練固定'), 1);
  assert.deepEqual(await flags(f, run), [false, true, true]);
});

void test('a pinned note of a local run marks each run that starts with it', async () => {
  const f = await world(people);
  const started = async (fromLocal: boolean) => {
    const agent = await f.agent('boss');
    await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, pinned, written_by, data_level, from_limited, from_local)
      values (${'mem_' + agent.slice(4)}, ${f.tenantId}, ${agent}, ${f.ids.boss}, ${localNote}, true, 'agent', 'internal', true, ${fromLocal})`
      .execute(admin);
    await f.task(agent, 'boss', { queued: true });
    const run = await f.claim();
    return [run.text.includes(localNote), (await f.taskRow(run.id)).local_notes_read];
  };
  assert.deepEqual(await started(false), [true, false], 'a note of a run that read a limited document only');
  assert.deepEqual(await started(true), [true, true]);
});

void test('a run given words of a local run hands no work to an Agent others may use, and the refusal is recorded', async () => {
  const f = await world(people);
  const [mine, shared, theirs] = [await f.agent('boss'), await f.agent('boss', 'team'), await f.agent('mate', 'team')];
  const run = await givenRun(f, mine);
  for (const to of [theirs, shared]) assert.deepEqual((await hand(f, run, to)).said, denied);
  const reason = { reason: 'handoff_other_agent_notes' };
  assert.deepEqual(await refusals(f, run), [reason, reason]);
  // A run that used local files itself keeps its own reason, whatever it was given besides.
  const local = await localRun(f, mine);
  await mark(f, local, 'local_notes_read');
  assert.deepEqual((await hand(f, local, theirs)).said, denied);
  assert.deepEqual(await refusals(f, local), [{ reason: 'handoff_other_agent' }]);
});

void test("a run given words of a local run hands work to the asker's own Agents, and the new run is held to the same", async () => {
  const f = await world(people);
  const [mine, helper, last, theirs] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss'), await f.agent('mate', 'team')];
  const run = await givenRun(f, mine);
  const own = await hand(f, run, helper);
  assert.deepEqual([own.said, await flags(f, own.task), await refusals(f, run)], [allowed, given, []]);
  await f.running(own.task);
  assert.deepEqual((await hand(f, own.task, theirs)).said, denied);
  assert.deepEqual(await refusals(f, own.task), [{ reason: 'handoff_other_agent_notes' }]);
  const next = await hand(f, own.task, last);
  assert.deepEqual([next.said, await flags(f, next.task)], [allowed, given]);
});

void test('a run that read limited documents only hands work on as before', async () => {
  const f = await world(people);
  const [mine, theirs] = [await f.agent('boss'), await f.agent('mate', 'team')];
  const plain = await hand(f, await f.task(mine), theirs);
  assert.deepEqual([plain.said, await flags(f, plain.task)], [allowed, none]);
  const run = await f.task(mine);
  await f.open(run, await f.doc('own'));
  await save(f, run, localNote);
  const later = await f.task(mine);
  assert.equal(await find(f, later, '演練固定'), 1);
  for (const id of [run, later]) {
    const limited = await hand(f, id, theirs);
    assert.deepEqual([limited.said, await flags(f, limited.task), await refusals(f, id)], [allowed, [false, true, false], []]);
  }
});

void test('a handoff asked while the run is being marked waits, and is refused', async () => {
  const f = await world(people);
  const [mine, theirs] = [await f.agent('boss'), await f.agent('mate', 'team')];
  const run = await f.task(mine);
  let asked: ReturnType<typeof hand> | undefined;
  let waited = false;
  await admin.transaction().execute(async (tx) => {
    const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0];
    await sql`update agent_tasks set local_notes_read = true where tenant_id = ${f.tenantId} and id = ${run}`.execute(tx);
    asked = hand(f, run, theirs);
    asked.catch(() => undefined);
    for (let tries = 0; tries < 100 && !waited; tries += 1) {
      await sleep(50);
      waited = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0;
    }
  });
  assert.ok(asked);
  const { said } = await asked;
  assert.equal(waited, true, 'the handoff waits for the mark');
  assert.deepEqual([said, await refusals(f, run)], [denied, [{ reason: 'handoff_other_agent_notes' }]]);
});

/** `boss` writes to their Agent; the task. */
const write = async (f: World, agent: string, body: string, extra: object = {}) => {
  const sent = await f.call('boss', '/agents/' + agent + '/direct-messages', { body, ...extra });
  assert.equal(sent.status, 201, sent.text);
  const id = staffRequestResult.parse(sent.json).task?.id;
  assert.ok(id);
  return id;
};

void test('the next message to an Agent is marked when a message before it was worked on with local files', async () => {
  const f = await world(people);
  const theirs = await f.agent('mate', 'team');
  const after = async (column: 'local_touched' | 'local_notes_read' | null) => {
    const agent = await f.agent('boss');
    const first = await f.running(await write(f, agent, '看一下資料'));
    if (column) await mark(f, first, column);
    await f.finish(first);
    const next = await f.running(await write(f, agent, '剛剛說了什麼'));
    const marks = await flags(f, next);
    return { agent, marks, said: (await hand(f, next, theirs)).said };
  };
  const plain = await after(null);
  assert.deepEqual([plain.marks, plain.said], [none, allowed]);
  const local = await after('local_touched');
  assert.deepEqual([local.marks, local.said], [given, denied], 'the message before used local files');
  const passed = await after('local_notes_read');
  assert.deepEqual([passed.marks, passed.said], [given, denied], 'the message before was given such words');
  const fresh = await f.running(await write(f, local.agent, '換個話題', { conversation: 'new' }));
  assert.deepEqual([await flags(f, fresh), (await hand(f, fresh, theirs)).said], [none, allowed], 'it takes nothing along');
});

void test('the next message also counts local files used by a run that work was handed to', async () => {
  const f = await world(people);
  const after = async (local: boolean) => {
    const [agent, helper] = [await f.agent('boss'), await f.agent('boss')];
    const first = await f.running(await write(f, agent, '請助手看資料'));
    const child = await hand(f, first, helper);
    assert.deepEqual(child.said, allowed);
    await f.running(child.task);
    if (local) await mark(f, child.task, 'local_touched');
    await f.finish(child.task);
    await f.finish(first);
    assert.deepEqual(await flags(f, first), none, 'it used nothing itself');
    return flags(f, await write(f, agent, '結果呢'));
  };
  assert.deepEqual(await after(true), given);
  assert.deepEqual(await after(false), none, 'only the runs of the message itself count');
});

void test('a message sent while the one before still runs counts its local files when it starts', async () => {
  const f = await world(people);
  const after = async (local: boolean) => {
    const agent = await f.agent('boss');
    const first = await f.running(await write(f, agent, '看一下資料'));
    const next = await write(f, agent, '順便整理一下');
    if (local) await mark(f, first, 'local_touched');
    await f.finish(first);
    assert.deepEqual(await flags(f, next), none, 'the files were read after the message was sent');
    assert.equal((await f.claim()).id, next);
    return (await f.taskRow(next)).local_notes_read;
  };
  assert.equal(await after(false), false);
  assert.equal(await after(true), true);
});

void test('a message that takes no earlier words along, since they are above its level, is not marked', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const first = await f.running(await write(f, agent, '看一下資料'));
  await mark(f, first, 'local_touched');
  await sql`update agent_tasks set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${first}`.execute(admin);
  await f.finish(first);
  const next = await write(f, agent, '另外一件事', { advanced: { data_level: 'internal' } });
  assert.deepEqual(await flags(f, next), none);
});

/** What happened on a card, and whether each event has words of a run that was given a local run's words. */
const cardMarks = async (id: string) => (await sql<{ type: string; from_local_notes: boolean }>`select type, from_local_notes
  from dispatch_card_events where card_id = ${id} order by occurred_at, id`.execute(admin)).rows.map((row) => [row.type, row.from_local_notes]);
const back = { return_code: 'other', reason: '做不完' };

void test('a run given words of a local run dispatches to the asker or their own Agent, and the card keeps the mark', async () => {
  const f = await world(people);
  const mine = await f.agent('boss');
  const run = await f.task(mine);
  const plain = await f.dispatch(run, user(f.ids.mate));
  await mark(f, run, 'local_notes_read');
  const [asker, own] = [await f.dispatch(run, user(f.ids.boss)), await f.dispatch(run, bot(await f.agent('boss')))];
  assert.deepEqual([await f.readers(plain), await f.readers(asker), await f.readers(own)], [people, ['boss'], ['boss']]);
  assert.deepEqual([await cardMarks(plain), await cardMarks(asker), await cardMarks(own)],
    [[['created', false]], [['created', true]], [['created', true]]]);
});

void test('a run given words of a local run gives no work to a colleague, and no card or work item is made', async () => {
  const f = await world(people);
  const run = await givenRun(f, await f.agent('boss'));
  assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate))), ['denied', 'local_only']);
  assert.deepEqual(await refusals(f, run), [{ reason: 'other_person' }]);
  const count = async (table: 'work_items' | 'dispatch_cards') => (await sql<{ n: number }>`select count(*)::int as n
    from ${sql.table(table)} where tenant_id = ${f.tenantId}`.execute(admin)).rows[0].n;
  assert.deepEqual([await count('work_items'), await count('dispatch_cards')], [0, 0]);
  // Control: the same request by a run that was given nothing.
  await f.dispatch(await f.task(await f.agent('boss')), user(f.ids.mate));
  assert.deepEqual([await count('work_items'), await count('dispatch_cards')], [1, 1]);
});

void test('a run given words of a local run gives work to the asker under a fixed title, and the card has its own title', async () => {
  const f = await world([...people, 'third']);
  const run = await givenRun(f, await f.agent('boss'));
  assert.deepEqual(await flags(f, run), given);
  const result = await f.send('boss', run, request(user(f.ids.boss), { title: '演練改到第三週' }));
  assert.deepEqual([result.outcome, result.reason], ['created', undefined]);
  assert.ok(result.card_id);
  const { work_item_id: workItem, reason } = await f.card(result.card_id);
  const seen = await f.as('third', async (tx) =>
    (await sql<{ title: string }>`select title from work_items where id = ${workItem}`.execute(tx)).rows);
  assert.deepEqual(seen, [{ title: '派工內容' }], 'a colleague who has no part in the card lists the work item');
  assert.equal(reason, '演練改到第三週\n請幫忙整理');
  const { rows } = await sql<{ type: string; from_local_notes: boolean; from_limited: boolean }>`select type, from_local_notes,
    from_limited from dispatch_card_events where tenant_id = ${f.tenantId} and card_id = ${result.card_id}`.execute(admin);
  assert.deepEqual(rows, [{ type: 'created', from_local_notes: true, from_limited: false }]);
});

void test('what a run given words of a local run writes on a card keeps the mark', async () => {
  const f = await world(people);
  const helper = await f.agent('boss');
  const written = async (run: string) => {
    const [returned, submitted] = [await f.place(user(f.ids.boss), bot(helper)), await f.place(user(f.ids.boss), bot(helper))];
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', returned, back)), allowed);
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_accept', submitted)), allowed);
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_submit', submitted, { summary: '做好了' })), allowed);
    return [(await cardMarks(returned)).at(-1), (await cardMarks(submitted)).at(-1)];
  };
  assert.deepEqual(await written(await f.task(helper)), [['returned', false], ['submitted', false]]);
  assert.deepEqual(await written(await givenRun(f, helper)), [['returned', true], ['submitted', true]]);
});

void test('a run given words of a local run sends no work back to a colleague, and writes nothing on the card', async () => {
  const f = await world(people);
  const mine = await f.agent('boss');
  const redo = async (run: string) => {
    const card = await f.place(bot(mine), user(f.ids.mate));
    for (const [path, body] of [['accept', {}], ['submit', { summary: '做好了' }]] as const) {
      const done = await f.step('mate', card, path, body);
      assert.equal(done.status, 200, done.text);
    }
    const said = await f.said('boss', run, await f.on('dispatch_review', card, { decision: 'redo', note: '少了第三週' }));
    assert.deepEqual(await f.readers(card), people);
    return { said, last: (await cardMarks(card)).at(-1), status: (await f.card(card)).status };
  };
  const run = await givenRun(f, mine);
  assert.deepEqual(await flags(f, run), given);
  assert.deepEqual(await redo(run), { said: ['denied', 'local_only'], last: ['submitted', false], status: 'submitted' });
  assert.deepEqual(await refusals(f, run), [{ reason: 'other_person' }]);
  assert.deepEqual(await redo(await f.task(mine)), { said: allowed, last: ['redo', false], status: 'in_progress' },
    'a run that was given nothing');
});

void test('a run given words of a local run writes no note on the parent work item', async () => {
  const f = await world(people);
  const [lead, parent] = [await f.agent('boss'), await f.item('boss')];
  const run = await f.task(lead, 'boss', { workItem: parent });
  const card = await f.dispatch(run, user(f.ids.boss));
  for (const [path, body] of [['accept', {}], ['submit', { summary: '好了' }]] as const) {
    const done = await f.step('boss', card, path, body);
    assert.equal(done.status, 200, done.text);
  }
  // Filing the result opens the rollup; a card to oneself may need no review.
  if ((await f.card(card)).status === 'submitted') {
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_review', card, { decision: 'accept' })), allowed);
  }
  const { rows } = await sql<{ version: number }>`select version from dispatch_rollups where tenant_id = ${f.tenantId}
    and parent_work_item_id = ${parent}`.execute(admin);
  const note = { type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: rows[0].version, note: '三件都完成' };
  const marked = await f.task(lead, 'boss', { workItem: parent });
  await mark(f, marked, 'local_notes_read');
  assert.deepEqual([await flags(f, marked), await flags(f, run)], [given, none]);
  assert.deepEqual(await f.said('boss', marked, note), ['denied', 'local_only']);
  assert.deepEqual(await f.said('boss', run, note), allowed, 'control: the same note by a run without a mark');
});

void test('the task of a card is marked when the run that dispatched it was given words of a local run', async () => {
  const f = await world(people);
  const run = await f.task(await f.agent('boss'));
  const card = await f.dispatch(run, bot(await f.agent('boss')));
  const plain = await f.start(card);
  assert.deepEqual(await f.said('boss', plain, await f.on('dispatch_return', card, back)), allowed);
  await mark(f, run, 'local_notes_read');
  // No marked words on the card: only the run that sends it on carries the mark.
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_redispatch', card, { to: bot(await f.agent('boss')) })), allowed);
  assert.ok((await cardMarks(card)).every(([, words]) => words === false));
  const again = await f.start(card);
  assert.notEqual(again, plain);
  assert.deepEqual([await flags(f, plain), await flags(f, again)], [none, given]);
  assert.deepEqual((await hand(f, again, await f.agent('mate', 'team'))).said, denied);
  assert.deepEqual(await refusals(f, again), [{ reason: 'handoff_other_agent_notes' }]);
});

void test('the next task of a card is marked when a run given words of a local run wrote on the card', async () => {
  const f = await world(people);
  const helper = await f.agent('boss');
  const next = async (run: string) => {
    // A person's card: only its words carry the mark.
    const card = await f.place(user(f.ids.boss), bot(helper));
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', card, back)), allowed);
    const sent = await f.step('boss', card, 'redispatch', { to: bot(await f.agent('boss')) });
    assert.equal(sent.status, 200, sent.text);
    return flags(f, await f.start(card));
  };
  assert.deepEqual(await next(await f.task(helper)), none);
  assert.deepEqual(await next(await givenRun(f, helper)), given);
});

void test('news of a card marks the task that dispatched it when a run given words of a local run wrote the news', async () => {
  const f = await world(people);
  const news = async (marked: boolean) => {
    const run = await f.task(await f.agent('boss'));
    const card = await f.dispatch(run, bot(await f.agent('boss')));
    const work = await f.start(card);
    if (marked) await mark(f, work, 'local_notes_read');
    assert.deepEqual(await f.said('boss', work, await f.on('dispatch_return', card, back)), allowed);
    assert.deepEqual(await flags(f, run), none, 'the news is not told yet');
    const told = (await f.heartbeat('boss')).dispatch_updates ?? [];
    assert.ok(told.some((update) => update.card_id === card));
    return flags(f, run);
  };
  assert.deepEqual(await news(false), none);
  assert.deepEqual(await news(true), given);
});

void test('the mark of words of a local run is never taken back, and a note and a card keep the one they were written with', async () => {
  const f = await world(people);
  const mine = await f.agent('boss');
  const turn = (id: string, to: boolean) => f.as('boss', (tx) =>
    sql`update agent_tasks set local_notes_read = ${to} where id = ${id}`.execute(tx));
  const run = await givenRun(f, mine);
  await turn(run, false);
  assert.deepEqual(await flags(f, run), given, 'the role of the app');
  await sql`update agent_tasks set local_notes_read = false where id = ${run}`.execute(admin);
  assert.deepEqual(await flags(f, run), given, 'the owner of the tables');
  const plain = await f.task(mine);
  await turn(plain, true);
  assert.deepEqual(await flags(f, plain), given, 'the role of the app sets it');
  const card = await f.dispatch(run, user(f.ids.boss));
  await assert.rejects(f.as('boss', (tx) => sql`update dispatch_card_events set from_local_notes = false where card_id = ${card}`.execute(tx)),
    { code: '42501' });
  await assert.rejects(f.as('boss', (tx) => sql`update agent_memories set from_local = false where agent_id = ${mine}`.execute(tx)),
    { code: '42501' });
});

/** Marks the rows already stored, with the statements of the migration, in their order: how many rows each one wrote. */
const markStored = async (tx: DbTransaction) => {
  const migration = readFileSync(new URL('../migrations/191-local-note-marks.sql', import.meta.url), 'utf8');
  const statements = migration.replaceAll(/^--.*$/gm, '').split(';').map((part) => part.trim())
    .filter((part) => /^(?:UPDATE|SET LOCAL) /.test(part));
  const written: (bigint | undefined)[] = [];
  for (const statement of statements) {
    const { numAffectedRows } = await sql.raw(statement).execute(tx);
    if (statement.startsWith('UPDATE')) written.push(numAffectedRows);
  }
  assert.equal(written.length, 3);
  return written;
};
/**
 * Marks notes, runs and card words already stored, twice: for each time, the rows written and what has the mark after it.
 * `some`: a part of them has the mark before the first time.
 */
const stored = (some = false) => admin.transaction().execute(async (tx) => {
  // Temporary tables of the same names stand before the real ones, for this transaction only.
  await sql`create temp table agent_tasks (id text, tenant_id text default 't', agent_id text, request_id text, local_touched boolean default false,
    limited_touched boolean default false, local_notes_read boolean default false, created_at timestamptz default now()) on commit drop`.execute(tx);
  await sql`create temp table agent_memories (id text, tenant_id text default 't', agent_id text, written_by text default 'agent',
    source_task_id text, from_limited boolean default false, from_local boolean default false) on commit drop`.execute(tx);
  await sql`create temp table dispatch_card_events (id text, tenant_id text default 't', actor_kind text default 'agent', actor_id text,
    occurred_at timestamptz default now(), from_local_notes boolean default false) on commit drop`.execute(tx);
  // Agents: `desk` saved a note from local files without the limited mark, `lost` one whose task is gone, `bare` one that
  // names no task, `docs` one with the limited mark, `open` one from open words; `owner` has a note of its owner, `helper` none.
  await sql`insert into agent_tasks (id, agent_id, request_id, local_touched, limited_touched, created_at) values
    ('desk local', 'desk', 'r1', true, false, now()), ('desk later', 'desk', 'r2', false, false, now()),
    ('lost later', 'lost', 'r3', false, false, now()), ('bare later', 'bare', 'r9', false, false, now()),
    ('docs before', 'docs', 'r4', false, false, now() - interval '2 days'), ('docs limited', 'docs', 'r5', false, true, now()),
    ('helper below', 'helper', 'r5', false, false, now()), ('helper other', 'helper', 'r6', false, false, now() + interval '1 day'),
    ('open limited', 'open', 'r7', false, true, now()), ('owner limited', 'owner', 'r8', false, true, now())`.execute(tx);
  await sql`insert into agent_tasks (id, tenant_id, agent_id, request_id, limited_touched)
    values ('other company', 'u', 'docs', 'r5', true)`.execute(tx);
  await sql`insert into agent_memories (id, agent_id, source_task_id, from_limited, written_by) values
    ('of a local run', 'desk', 'desk local', false, 'agent'), ('of a run that is gone', 'lost', 'no such task', false, 'agent'),
    ('that names no run', 'bare', null, false, 'agent'),
    ('with the limited mark', 'docs', 'docs before', true, 'agent'), ('of open words', 'open', 'open limited', false, 'agent'),
    ('of the owner', 'owner', null, false, 'owner')`.execute(tx);
  await sql`insert into dispatch_card_events (id, actor_kind, actor_id, occurred_at) values
    ('since the run', 'agent', 'docs', now()), ('before the run', 'agent', 'docs', now() - interval '1 day'),
    ('a person', 'user', 'docs', now()), ('by the run below', 'agent', 'helper', now()), ('open words', 'agent', 'open', now())`.execute(tx);
  if (some) {
    await sql`update agent_memories set from_local = true where id = 'of a run that is gone'`.execute(tx);
    await sql`update agent_tasks set local_notes_read = true where id in ('desk later', 'docs limited')`.execute(tx);
    await sql`update dispatch_card_events set from_local_notes = true where id = 'since the run'`.execute(tx);
  }
  const list = async (table: string, column: string) => (await sql<{ id: string }>`select id from ${sql.table(table)}
    where ${sql.ref(column)}`.execute(tx)).rows.map((row) => row.id).toSorted();
  const time = async () => ({ written: await markStored(tx), notes: await list('agent_memories', 'from_local'),
    runs: await list('agent_tasks', 'local_notes_read'), events: await list('dispatch_card_events', 'from_local_notes') });
  return [await time(), await time()];
});
const storedNotes = ['of a local run', 'of a run that is gone', 'that names no run', 'with the limited mark'];
const storedRuns = ['bare later', 'desk later', 'desk local', 'docs limited', 'helper below', 'lost later'];
const storedEvents = ['by the run below', 'since the run'];

void test('rows already stored are marked unless they are known to have no words of a local run', async () => {
  const [{ notes, runs, events }] = await stored();
  assert.deepEqual(notes, storedNotes);
  assert.deepEqual(runs, storedRuns, 'a request counts as a whole');
  assert.deepEqual(events, storedEvents);
});

void test('marking rows already stored a second time changes nothing and writes no row', async () => {
  const [first, second] = await stored();
  assert.deepEqual(first.written, [4n, 6n, 2n]);
  assert.deepEqual([second.notes, second.runs, second.events], [first.notes, first.runs, first.events]);
  assert.deepEqual(second.written, [0n, 0n, 0n]);
});

void test('rows already stored are marked as a whole also when a part of them has the mark', async () => {
  const [{ written, notes, runs, events }] = await stored(true);
  assert.deepEqual([notes, runs, events], [storedNotes, storedRuns, storedEvents]);
  assert.deepEqual(written, [3n, 4n, 1n], 'only what had no mark is written');
});

void test('marking rows already stored stops with an error for a role that row security limits', async () => {
  const f = await world(people);
  const run = await f.task(await f.agent('boss'));
  const role = 'br_marks' + f.tenantId.slice(f.tenantId.lastIndexOf('_'));
  await assert.rejects(admin.transaction().execute(async (tx) => {
    // It owns the tables through its group, as a role that runs migrations may, and has no BYPASSRLS. It goes with the transaction.
    await sql.raw(`create role ${role} nologin nosuperuser nobypassrls in role brain_ripple`).execute(tx);
    await sql.raw(`set local role ${role}`).execute(tx);
    const { rows } = await sql`select id from agent_tasks where id = ${run}`.execute(tx);
    assert.deepEqual(rows, [], 'control, row security hides the run from this role without an error');
    throw new Error('no error; rows written: ' + (await markStored(tx)).join(', '));
  }), { code: '42501', message: /row-level security/ });
});

void test('the tables themselves let rows already stored be marked, and then keep the mark of a run', async () => {
  const f = await world(people);
  const [desk, open] = [await f.agent('boss'), await f.agent('boss')];
  const used = await localRun(f, desk);
  const [later, other] = [await f.task(desk), await f.task(open)];
  const [card, otherCard] = [await f.dispatch(later, user(f.ids.boss)), await f.dispatch(other, user(f.ids.boss))];
  const seen: unknown[] = [];
  const rollback = new Error('rolled back');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    const look = async () => {
      const { rows: notes } = await sql<{ agent_id: string }>`select agent_id from agent_memories
        where tenant_id = ${f.tenantId} and from_local`.execute(tx);
      const { rows: runs } = await sql<{ id: string }>`select id from agent_tasks
        where tenant_id = ${f.tenantId} and local_notes_read`.execute(tx);
      const { rows: events } = await sql<{ card_id: string }>`select card_id from dispatch_card_events
        where tenant_id = ${f.tenantId} and from_local_notes`.execute(tx);
      seen.push([notes.map((row) => row.agent_id), runs.map((row) => row.id).toSorted(), events.map((row) => row.card_id)]);
    };
    for (const [agent, source] of [[desk, used], [open, other]]) {
      await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, written_by, data_level, source_task_id)
        values (${'mem_' + agent.slice(4)}, ${f.tenantId}, ${agent}, ${f.ids.boss}, ${plainNote}, 'agent', 'internal', ${source})`.execute(tx);
    }
    // The table holds the texts of such a task as they are.
    await sql`update agent_tasks set output_removed_at = now() where tenant_id = ${f.tenantId} and id = ${later}`.execute(tx);
    await look();
    await markStored(tx);
    await look();
    await sql`update agent_tasks set local_notes_read = false where tenant_id = ${f.tenantId}`.execute(tx);
    await look();
    throw rollback;
  }), (error) => error === rollback);
  const marked = [[desk], [used, later].toSorted(), [card]];
  assert.notEqual(card, otherCard);
  assert.deepEqual(seen, [[[], [], []], marked, marked], 'before, after, and after the mark is taken back');
  assert.deepEqual(await flags(f, later), none, 'the transaction is rolled back');
});
