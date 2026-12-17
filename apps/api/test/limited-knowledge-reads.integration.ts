import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sql } from 'kysely';
import { finalTaskStatuses, staffRequestResult, taskStatus } from '@brain-ripple/contracts/a2a';
import { driveReadResult, driveSearchResult } from '@brain-ripple/contracts/drive';
import { kbDocDetail, kbSearchResult, kbTree } from '@brain-ripple/contracts/kb';
import { memoryBridgeSaveResult, memoryBridgeSearchResult } from '@brain-ripple/contracts/memory';
import { admin, driveFile, question, request, subject, user, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';

/**
 * Every way a run gets words of a document that only some people may read, and every way such words go on to another run:
 * each leaves the mark, and each has a twin with company-wide documents that leaves none.
 */
const people = ['boss', 'mate', 'lead'];
/** A colleague of `boss` may not read one of these documents: by their own lists, not by the document's folder. */
const hidden = async (f: World, docs: string[]) => {
  const lists = [await f.reads('mate'), await f.reads('lead')];
  return docs.some((id) => lists.some((list) => !list.includes(id)));
};
/** [the run carries the mark, a colleague may not read what it was given] */
const state = async (f: World, run: string, docs: string[]) => [await f.marked(run), await hidden(f, docs)];
const both = [true, true];
const neither = [false, false];
/** The Agent's tool: its answer. */
const tool = async (f: World, run: string, path: string, body: object = {}) => {
  const got = await f.bridgeCall('boss', '/tasks/' + run + path, body);
  assert.equal(got.status, 200, got.text);
  return got.json;
};

void test('a list that names a limited document marks the run', async () => {
  const f = await world(people);
  const run = await f.task(await f.agent('boss'));
  const list = async () => kbTree.parse(await tool(f, run, '/kb/list')).items.flatMap((space) => space.docs.map((doc) => doc.id));
  assert.deepEqual([await list(), await state(f, run, [])], [[], neither], 'nothing to name');
  const open = await f.doc('open');
  assert.deepEqual([await list(), await state(f, run, [open])], [[open], neither]);
  const own = await f.doc('own', { level: 'confidential' });
  assert.deepEqual([await list(), await f.marked(run)], [[open], false], 'above the run\'s level: not named');
  const team = await f.doc('team');
  const named = await list();
  assert.deepEqual([named.toSorted(), named.includes(own)], [[open, team].toSorted(), false]);
  assert.deepEqual(await state(f, run, named), both);
});

void test('a search that finds a limited document marks the run', async () => {
  const f = await world(people);
  const run = await f.task(await f.agent('boss'));
  const search = async (query: string) =>
    kbSearchResult.parse(await tool(f, run, '/kb/search', { query, limit: 10 })).items.map((hit) => hit.doc.id);
  const open = await f.doc('open');
  assert.deepEqual([await search(subject), await state(f, run, [open])], [[open], neither]);
  const own = await f.doc('own', { title: '只有我的筆記', body: '銀河計畫的草稿' });
  assert.deepEqual([await search('沒有人寫過的詞'), await search(subject), await f.marked(run)], [[], [open], false], 'it was not found');
  assert.deepEqual([await search('銀河計畫'), await state(f, run, [own])], [[own], both]);
});

void test('a run that opens a limited document is marked, and each reach of a document counts as its readers do', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const opened = async (doc: string) => {
    const run = await f.task(agent);
    await f.open(run, doc);
    return state(f, run, [doc]);
  };
  assert.deepEqual(await opened(await f.doc('open')), neither);
  assert.deepEqual(await opened(await f.doc('own')), both);
  assert.deepEqual(await opened(await f.doc('team')), both);
  // A folder nobody has set up yet is read by nobody, the run's Agent neither: nothing reaches the run.
  const run = await f.task(agent);
  const waiting = await f.bridgeCall('boss', '/tasks/' + run + '/kb/docs/' + await f.doc('waiting'));
  assert.equal(waiting.status, 404, waiting.text);
  assert.equal(await f.marked(run), false, 'a document that was not given leaves no mark');
});

