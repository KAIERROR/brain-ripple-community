import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { memoryBridgeSaveResult } from '@brain-ripple/contracts/memory';
import { admin, bot, request, user, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';

/**
 * A file that the asker attaches to a direct message is read by the asker alone, so it marks the run it gets into. Each way
 * in has a twin without a file. Also here: what the mark means for the Agent's notes, and the sentence people read.
 */
const people = ['boss', 'mate'];
const denied = ['denied', 'local_only'];
const fileName = '薪資表.txt';
const inFile = '本月薪資總額九十萬';

/** A file that `boss` uploaded for this Agent, not yet sent. */
const upload = async (f: World, agent: string) => {
  const id = 'att_' + randomUUID();
  const content = Buffer.from(inFile);
  await sql`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content)
    values (${id}, ${f.tenantId}, ${f.ids.boss}, ${agent}, ${fileName}, 'text/plain', ${content.length}, 'internal', ${content})`.execute(admin);
  return id;
};
/** The file is put on a task without the message that sends it, so that only the step under test can mark the task. */
const putOn = (f: World, file: string, task: string) =>
  sql`update attachments set task_id = ${task} where tenant_id = ${f.tenantId} and id = ${file}`.execute(admin);
/** `boss` writes to their Agent; the task. */
const write = async (f: World, agent: string, files: string[] = []) => {
  const sent = await f.call('boss', '/agents/' + agent + '/direct-messages', { body: '整理一下', attachment_ids: files });
  assert.equal(sent.status, 201, sent.text);
  const id = staffRequestResult.parse(sent.json).task?.id;
  assert.ok(id);
  return id;
};
/** A running task of the Agent that was given a file. */
const runWithFile = async (f: World, agent: string) => {
  const run = await f.task(agent);
  const file = await upload(f, agent);
  await putOn(f, file, run);
  assert.equal((await f.fetchFile(run, file)).status, 200);
  assert.equal(await f.marked(run), true);
  return run;
};

void test('a file sent with a direct message marks the work, and what it writes is read by the asker alone', async () => {
  const f = await world(people);
  const [agent, plain, helper] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss')];
  const [run, open] = [await write(f, agent, [await upload(f, agent)]), await write(f, plain)];
  assert.deepEqual([await f.marked(run), await f.marked(open)], [true, false], 'from the start');
  // Not claimed, so that neither is local work too (see `running`); what a claim is given is the next test's.
  await f.running(run);
  await f.running(open);
  assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate), { title: inFile })), denied);
  const own = await f.dispatch(run, bot(helper), { title: inFile });
  assert.deepEqual([await f.readers(own), await f.titleOf(own)], [['boss'], '派工內容']);
  const card = await f.dispatch(open, user(f.ids.mate));
  assert.deepEqual([await f.readers(card), await f.titleOf(card)], [['boss', 'mate'], '整理名單']);
});

void test('a file on a task marks it when it starts', async () => {
  const f = await world(people);
  const start = async (withFile: boolean) => {
    const agent = await f.agent('boss');
    const run = await write(f, agent);
    if (withFile) await putOn(f, await upload(f, agent), run);
    const before = await f.marked(run);
    const given = await f.claim();
    assert.equal(given.id, run);
    return [before, given.text.includes(inFile), await f.marked(run)];
  };
  assert.deepEqual(await start(true), [false, true, true]);
  assert.deepEqual(await start(false), [false, false, false]);
});

void test('a run is marked when it fetches a file', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const [run, file] = [await f.task(agent), await upload(f, agent)];
  assert.deepEqual([(await f.fetchFile(run, file)).status, await f.marked(run)], [404, false], 'the file is not on this task');
  await putOn(f, file, run);
  assert.deepEqual([await f.fetchFile(run, file), await f.marked(run)], [{ status: 200, text: inFile }, true]);
});

void test('a note with the mark that its owner pins marks every later run of that Agent, and of no other', async () => {
  const f = await world(people);
  const [agent, other] = [await f.agent('boss'), await f.agent('boss')];
  const next = async (of: string) => {
    const queued = await f.task(of, 'boss', { queued: true });
    const run = await f.claim();
    assert.equal(run.id, queued);
    return { id: run.id, state: [run.text.includes('九十萬'), await f.marked(run.id)] };
  };
  const saved = memoryBridgeSaveResult.parse((await f.bridgeCall('boss', '/tasks/' + await runWithFile(f, agent) + '/memories/save',
    { body: '本月薪資總額是九十萬', tools_used: [] })).json);
  assert.ok(saved.outcome === 'saved' && saved.status === 'active', JSON.stringify(saved));
  assert.deepEqual((await next(agent)).state, [false, false], 'the note is not pinned yet');
  const { rows: [note] } = await sql<{ updated_at: Date }>`select updated_at from agent_memories
    where tenant_id = ${f.tenantId} and id = ${saved.id}`.execute(admin);
  const pinned = await f.call('boss', '/memories/' + saved.id, { pinned: true, updated_at: note.updated_at.toISOString() }, 'PATCH');
  assert.equal(pinned.status, 200, pinned.text);
  for (let turn = 1; turn <= 2; turn += 1) {
    const run = await next(agent);
    assert.deepEqual(run.state, [true, true], 'run ' + String(turn));
    assert.deepEqual(await f.said('boss', run.id, request(user(f.ids.mate))), denied);
  }
  const free = await next(other);
  assert.deepEqual(free.state, [false, false]);
  assert.deepEqual(await f.readers(await f.dispatch(free.id, user(f.ids.mate))), ['boss', 'mate']);
});

void test('a person who may not pass limited work on reads why, and that it may come from memory, without a name', async () => {
  const f = await world(people);
  const helper = await f.agent('boss');
  const run = await runWithFile(f, helper);
  const card = await f.place(user(f.ids.boss), bot(helper));
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })),
    ['allowed', undefined]);
  const answer = await f.step('boss', card, 'redispatch', { to: user(f.ids.mate) });
  assert.deepEqual([answer.status, answer.code], [422, 'CARD_WORDS_LIMITED']);
  const { error } = JSON.parse(answer.text) as { error: { message: string } };
  assert.equal(error.message, '這件工作用過只有部分人看得到的內容，也可能來自 Agent 的記憶，'
    + '只能派給你自己的 Agent。要請別人做，請自己把交代內容傳給對方。');
  assert.ok(!answer.text.includes(fileName));
});
