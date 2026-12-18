import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kbSearchResult, kbTree } from '@brain-ripple/contracts/kb';
import { AuthzUnavailable } from '../src/authz.ts';
import { bot, question, subject, sync, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';

/**
 * What a run on a dispatch card finds in the knowledge base. With readers besides the asker and their own Agents:
 * company-wide documents up to the card's level, in what is put into the run and in its tools alike. Among the asker's
 * own: what the asker reads.
 */
const people = ['boss', 'mate'];
const asks = { asks: question };
/** What the run's tools show it; `opens` = those of `docs` it may open. */
const tools = async (f: World, run: string, docs: string[]) => {
  const call = async (path: string, body: object = {}) => {
    const got = await f.bridgeCall('boss', '/tasks/' + run + path, body);
    assert.equal(got.status, 200, got.text);
    return got.json;
  };
  const search = kbSearchResult.parse(await call('/kb/search', { query: subject, limit: 10 })).items.map((hit) => hit.doc.id);
  const list = kbTree.parse(await call('/kb/list')).items.flatMap((space) => space.docs.map((doc) => doc.id));
  const opens: string[] = [];
  for (const id of docs) {
    const got = await f.bridgeCall('boss', '/tasks/' + run + '/kb/docs/' + id);
    if (got.status === 200) opens.push(id);
    else assert.equal(got.status, 404, got.text);
  }
  return { search: search.toSorted(), list: list.toSorted(), opens: opens.toSorted() };
};

void test('a run on a card that others read finds only company-wide documents', async () => {
  const f = await world(people);
  const docs = [await f.doc('open'), await f.doc('own'), await f.doc('team'), await f.doc('waiting')];
  const [open] = docs;
  const card = await f.heldBefore(bot(await f.agent('boss')), asks);
  assert.deepEqual(await f.readers(card), ['boss', 'mate']);
  const run = await f.claim();
  assert.deepEqual(run.docs, [open]);
  assert.deepEqual(await tools(f, run.id, docs), { search: [open], list: [open], opens: [open] });
  assert.deepEqual([await f.marked(run.id), await f.without(card, open)], [false, []], 'every reader of the card may read what the run found');
});

void test('a document in a folder not set up yet is not company-wide, also where the read rule lets every document through', async () => {
  const f = await world(people);
  const open = await f.doc('open');
  const waiting = await f.doc('waiting');
  // The sync writer reads every document, waiting ones too: only the check of the company-wide documents itself leaves it out.
  assert.equal(await f.limitedForWriter([open]), false);
  assert.equal(await f.limitedForWriter([open, waiting]), true);
});

void test('a run on a card among the asker\'s own finds what the asker reads, and is marked', async () => {
  const f = await world(people);
  const docs = [await f.doc('open'), await f.doc('own'), await f.doc('team')];
  const card = await f.dispatch(await f.task(await f.agent('boss')), bot(await f.agent('boss')), { expected_output: question });
  assert.deepEqual(await f.readers(card), ['boss']);
  const run = await f.claim();
  assert.deepEqual([run.docs.toSorted(), await f.marked(run.id)], [docs.toSorted(), true]);
  const all = docs.toSorted();
  assert.deepEqual(await tools(f, run.id, docs), { search: all, list: all, opens: all });
  for (const id of docs) assert.deepEqual(await f.without(card, id), []);
});

void test('a run on a card that others read finds nothing above the level of the card', async () => {
  const f = await world(people);
  const [low, high] = [await f.doc('open', { level: 'public' }), await f.doc('open')];
  const level = { ...asks, level: 'public', itemLevel: 'public' } as const;
  const found = async () => {
    const run = await f.claim();
    const { search, opens } = await tools(f, run.id, [low, high]);
    return { docs: run.docs.toSorted(), search, opens };
  };
  await f.heldBefore(bot(await f.agent('boss')), level);
  assert.deepEqual(await found(), { docs: [low], search: [low], opens: [low] });
  // A card of that level without other readers, and one of the document's level with them.
  const both = [low, high].toSorted();
  const alone = await f.dispatch(await f.task(await f.agent('boss'), 'boss', { level: 'public' }), bot(await f.agent('boss')),
    { expected_output: question });
  assert.equal((await f.card(alone)).data_level, 'public');
  assert.deepEqual(await found(), { docs: both, search: both, opens: both });
  await f.heldBefore(bot(await f.agent('boss')), asks);
  assert.deepEqual(await found(), { docs: both, search: both, opens: both });
});

void test('a run handed work by a run on a card finds no more than that run does', async () => {
  const f = await world(people);
  const docs = [await f.doc('open'), await f.doc('own'), await f.doc('waiting')];
  const [open] = docs;
  await f.heldBefore(bot(await f.agent('boss')), asks);
  const first = await f.claim();
  const handed = await f.send('boss', first.id, { type: 'handoff_request', to_agent_id: await f.agent('boss'), title: '幫忙',
    instructions: '接著查', action_level: 'A0' });
  assert.equal(handed.outcome, 'allowed', handed.error_kind);
  const child = await f.claim();
  assert.equal(child.id, handed.task_id);
  assert.equal((await f.taskRow(child.id)).dispatch_card_id, null, 'only its parent is the card\'s own');
  assert.deepEqual([child.docs, await f.marked(child.id)], [[open], false]);
  assert.deepEqual(await tools(f, child.id, docs), { search: [open], list: [open], opens: [open] });
});

void test('a run on a card finds nothing while the permission service does not answer', async (t) => {
  const f = await world(people);
  const docs = [await f.doc('open'), await f.doc('own')];
  const [open] = docs;
  const agent = await f.agent('boss');
  await f.heldBefore(bot(agent), asks);
  // Only the question who may read what goes unanswered, once: a later answer must not widen what the run is given.
  const silent = () => t.mock.method(sync.authz, 'listReadableKbDocs', () => Promise.reject(new AuthzUnavailable()), { times: 1 });
  const asked = silent();
  const run = await f.claim();
  assert.equal(asked.mock.callCount() > 0, true);
  asked.mock.restore();
  assert.deepEqual([run.docs, await f.marked(run.id)], [[], false]);
  const tool = silent();
  assert.equal((await f.bridgeCall('boss', '/tasks/' + run.id + '/kb/search', { query: subject, limit: 10 })).status, 503);
  tool.mock.restore();
  assert.deepEqual(await tools(f, run.id, docs), { search: [open], list: [open], opens: [open] }, 'it answers again');
});
