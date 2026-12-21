import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { admin, question, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';

/** Task levels and read records of claims with a knowledge source. The question of `asks` finds no document. */
const people = ['boss', 'mate'];
const asks = '整理一下附上的資料';

/** The knowledge base as a source of `level`. */
const attach = async (f: World, level = 'public') => {
  const id = 'src_' + randomUUID();
  await sql`insert into sources (id, tenant_id, kind, uri, title, created_by, data_level)
    values (${id}, ${f.tenantId}, 'kb', ${await f.sourceId()}, '附上的來源', ${f.ids.boss}, ${level})`.execute(admin);
  return id;
};
/** A task sent to the Agent itself, outside every channel, that waits to be claimed. */
const ask = (f: World, agent: string, sources: string[], who = 'boss') =>
  f.task(agent, who, { instructions: asks, sources, queued: true });
const claimed = async (f: World, who = 'boss') => {
  const run = await f.claim(who);
  assert.deepEqual(run.docs, [], 'nothing was looked up for the question');
  return run;
};
/** The documents recorded as opened by the task. */
const opened = async (f: World, task: string) => (await sql<{ actor_id: string; object_id: string; metadata: object }>`
  select actor_id, object_id, metadata from audit_records where tenant_id = ${f.tenantId} and action = 'kb.doc_opened'
    and metadata->>'task_id' = ${task} order by object_id, seq`.execute(admin)).rows;
const record = (f: World, task: string, agent: string, who: string, doc: string, level: string) =>
  ({ actor_id: f.ids[who], object_id: doc, metadata: { data_level: level, via: 'agent', task_id: task, agent_id: agent } });
const byDoc = (rows: ReturnType<typeof record>[]) => rows.toSorted((a, b) => a.object_id < b.object_id ? -1 : 1);
const raises = async (f: World, task: string) => (await sql<{ metadata: object }>`select metadata from audit_records
  where tenant_id = ${f.tenantId} and action = 'task.level_raised' and object_id = ${task} order by seq`.execute(admin))
  .rows.map((row) => row.metadata);
/** Claims the one waiting task, which is refused: nothing is given. Its [status, kind, words]. */
const refusal = async (f: World, task: string) => {
  await f.heartbeat('boss');
  const answer = await f.bridgeCall('boss', '/claim');
  assert.deepEqual([answer.status, answer.json], [200, { task: null }], 'nothing is given');
  const row = (await sql<{ status: string; error_kind: string | null; error_message: string | null }>`select status, error_kind, error_message
    from agent_tasks where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin)).rows[0];
  return [row.status, row.error_kind, row.error_message];
};
const forDocuments = ['failed', 'permission', '附上的來源裡有這個 Agent 不能看的內容，工作未執行。請改用別的 Agent，或拿掉來源再試。'];
const forAnotherReason = ['failed', 'permission', '權限已變更，工作未執行。'];
/** [the task's level, the level it has read in the knowledge base] */
const levels = async (f: World, task: string) => {
  const row = await f.taskRow(task);
  return [row.data_level, row.kb_level];
};

void test('a task has the highest level in its claim context', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  await f.doc('open', { level: 'internal', body: '甲號內容' });
  await f.doc('open', { level: 'confidential', body: '乙號內容' });
  const task = await ask(f, agent, [await attach(f, 'public')]);
  assert.deepEqual(await levels(f, task), ['internal', null]);
  const run = await claimed(f);
  assert.deepEqual([run.id, run.text.includes('甲號內容'), run.text.includes('乙號內容')], [task, true, true]);
  assert.equal(run.level, 'confidential');
  assert.deepEqual(await levels(f, task), ['confidential', 'confidential']);
  assert.deepEqual(await raises(f, task), [{ from: 'internal', to: 'confidential', cause: 'kb' }]);
});

void test('a task level includes the level of its source', async () => {
  const f = await world(people);
  await f.doc('open', { level: 'internal', body: '甲號內容' });
  const task = await ask(f, await f.agent('boss'), [await attach(f, 'confidential')]);
  const run = await claimed(f);
  assert.deepEqual([run.text.includes('甲號內容'), run.level], [true, 'confidential']);
  assert.deepEqual(await levels(f, task), ['confidential', 'internal'], 'the documents themselves are internal');
  assert.deepEqual(await raises(f, task), [], 'not because of a document');
});

void test('each claim records the documents in its context once', async () => {
  const f = await world(people);
  const agent = await f.agent('mate');
  const low = await f.doc('open', { level: 'internal', body: '甲號內容' });
  const high = await f.doc('open', { level: 'confidential', body: '乙號內容' });
  const hidden = await f.doc('own', { level: 'internal', body: '丙號內容' });
  const excluded = await f.doc('open', { level: 'internal', body: '丁號內容' });
  const archived = await f.doc('open', { level: 'internal', body: '戊號內容' });
  await sql`update kb_docs set path = replace(path, '.md', '-密碼.md') where tenant_id = ${f.tenantId} and id = ${excluded}`.execute(admin);
  await sql`update kb_docs set archived = true where tenant_id = ${f.tenantId} and id = ${archived}`.execute(admin);
  const readable = await f.reads('mate');
  assert.deepEqual([low, high, hidden, excluded].map((id) => readable.includes(id)), [true, true, false, true]);

  // The same knowledge base as two sources.
  const sources = [await attach(f), await attach(f)];
  const task = await ask(f, agent, sources, 'mate');
  const run = await claimed(f, 'mate');
  assert.deepEqual(run.refs.toSorted(), sources.map((id) => 'source:' + id).toSorted());
  const shown = (text: string) => ['甲', '乙', '丙', '丁', '戊'].filter((name) => text.includes(name + '號內容'));
  assert.deepEqual(shown(run.text), ['甲', '乙']);
  const first = [record(f, task, agent, 'mate', low, 'internal'), record(f, task, agent, 'mate', high, 'confidential')];
  assert.deepEqual(await opened(f, task), byDoc(first));

  // Claimed again, with one document archived.
  await sql`update kb_docs set archived = true where tenant_id = ${f.tenantId} and id = ${high}`.execute(admin);
  await sql`update agent_tasks set status = 'queued', claimed_by_bridge = null, lease_until = null
    where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin);
  const again = await claimed(f, 'mate');
  assert.deepEqual([again.id, shown(again.text), again.level], [task, ['甲'], 'confidential']);
  assert.deepEqual(await opened(f, task), byDoc([...first, first[0]]));
  assert.deepEqual(await levels(f, task), ['confidential', 'confidential']);
  assert.equal((await raises(f, task)).length, 1);
});