void test('a document whose backlinks name a limited document marks the run', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const open = await f.doc('open');
  const read = async () => {
    const run = await f.task(agent);
    const links = kbDocDetail.parse(await tool(f, run, '/kb/docs/' + open)).backlinks.map((link) => link.id);
    return { links, marks: await state(f, run, [open, ...links]) };
  };
  assert.deepEqual(await read(), { links: [], marks: neither });
  const other = await f.doc('open', { linksTo: open });
  assert.deepEqual(await read(), { links: [other], marks: neither });
  const own = await f.doc('own', { linksTo: open });
  const { links, marks } = await read();
  assert.deepEqual([links.toSorted(), marks], [[other, own].toSorted(), both]);
});

void test('the mark opens also when the document changes nothing about the level of the run', async () => {
  const f = await world(people);
  const run = await f.task(await f.agent('boss'));
  await f.open(run, await f.doc('open'));
  const before = await f.taskRow(run);
  assert.deepEqual([before.data_level, before.kb_level, before.limited_touched], ['internal', 'internal', false]);
  await f.open(run, await f.doc('own'));
  const after = await f.taskRow(run);
  assert.deepEqual([after.data_level, after.kb_level, after.limited_touched], ['internal', 'internal', true]);
});

void test('a run that finds or reads a file in Drive is marked', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const run = await f.task(agent);
  const search = async (id: string, query: string) => {
    const found = driveSearchResult.parse(await tool(f, id, '/drive/search', { query, limit: 5 }));
    assert.equal(found.status, 'ok');
    return found.items.map((item) => item.id);
  };
  assert.deepEqual([await search(run, '沒有人寫過的詞'), await f.marked(run)], [[], false]);
  assert.deepEqual([await search(run, driveFile.name), await f.marked(run)], [[driveFile.id], true]);
  const reading = await f.task(agent);
  assert.equal(driveReadResult.parse(await tool(f, reading, '/drive/files/fixture-drive-file-0')).status, 'unavailable');
  assert.equal(await f.marked(reading), false);
  assert.equal(driveReadResult.parse(await tool(f, reading, '/drive/files/' + driveFile.id)).status, 'ok');
  assert.equal(await f.marked(reading), true);
});

void test('a limited document put into a run when it starts marks the run', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const started = async () => {
    const id = await f.task(agent, 'boss', { instructions: question, queued: true });
    const run = await f.claim();
    assert.equal(run.id, id);
    return [run.docs.toSorted(), await state(f, run.id, run.docs)];
  };
  const open = await f.doc('open');
  assert.deepEqual(await started(), [[open], neither]);
  const own = await f.doc('own');
  assert.deepEqual(await started(), [[open, own].toSorted(), both]);
});

void test('a knowledge source attached to a run marks it when it holds a limited document', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const open = await f.doc('open', { body: '大家都看得到的內容' });
  const made = await f.call('boss', '/sources', { kind: 'kb', uri: await f.sourceId(), title: '測試來源' });
  assert.equal(made.status, 201, made.text);
  const source = made.json?.id ?? '';
  await sql`update sources set data_level = 'internal' where tenant_id = ${f.tenantId} and id = ${source}`.execute(admin);
  const started = async () => {
    await f.task(agent, 'boss', { instructions: '整理一下附上的資料', sources: [source], queued: true });
    const run = await f.claim();
    assert.deepEqual(run.docs, [], 'nothing was looked up for the question');
    return { text: run.text, marked: await f.marked(run.id) };
  };
  const plain = await started();
  assert.deepEqual([plain.text.includes('大家都看得到的內容'), plain.marked, await hidden(f, [open])], [true, false, false]);
  const own = await f.doc('own', { body: '只有我看得到的內容' });
  const limited = await started();
  assert.deepEqual([limited.text.includes('只有我看得到的內容'), limited.marked, await hidden(f, [own])], [true, true, true]);
});

void test('a run that hands work on gives its mark to the new run', async () => {
  const f = await world(people);
  const [agent, helper] = [await f.agent('boss'), await f.agent('boss')];
  const child = async (run: string) => {
    const result = await f.send('boss', run, { type: 'handoff_request', to_agent_id: helper, title: '幫忙', instructions: '接著做',
      action_level: 'A0' });
    assert.equal(result.outcome, 'allowed', result.error_kind);
    return f.marked(result.task_id ?? '');
  };
  const run = await f.task(agent);
  await f.open(run, await f.doc('open'));
  assert.equal(await child(run), false);
  await f.open(run, await f.doc('own'));
  assert.equal(await child(run), true);
});

