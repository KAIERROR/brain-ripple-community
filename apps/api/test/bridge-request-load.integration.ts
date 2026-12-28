// A real Bridge at the real request limit, with the real service and database behind it: five tasks ask for all their
// knowledge lookups at once while one round of knowledge sync runs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmThreadPage } from '@brain-ripple/contracts/dm';
import { kbSourceRecord, kbSyncRunList } from '@brain-ripple/contracts/kb';
import { kbCallLimit, kbQaTools } from '../../bridge/src/kb-qa.ts';
import { syncKnowledgeOnce } from '../../bridge/src/kb-sync.ts';
import { createApp } from '../src/app.ts';
import { bridgeSlotLimits } from '../src/bridge-slots.ts';
import { bridgeOnlineMs } from '../src/computer-use-guard.ts';
import { Orchestrator } from '../src/orchestration.ts';
import {
  access, api, audited, call, db, fixtures, orchestrator, people, personal, recordingAudit, resolveSession, run, send, sleep,
  startWorld, task, waitUntil,
} from './dm-world.ts';
import { confirmedPair } from './pair-confirmed.ts';

// How long the Bridge waits for one answer. It does not export these; the server's own limit is bridgeOnlineMs.
const claimMs = 30_000; // apps/bridge-mock/src/bridge.ts:801
const completeMs = 10_000; // apps/bridge-mock/src/bridge.ts:240
const syncMs = 30_000; // apps/bridge/src/kb-sync.ts:88

const lookingUp = 5;
/** The tasks that look things up, and one that only finishes. */
const atFirst = lookingUp + 1;
/** A batch of a sync has at most 200 changes, so the round sends two. */
const documents = 210;

interface Answer { path: string; status: number; ms: number; at: number }
const slowest = (answers: Answer[]) => Math.max(...answers.map(({ ms }) => ms));

