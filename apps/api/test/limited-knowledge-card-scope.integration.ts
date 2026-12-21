import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { kbSearchResult, kbTree } from '@brain-ripple/contracts/kb';
import { AuthzUnavailable } from '../src/authz.ts';
import { settled } from './fga-test.ts';
import { admin, bot, orchestrator, question, subject, sync, world } from './limited-knowledge-world.ts';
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

void test('a run on a card gets no document its asker may no longer read while the permission service still names it', async (t) => {
  const f = await world(people);
  const words = '極光演練安排在每月第三週的北棟';
  const doc = await f.doc('open', { level: 'confidential', body: words });
  const level = { ...asks, level: 'confidential', itemLevel: 'confidential' } as const;
  const card = await f.heldBefore(bot(await f.agent('boss')), level);
  assert.deepEqual(await f.readers(card), ['boss', 'mate'], 'control: somebody besides the asker reads the card');
  const run = await f.claim();
  assert.deepEqual([run.docs, run.text.includes(words)], [[doc], true], 'control: put into the run before the change');
  assert.deepEqual(await tools(f, run.id, [doc]), { search: [doc], list: [doc], opens: [doc] }, 'control: found before the change');
  // Two more pieces of work: one claimed while the change is made, one after it.
  await f.heldBefore(bot(await f.agent('boss')), level);
  const last = await f.heldBefore(bot(await f.agent('boss')), level);

  const company = { type: 'tenant', id: f.tenantId } as const;
  /** The asker's position in the database. The permission service learns of it only when the company is pushed to it. */
  const move = (tier: 'inner' | 'outer') => sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.boss}`.execute(admin);
  const ceiling = orchestrator.chainCeiling.bind(orchestrator);
  const readable = sync.authz.listReadableKbDocs.bind(sync.authz);
  /**
   * Does `ask` with the asker moved down right after the run's own access check, the last one that asks whether a change
   * waits; what is looked up for the card comes next. Then `later`, with the change still waiting.
   */
  const whileMoved = async <T>(ask: () => Promise<T>, later: () => Promise<void>) => {
    const change = { made: false };
    const answers: boolean[] = [];
    const checked = t.mock.method(orchestrator, 'chainCeiling', async (...args: Parameters<typeof ceiling>) => {
      const result = await ceiling(...args);
      if (!change.made) {
        change.made = true;
        await move('outer');
        await sync.markPendingCommitted(f.tenantId, company);
      }
      return result;
    });
    const listed = t.mock.method(sync.authz, 'listReadableKbDocs', async (...args: Parameters<typeof readable>) => {
      const ids = await readable(...args);
      if (change.made) answers.push(ids.includes(doc));
      return ids;
    });
    try {
      return await sync.withRetryPaused(async () => {
        const got = await ask();
        assert.equal(change.made, true, 'control: the asker was moved during the request');
        assert.equal(answers.length > 0 && answers.every(Boolean), true, 'control: the permission service still named the document');
        await later();
        return got;
      });
    } finally {
      checked.mock.restore();
      listed.mock.restore();
      await move('inner');
      await sync.markPendingCommitted(f.tenantId, company);
      await sync.flush(f.tenantId, [company]);
      await settled(admin, f.tenantId);
    }
  };

  for (const { path, body, status } of [
    { path: '/kb/search', body: { query: subject, limit: 10 }, status: 200 },
    { path: '/kb/list', body: {}, status: 200 },
    { path: '/kb/docs/' + doc, body: {}, status: 404 },
  ]) {
    const ask = () => f.bridgeCall('boss', '/tasks/' + run.id + path, body);
    const got = await whileMoved(ask, async () => {
      const next = await ask();
      assert.deepEqual([next.status, next.text.includes(doc), next.text.includes(words)], [503, false, false],
        path + ' is not answered while it waits');
    });
    assert.deepEqual([got.status, got.text.includes(doc), got.text.includes(words)], [status, false, false], path);
  }
  assert.deepEqual(await tools(f, run.id, [doc]), { search: [doc], list: [doc], opens: [doc] }, 'control: found again once put back');

  const given = await whileMoved(() => f.claim(), async () => {
    assert.deepEqual((await f.bridgeCall('boss', '/claim')).json, { task: null }, 'work is not handed out while it waits');
    const left = (await sql<{ status: string }>`select status from agent_tasks where tenant_id = ${f.tenantId}
      and dispatch_card_id = ${last}`.execute(admin)).rows.map((row) => row.status);
    assert.deepEqual(left, ['queued'], 'it is left for the next claim');
  });
  assert.deepEqual([given.docs, given.text.includes(doc), given.text.includes(words)], [[], false, false]);
  assert.deepEqual((await f.claim()).docs, [doc], 'control: put into the next run once put back');
});