/** `boss` writes to their Agent; the task. */
const write = async (f: World, agent: string, body: string, extra: object = {}) => {
  const sent = await f.call('boss', '/agents/' + agent + '/direct-messages', { body, ...extra });
  assert.equal(sent.status, 201, sent.text);
  const id = staffRequestResult.parse(sent.json).task?.id;
  assert.ok(id);
  return id;
};

void test('the next message to an Agent starts with the mark of the messages before it', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const turn = async (doc: string) => {
    const id = await write(f, agent, '看一下文件');
    assert.equal((await f.claim()).id, id);
    const before = await f.marked(id);
    await f.open(id, doc);
    await f.finish(id);
    return before;
  };
  assert.equal(await turn(await f.doc('open')), false);
  assert.equal(await turn(await f.doc('own')), false, 'the message before read a company-wide document');
  assert.equal(await f.marked(await write(f, agent, '剛剛說了什麼')), true);
  assert.equal(await f.marked(await write(f, agent, '換個話題', { conversation: 'new' })), false, 'it takes nothing along');
});

void test('the next message also counts what a run it handed work to has read', async () => {
  const f = await world(people);
  const turn = async (doc: string) => {
    const [agent, helper] = [await f.agent('boss'), await f.agent('boss')];
    const id = await write(f, agent, '請助手看文件');
    assert.equal((await f.claim()).id, id);
    const handed = await f.send('boss', id, { type: 'handoff_request', to_agent_id: helper, title: '幫忙', instructions: '看文件',
      action_level: 'A0' });
    assert.equal(handed.outcome, 'allowed', handed.error_kind);
    const child = (await f.claim()).id;
    assert.equal(child, handed.task_id);
    await f.open(child, doc);
    await f.finish(child);
    await f.finish(id);
    assert.equal(await f.marked(id), false, 'it read nothing itself');
    const next = await write(f, agent, '結果呢');
    const marked = await f.marked(next);
    assert.equal((await f.claim()).id, next);
    return marked;
  };
  assert.equal(await turn(await f.doc('open')), false);
  assert.equal(await turn(await f.doc('own')), true);
});

void test('a message sent while the one before still runs is marked when it starts', async () => {
  const f = await world(people);
  const turn = async (doc: string) => {
    const agent = await f.agent('boss');
    const first = await write(f, agent, '看一下文件');
    assert.equal((await f.claim()).id, first);
    const next = await write(f, agent, '順便整理一下');
    await f.open(first, doc);
    await f.finish(first);
    assert.equal(await f.marked(next), false, 'the document was read after the message was sent');
    assert.equal((await f.claim()).id, next);
    return f.marked(next);
  };
  assert.equal(await turn(await f.doc('open')), false);
  assert.equal(await turn(await f.doc('own')), true);
});

void test('a note an Agent saves keeps the mark of its run, and marks each later run that finds it', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const save = async (run: string, body: string) => {
    const saved = memoryBridgeSaveResult.parse(await tool(f, run, '/memories/save', { body, tools_used: [] }));
    assert.ok(saved.outcome === 'saved' && saved.status === 'active', JSON.stringify(saved));
    const { rows } = await sql<{ from_limited: boolean }>`select from_limited from agent_memories
      where tenant_id = ${f.tenantId} and id = ${saved.id}`.execute(admin);
    return rows[0].from_limited;
  };
  const plain = await f.task(agent);
  await f.open(plain, await f.doc('open'));
  assert.equal(await save(plain, '週報固定在星期五整理'), false);
  const limited = await f.task(agent);
  await f.open(limited, await f.doc('own'));
  assert.equal(await save(limited, '演練固定在第三週舉行'), true);
  const find = async (run: string, query: string) => {
    const found = memoryBridgeSearchResult.parse(await tool(f, run, '/memories/search', { query, limit: 5 }));
    return [found.outcome === 'found' ? found.items.length : found.outcome, await f.marked(run)];
  };
  const later = await f.task(agent);
  assert.deepEqual(await find(later, '沒有人寫過的詞'), [0, false]);
  assert.deepEqual(await find(later, '週報固定'), [1, false]);
  assert.deepEqual(await find(later, '演練固定'), [1, true]);
  assert.deepEqual(await f.said('boss', later, request(user(f.ids.mate))), ['denied', 'local_only'], 'it did not open the document itself');
});