function gate() {
  let open = () => { /* replaced below */ };
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** Fails with an assertion when `ready` is not true in time. */
const until = (ready: () => boolean, ms: number, label: string) => waitUntil(() => ready() || undefined, ms, label)
  .catch((error: unknown) => { assert.fail(String(error)); });

/** A repository with short documents, so that the server has little text to index. */
function makeVault(vault: string) {
  const git = (...args: string[]) => execFileSync('git',
    ['-c', 'user.name=fake', '-c', 'user.email=fake@brain-ripple.test', ...args], { cwd: vault, stdio: 'pipe' });
  mkdirSync(join(vault, 'docs'));
  for (let n = 0; n < documents; n += 1) {
    writeFileSync(join(vault, 'docs', 'doc-' + String(n) + '.md'),
      '---\nclassification: 公開\n---\n\n# Fake plan ' + String(n) + '\n\nfake plan text\n');
  }
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
}

void test('a Bridge at its request limit keeps its heartbeat, claims and finishes its tasks in time and loses nothing', { timeout: 120_000 }, async (t) => {
  await startWorld();
  const vault = mkdtempSync(join(tmpdir(), 'bridge-request-load-'));
  t.after(() => { rmSync(vault, { recursive: true, force: true }); });
  makeVault(vault);
  const source = await call('alice', '/kb/sources',
    { name: 'load ' + run, repo: 'fake/load-' + run, branch: 'main', sync_user_id: people.alice.id });
  assert.equal(source.status, 201, JSON.stringify(source.json));
  const sourceId = kbSourceRecord.parse(source.json).id;
  const paired = await call('alice', '/bridges', await confirmedPair((p, b) => call('alice', p, b), { device_name: 'load ' + run }));
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const { token } = bridgePairResult.parse(paired.json);

  // ---- The service of dm-world.ts once more, with the limit on. Only the Bridge uses it.
  const app = createApp(db, resolveSession, recordingAudit, {
    agentAccess: access, bridgeTokenPepper: 'test-pepper-' + run, // as in dm-world.ts, where the Bridge is paired
    orchestrator: new Orchestrator(db, recordingAudit, access, { limitBridgeRequests: true, log: () => undefined }),
  });
  const answers: Answer[] = [];
  /** All slots are taken: the tasks may start, and the requests that wait at the door go on. */
  const full = gate();
  /** The slots are given back. */
  const free = gate();
  const atDoor = new Set<'claim' | 'changes'>();
  const begun = new Map<string, number>();
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: async (request, env) => {
    const started = performance.now();
    const { pathname: path } = new URL(request.url);
    // A claim or a batch that came in before the slots are taken would hold one of them.
    const door = path.endsWith('/changes') ? 'changes' : path === bridgePaths.claim && begun.size >= atFirst ? 'claim' : undefined;
    if (door) {
      atDoor.add(door);
      await full.opened;
    }
    const response = await app.fetch(request, env);
    const at = performance.now();
    answers.push({ path, status: response.status, ms: at - started, at });
    return response;
  } }) as Server;
  await new Promise((resolve) => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);

  /** Sends a request whose content stays open until the slots are given back. False: the limit refused it. */
  function takeSlot() {
    const reading = gate();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reading.open();
        await free.opened;
        controller.close(); // not a heartbeat: the service answers 400 and does nothing
      },
    }, { highWaterMark: 0 });
    const answer = Promise.resolve(app.request(bridgePaths.heartbeat, { method: 'POST', body, duplex: 'half',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': '2' } } as RequestInit));
    return Promise.race([reading.opened.then(() => true), answer.then(() => false)]);
  }

  // ---- The Bridge, with the heartbeat it has by default
  const replies = new Map<string, string>();
  const lookups = { answered: 0, failed: 0 };
  const bridge = startBridge({
    apiUrl: url, token, accounts: personal, log: () => undefined,
    maxTasks: atFirst + 1, // room for the task that is sent while the Bridge is busy
    kb: (id, signal) => kbQaTools(url, token, id, signal),
    async execute({ task_id: id }, { emit, streamText, kb }) {
      assert.ok(streamText && kb, 'the task streams and has the knowledge tools');
      const turn = begun.size;
      begun.set(id, performance.now());
      const text = 'fake reply ' + String(turn) + ': ' + 'words '.repeat(200) + 'end';
      replies.set(id, text);
      await full.opened;
      if (turn < lookingUp) {
        const typing = setInterval(() => { streamText('fake words '); }, 20);
        const found = await Promise.allSettled(Array.from({ length: kbCallLimit }, (_, n): Promise<unknown> =>
          n % 2 === 0 ? kb.search('fake plan') : kb.list()));
        clearInterval(typing);
        for (const { status } of found) lookups[status === 'fulfilled' ? 'answered' : 'failed'] += 1;
        await emit([{ type: 'text', text }]);
      }
      return { status: 'succeeded', text, summary: 'done', engine: 'claude', account: 'personal', model_used: 'sonnet' };
    },
  });
  // As in server.ts: every 5 seconds the service takes the tasks of a Bridge that counts as offline away from it.
  const stopSweep = orchestrator.startBridgeSweep();
  const stopSync = new AbortController();
  t.after(async () => {
    full.open();
    free.open();
    stopSweep();
    stopSync.abort();
    await bridge.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  // ---- The load
  const asked: string[] = [];
  for (let n = 0; n < atFirst; n += 1) {
    asked.push((await send('alice', fixtures.alicesOwn.id, 'fake question ' + String(n))).task.id);
  }
  await until(() => begun.size === atFirst, 20_000, 'the running tasks');
  const started = await call('alice', '/kb/sources/' + sourceId + '/sync', undefined, 'POST');
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const synced = syncKnowledgeOnce(url, token, AbortSignal.any([stopSync.signal, AbortSignal.timeout(75_000)]), vault)
    .catch((error: unknown) => error);
  await until(() => atDoor.size === 2, 15_000, 'a claim and the first batch');

  // The load alone does not reach the limit at a known moment. So all slots are taken first, and given back when the
  // limit has refused every lookup and at least one request of each kind that has a time limit below.
  let taken = 0;
  const takeUntil = performance.now() + 10_000;
  while (taken < bridgeSlotLimits.requests) {
    assert.ok(performance.now() < takeUntil, 'only ' + String(taken) + ' slots could be taken');
    if (await takeSlot()) taken += 1;
    else await sleep(20);
  }
  full.open();
  const sentAt = performance.now();
  const extra = (await send('alice', fixtures.alicesOwn.id, 'fake question while busy')).task.id;
  asked.push(extra);
  const refused = (kind: RegExp) => answers.filter(({ path, status }) => status === 429 && kind.test(path)).length;
  await until(() => refused(/\/kb\/(search|list)$/) >= lookingUp * kbCallLimit
    && [/\/bridge\/heartbeat$/, /\/bridge\/claim$/, /\/tasks\/[^/]+\/complete$/, /\/changes$/].every((kind) => refused(kind) > 0),
  10_000, 'an answer with 429 to every lookup, a heartbeat, a claim, the end of a task and a batch');
  free.open();

  const ends = (id: string) => answers.filter(({ path }) => path === bridgePaths.complete(id));
  await until(() => asked.every((id) => ends(id).some(({ status }) => status === 204)), 45_000, 'the end of every task');
  assert.equal(await synced, true, 'the round of sync');
  const over = performance.now();

  // ---- In time
  const beats = answers.filter(({ path, status }) => path === bridgePaths.heartbeat && status === 200).map(({ at }) => at);
  assert.ok(beats.length > 1);
  const gaps = [...beats, over].slice(1).map((at, n) => at - beats[n]);
  assert.ok(Math.max(...gaps) < bridgeOnlineMs, 'longest time without a heartbeat: ' + String(Math.max(...gaps)) + ' ms');

  const claimedAfter = (begun.get(extra) ?? Infinity) - sentAt;
  assert.ok(claimedAfter < claimMs, 'the new task was claimed after ' + String(claimedAfter) + ' ms');
  assert.ok(slowest(answers.filter(({ path }) => path === bridgePaths.claim)) < claimMs, 'a claim took too long');

  /** Refused (429) or for a moment unavailable (503) is sent again; a second end after a lost answer would get a 409. */
  const final = (tries: Answer[]) => tries.map(({ status }) => status).filter((status) => status !== 429 && status !== 503);
  for (const id of asked) {
    assert.deepEqual(final(ends(id)), [204]);
    assert.ok(slowest(ends(id)) < completeMs, 'the end of a task took ' + String(slowest(ends(id))) + ' ms');
    // Never taken away from the Bridge: that would be running → queued or running → waiting_bridge.
    const left = audited.filter(({ action, objectId, metadata }) =>
      action === 'task.status_changed' && objectId === id && metadata?.from === 'running').map(({ metadata }) => metadata?.to);
    assert.deepEqual([...new Set(left)], ['succeeded']);
  }
  const syncEnds = answers.filter(({ path }) => /\/kb\/runs\/[^/]+\/complete$/.test(path));
  assert.deepEqual(final(syncEnds), [204]);
  assert.ok(slowest(syncEnds) < syncMs, 'the end of the sync took ' + String(slowest(syncEnds)) + ' ms');

  // ---- Nothing lost
  assert.deepEqual(lookups, { answered: lookingUp * kbCallLimit, failed: 0 });
  const thread = dmThreadPage.parse((await call('alice', api(dmApiPaths.messages(fixtures.alicesOwn.id)) + '?limit=50')).json).items;
  for (const id of asked) {
    const text = replies.get(id) ?? assert.fail('the task did not run');
    const { status, result } = await task('alice', id);
    assert.deepEqual({ status, result }, { status: 'succeeded', result: text });
    assert.ok(thread.some((message) => message.role === 'staff' && message.task_id === id && message.body.includes(text)),
      'the reply in the conversation');
  }
  const runs = kbSyncRunList.parse((await call('alice', '/kb/sources/' + sourceId + '/runs')).json).items;
  assert.deepEqual(runs.map(({ status, upserted }) => ({ status, upserted })), [{ status: 'succeeded', upserted: documents }]);
});