void test('a source gives its 20 newest documents', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const oldest = await f.doc('open', { level: 'confidential', body: '最舊的內容' });
  await sql`update kb_docs set updated_at = now() - interval '1 day' where tenant_id = ${f.tenantId} and id = ${oldest}`.execute(admin);
  const docs: string[] = [];
  for (let n = 1; n <= 20; n += 1) docs.push(await f.doc('open', { level: 'internal', body: '第' + String(n) + '號內容' }));
  const task = await ask(f, agent, [await attach(f)]);
  const run = await claimed(f);
  assert.deepEqual([run.text.includes('最舊的內容'), run.text.includes('第1號內容'), run.text.includes('第20號內容')], [false, true, true]);
  assert.equal(run.level, 'internal');
  assert.deepEqual(await opened(f, task), byDoc(docs.map((id) => record(f, task, agent, 'boss', id, 'internal'))));
});

void test('a claim and its read records are saved together', async (t) => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const doc = await f.doc('open', { level: 'confidential', body: '甲號內容' });
  const task = await ask(f, agent, [await attach(f)]);
  await f.heartbeat('boss');
  const keep = audit.record.bind(audit);
  let refused = 0;
  const broken = t.mock.method(audit, 'record', (...[tx, input]: Parameters<typeof keep>) => {
    if ((input as { action: string }).action !== 'kb.doc_opened') return keep(tx, input);
    refused += 1;
    return Promise.reject(new Error('audit store down'));
  });
  const failed = await f.bridgeCall('boss', '/claim');
  assert.deepEqual([failed.status, refused, failed.text.includes('甲號內容')], [500, 1, false], failed.text);
  const held = async () => (await sql<{ status: string; claimed_by_bridge: string | null }>`select status, claimed_by_bridge
    from agent_tasks where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin)).rows;
  assert.deepEqual(await held(), [{ status: 'queued', claimed_by_bridge: null }]);
  assert.deepEqual([await levels(f, task), await raises(f, task), await opened(f, task)], [['internal', null], [], []]);

  broken.mock.restore();
  const run = await claimed(f);
  assert.deepEqual([run.id, run.text.includes('甲號內容')], [task, true]);
  assert.deepEqual(await opened(f, task), [record(f, task, agent, 'boss', doc, 'confidential')]);
});

void test('a claim context is within the level the Agent reads', async () => {
  const f = await world(people);
  const [near, far] = [await f.agent('boss', 'team', 'inner'), await f.agent('boss', 'team', 'outer')];
  const low = await f.doc('open', { level: 'internal', body: '甲號內容' });
  const high = await f.doc('open', { level: 'confidential', body: '乙號內容' });
  const source = await attach(f, 'public');
  const refused = await ask(f, far, [source]);
  assert.deepEqual(await refusal(f, refused), forDocuments);
  assert.deepEqual((await sql<{ object_id: string; metadata: object }>`select object_id, metadata from audit_records
    where tenant_id = ${f.tenantId} and action = 'authz.agent_refused'`.execute(admin)).rows,
  [{ object_id: far, metadata: { agent_id: far, stage: 'claim', reason: 'chain_reach' } }]);
  assert.deepEqual(await opened(f, refused), []);

  // The same source for an inner Agent.
  const given = await ask(f, near, [source]);
  const run = await claimed(f);
  assert.deepEqual([run.id, run.text.includes('乙號內容'), run.level], [given, true, 'confidential']);
  assert.deepEqual(await opened(f, given),
    byDoc([record(f, given, near, 'boss', low, 'internal'), record(f, given, near, 'boss', high, 'confidential')]));
});

void test('a task keeps its level when its claim context is within it', async () => {
  const f = await world(people);
  const agent = await f.agent('boss', 'team', 'outer');
  const docs = [await f.doc('open', { level: 'public', body: '甲號內容' }), await f.doc('open', { level: 'internal', body: '乙號內容' })];
  const task = await ask(f, agent, [await attach(f, 'public')]);
  const run = await claimed(f);
  assert.deepEqual([run.id, run.text.includes('甲號內容'), run.text.includes('乙號內容'), run.level], [task, true, true, 'internal']);
  assert.deepEqual(await levels(f, task), ['internal', 'internal']);
  assert.deepEqual(await raises(f, task), []);
  assert.deepEqual(await opened(f, task),
    byDoc([record(f, task, agent, 'boss', docs[0], 'public'), record(f, task, agent, 'boss', docs[1], 'internal')]));
});

void test('task levels and read records follow the references of the claim context', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const doc = await f.doc('own', { level: 'confidential', body: '甲號內容' });
  const key = randomUUID().slice(0, 8);
  const channel = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by, data_level)
    values (${channel}, ${f.tenantId}, ${'refs-' + key}, '', 'public', ${f.ids.boss}, 'internal')`.execute(admin);
  const messages = Array.from({ length: 50 }, (_, n) => 'msg_' + key + '_' + String(n + 1).padStart(2, '0'));
  const links = Array.from({ length: 49 }, (_, n) => 'src_a' + key + '_' + String(n + 1).padStart(2, '0'));
  // The last of the sources, by its id and by when it was made.
  const last = 'src_z' + key;
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
    select id, ${f.tenantId}, ${channel}, n, '一般', '訊息', ${f.ids.boss}, 'user'
    from unnest(${messages}::text[]) with ordinality as x(id, n)`.execute(admin);
  await sql`insert into sources (id, tenant_id, kind, uri, title, created_by, data_level)
    select id, ${f.tenantId}, 'url', 'https://example.test/' || id, '連結', ${f.ids.boss}, 'public'
    from unnest(${links}::text[]) as x(id)`.execute(admin);
  await sql`insert into sources (id, tenant_id, kind, uri, title, created_by, data_level)
    values (${last}, ${f.tenantId}, 'kb', ${await f.sourceId()}, '附上的來源', ${f.ids.boss}, 'public')`.execute(admin);
  const workItem = await f.item('boss', 'internal');
  const started = async (sources: string[]) => {
    const task = await f.task(agent, 'boss', { instructions: asks, messages, workItem, sources, queued: true });
    const run = await claimed(f);
    assert.deepEqual([run.id, run.refs.length], [task, 100]);
    return { task, run };
  };

  const full = await started([...links, last]);
  assert.deepEqual([full.run.refs.includes('source:' + last), full.run.text.includes('甲號內容'), full.run.level], [false, false, 'internal']);
  assert.deepEqual(await levels(f, full.task), ['internal', null]);
  assert.deepEqual([await f.marked(full.task), await opened(f, full.task)], [false, []]);

  // One link less: the source is in the references.
  const fits = await started([...links.slice(1), last]);
  assert.deepEqual([fits.run.refs.includes('source:' + last), fits.run.text.includes('甲號內容'), fits.run.level], [true, true, 'confidential']);
  assert.deepEqual(await levels(f, fits.task), ['confidential', 'confidential']);
  assert.deepEqual([await f.marked(fits.task), await opened(f, fits.task)],
    [true, [record(f, fits.task, agent, 'boss', doc, 'confidential')]]);
});

/** The messages of refused claims. `raise` sends a task with the source and then raises one other level. */
const refusedWithoutDocuments = async (raise: (f: World, agent: string, source: string) => Promise<string>) => {
  const f = await world(people);
  const agent = await f.agent('boss', 'team', 'outer');
  await f.doc('open', { level: 'internal', body: '甲號內容' });
  assert.deepEqual(await refusal(f, await raise(f, agent, await attach(f))), forAnotherReason, 'the documents are within the ceiling');
  await f.doc('open', { level: 'confidential', body: '乙號內容' });
  assert.deepEqual(await refusal(f, await raise(f, agent, await attach(f))), forAnotherReason, 'a document is above it too');
  // Control: the documents alone.
  assert.deepEqual(await refusal(f, await ask(f, agent, [await attach(f)])), forDocuments);
};

void test('a task above the ceiling by its work item gets the general message', () => refusedWithoutDocuments(async (f, agent, source) => {
  const workItem = await f.item('boss', 'internal');
  const task = await f.task(agent, 'boss', { instructions: asks, sources: [source], workItem, queued: true });
  await sql`update work_items set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${workItem}`.execute(admin);
  return task;
}));

void test('a task above the ceiling by its channel thread gets the general message', () => refusedWithoutDocuments(async (f, agent, source) => {
  const key = randomUUID().slice(0, 8);
  const [channel, message] = ['chn_' + key, 'msg_' + key];
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by, data_level)
    values (${channel}, ${f.tenantId}, ${'thread-' + key}, '', 'public', ${f.ids.boss}, 'internal')`.execute(admin);
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
    values (${message}, ${f.tenantId}, ${channel}, 1, '一般', '訊息', ${f.ids.boss}, 'user')`.execute(admin);
  const task = await f.task(agent, 'boss', { instructions: asks, sources: [source], messages: [message], queued: true });
  await sql`update agent_tasks set thread_level = 'internal', summary_level = 'internal'
    where tenant_id = ${f.tenantId} and id = ${task}`.execute(admin);
  await sql`update channels set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${channel}`.execute(admin);
  return task;
}));

void test('a task above the ceiling by its source level gets the general message', () => refusedWithoutDocuments(async (f, agent, source) => {
  const task = await ask(f, agent, [source]);
  await sql`update sources set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${source}`.execute(admin);
  return task;
}));

/** Finishes the task with an answer that found nothing; [what was counted, the questions kept for the admin]. */
const notFound = async (f: World, task: string) => {
  await f.finish(task, 'boss', '查不到相關的資料。');
  const counted = (await sql<{ metadata: object }>`select metadata from audit_records
    where tenant_id = ${f.tenantId} and action = 'kb.question_answered' and object_id = ${task}`.execute(admin)).rows;
  const kept = (await sql<{ question: string }>`select question from kb_unanswered_questions
    where tenant_id = ${f.tenantId} and task_id = ${task}`.execute(admin)).rows;
  return [counted.map((row) => row.metadata), kept.map((row) => row.question)];
};
const withoutSource = { has_source: false, citation_count: 0 };

void test('question counts leave out a task that read only its source', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  await f.doc('open', { level: 'internal', body: '甲號內容' });
  const task = await ask(f, agent, [await attach(f)]);
  assert.ok((await claimed(f)).text.includes('甲號內容'));
  assert.deepEqual(await levels(f, task), ['internal', 'internal']);
  assert.deepEqual(await notFound(f, task), [[], []]);

  // Control: the same question and answer without a source.
  const plain = await ask(f, agent, []);
  assert.equal((await claimed(f)).id, plain);
  assert.deepEqual(await notFound(f, plain), [[withoutSource], [asks]]);
});

void test('question counts include a task that found a document', async () => {
  const f = await world(people);
  const doc = await f.doc('open', { level: 'internal' });
  const source = await attach(f);
  const task = await f.task(await f.agent('boss'), 'boss', { instructions: question, sources: [source], queued: true });
  const run = await f.claim();
  assert.deepEqual([run.id, run.docs, run.refs.includes('source:' + source)], [task, [doc], true]);
  assert.deepEqual(await notFound(f, task), [[withoutSource], [question]]);
});