void test('a pinned note with the mark marks each run that starts with it', async () => {
  const f = await world(people);
  const started = async (marked: boolean) => {
    const agent = await f.agent('boss');
    const body = marked ? '演練固定在第三週舉行' : '週報固定在星期五整理';
    await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, pinned, written_by, data_level, from_limited)
      values (${'mem_' + agent.slice(4)}, ${f.tenantId}, ${agent}, ${f.ids.boss}, ${body}, true, 'agent', 'internal', ${marked})`.execute(admin);
    await f.task(agent, 'boss', { queued: true });
    const run = await f.claim();
    return [run.text.includes(body), await f.marked(run.id)];
  };
  assert.deepEqual(await started(false), [true, false]);
  assert.deepEqual(await started(true), [true, true]);
});

void test('work under way before the mark existed is marked when it had read any knowledge or Drive', async () => {
  const migration = readFileSync(new URL('../migrations/168-limited-knowledge-marks.sql', import.meta.url), 'utf8');
  const updates = migration.replaceAll(/^--.*$/gm, '').split(';').map((part) => part.trim()).filter((part) => part.startsWith('UPDATE'));
  assert.equal(updates.length, 3);
  const marked = await admin.transaction().execute(async (tx) => {
    // Temporary tables of the same names stand before the real ones, for this transaction only.
    await sql`create temp table agent_tasks (id text, tenant_id text default 't', agent_id text, status text, kb_level text,
      drive_touched boolean default false, limited_touched boolean default false, created_at timestamptz default now()) on commit drop`.execute(tx);
    await sql`create temp table dispatch_card_events (id text, tenant_id text default 't', actor_kind text default 'agent', actor_id text,
      occurred_at timestamptz default now(), from_limited boolean default false) on commit drop`.execute(tx);
    await sql`create temp table agent_memories (id text, tenant_id text default 't', written_by text default 'agent', source_task_id text,
      from_limited boolean default false) on commit drop`.execute(tx);
    for (const status of taskStatus.options) {
      await sql`insert into agent_tasks (id, agent_id, status, kb_level, drive_touched) values
        (${status + ' kb'}, ${status + ' kb'}, ${status}, 'internal', false),
        (${status + ' drive'}, ${status + ' drive'}, ${status}, null, true),
        (${status + ' none'}, ${status + ' none'}, ${status}, null, false)`.execute(tx);
    }
    await sql`insert into dispatch_card_events (id, actor_id) select id, agent_id from agent_tasks`.execute(tx);
    await sql`insert into dispatch_card_events (id, actor_kind, actor_id, occurred_at) values
      ('before the task', 'agent', 'running kb', now() - interval '1 day'), ('a person', 'user', 'running kb', now())`.execute(tx);
    await sql`insert into agent_memories (id, source_task_id) select id, id from agent_tasks`.execute(tx);
    await sql`insert into agent_memories (id, source_task_id, written_by) values
      ('gone', 'no such task', 'agent'), ('owner', 'running kb', 'owner')`.execute(tx);
    for (const update of updates) await sql.raw(update).execute(tx);
    const list = async (table: string, column: string) => (await sql<{ id: string }>`select id from ${sql.table(table)}
      where ${sql.ref(column)} order by id`.execute(tx)).rows.map((row) => row.id);
    return [await list('agent_tasks', 'limited_touched'), await list('dispatch_card_events', 'from_limited'), await list('agent_memories', 'from_limited')];
  });
  const read = (statuses: readonly string[]) => statuses.flatMap((status) => [status + ' kb', status + ' drive']);
  const unfinished = taskStatus.options.filter((status) => !finalTaskStatuses.includes(status));
  assert.deepEqual(marked.map((ids) => ids.toSorted()),
    [read(unfinished), read(unfinished), ['gone', ...read(taskStatus.options)]].map((ids) => ids.toSorted()));
});
