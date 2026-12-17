// A real Bridge against the real request limit. The answers behind the limit come from the fake service in
// apps/bridge-mock/test; batches of knowledge changes and Drive are answered here. No database.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { except } from 'hono/combine';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { startFakeService } from '../../bridge-mock/test/fake-service.ts';
import { driveQaTools, kbQaTools } from '../../bridge/src/kb-qa.ts';
import { syncKnowledgeOnce } from '../../bridge/src/kb-sync.ts';
import { memoryQaTools } from '../../bridge/src/memory-qa.ts';
import { bridgeSlotLimits, bridgeSlots } from '../src/bridge-slots.ts';
import { kbChangesRoute } from '../src/kb-routes.ts';

const driveFile = { id: 'fileA1', name: 'fake budget', mime_type: 'text/plain', web_view_link: null, modified_time: null };

/**
 * The limit in front of the fake service, wired as in orchestration-routes.ts. With `busy`, the first time a request
 * arrives (same path, same content) all free slots of the Bridge are taken just before it, so the limit refuses it.
 */
async function busyService(behind: string, busy: boolean) {
  const app = new Hono<{ Variables: { bridge: { bridgeId: string; session: { userId: string } } } }>();
  const slots = bridgeSlots(bridgeSlotLimits, true);
  const refused = new Set<string>();
  const batches: unknown[] = [];
  const seen = new Set<string>();
  let room = { enter: () => { /* replaced below */ }, left: Promise.resolve() };
  let turn = Promise.resolve();

  /** Holds every free slot of the Bridge; the result gives them back. */
  async function takeAll() {
    let leave = () => { /* replaced below */ };
    const left = new Promise<void>((resolve) => { leave = resolve; });
    const held: Promise<Response>[] = [];
    for (let full = false; !full;) {
      const entered = new Promise<boolean>((resolve) => { room = { enter: () => { resolve(false); }, left }; });
      const answer = Promise.resolve(app.request('/room', { method: 'POST', body: '{}', headers: { 'content-length': '2' } }));
      full = await Promise.race([entered, answer.then((response) => response.status === 429)]);
      held.push(answer);
    }
    return async () => { leave(); await Promise.all(held); };
  }

  app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_fake', session: { userId: 'usr_fake' } }); await next(); });
  app.use('/api/*', async (c, next) => {
    const key = c.req.path + ' ' + await c.req.text();
    if (!busy || seen.has(key)) { await next(); return; }
    seen.add(key);
    const before = turn;
    let done = () => { /* replaced below */ };
    turn = new Promise((resolve) => { done = resolve; });
    await before;
    const giveBack = await takeAll();
    try {
      await next();
      if (c.res.status === 429) refused.add(c.req.path);
    } finally {
      await giveBack();
      done();
    }
  });
  app.use(kbChangesRoute, slots.changes);
  app.use('*', except(kbChangesRoute, slots.large));
  app.post('/room', async (c) => {
    const { enter, left } = room;
    enter();
    await left;
    return c.body(null, 204);
  });
  app.post(kbChangesRoute, async (c) => {
    batches.push(await c.req.json());
    return c.json({ applied: 1 });
  });
  app.post('/api/bridge/tasks/:id/drive/search', (c) => c.json({ status: 'ok', items: [driveFile] }));
  app.post('/api/bridge/tasks/:id/drive/files/:file', (c) => c.json({ status: 'ok', file: driveFile, text: 'fake figures' }));
  app.post('/api/*', async (c) => {
    const answer = await fetch(behind + c.req.path, { method: 'POST', body: await c.req.text(),
      headers: { authorization: c.req.header('authorization') ?? '', 'content-type': 'application/json' } });
    const content = await answer.text();
    return new Response(answer.status === 204 ? null : content, { status: answer.status, headers: { 'content-type': 'application/json' } });
  });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as Server;
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    url: 'http://127.0.0.1:' + String((server.address() as AddressInfo).port), refused, batches,
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** One task that uses every tool, and two rounds of knowledge sync at the same time. Returns all that the service got. */
async function play(vault: string, busy: boolean) {
  const fake = await startFakeService();
  const front = await busyService(fake.url, busy);
  fake.kbDocs.push({ id: 'kbd_one', space: 'docs', path: 'docs/one.md', title: 'One', body: '# One\n\nfake plan' });
  const job = { source_id: 'kbs_one', branch: 'main', base_commit: null, exclude: [], resend_all: false, import: false };
  fake.kbJobs.push({ ...job, run_id: 'kbr_one', repo: 'o/not-allowed' }, { ...job, run_id: 'kbr_two', repo: 'o/r' });
  fake.push({ task_id: 'tsk_one', prompt: 'use every tool', stream: true, drive: true, memory: { tools: true, pinned: [] } });
  const bridge = startBridge({
    apiUrl: front.url, token: fake.token, heartbeatMs: 100,
    accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
    kb: (id, signal) => kbQaTools(front.url, fake.token, id, signal),
    drive: (id, signal) => driveQaTools(front.url, fake.token, id, signal),
    memory: (id) => memoryQaTools(front.url, fake.token, id),
    async execute(_task, { emit, streamText, kb, drive, memory }) {
      assert.ok(streamText && kb && drive && memory);
      await emit([{ type: 'step', label: 'reading' }]);
      const spaces = (await kb.list()).items.map((item) => item.space);
      const hits = (await kb.search('plan')).items.map((item) => item.doc.id);
      const { body } = await kb.read('kbd_one');
      const files = await drive.search('budget');
      const file = await drive.read(driveFile.id);
      const saved = await memory.save('fake note', []);
      const notes = await memory.search('note');
      streamText('All ');
      await emit([{ type: 'step', label: 'writing' }]);
      streamText('done.');
      await emit([{ type: 'text', text: 'All done.' }]);
      return { status: 'succeeded', text: JSON.stringify({ spaces, hits, body, files, file, saved, notes }), summary: 'done',
        engine: 'claude', account: 'personal', model_used: 'sonnet' };
    },
  });
  /** One round; a claim that is refused ends it, and the Bridge starts the next one (runKnowledgeSync). */
  const round = async (fixture: string | undefined) => {
    for (let left = 5; ; left -= 1) {
      try {
        return await syncKnowledgeOnce(front.url, fake.token, AbortSignal.timeout(60_000), fixture, new Set(['o/r']));
      } catch (error) {
        if (left === 0 || (error as Error).message !== 'Knowledge sync claim unavailable') throw error;
      }
    }
  };
  try {
    assert.equal(await round(undefined), true);
    assert.equal(await round(vault), true);
    await fake.waitFor(() => fake.completions.has('tsk_one'), 60_000);
    assert.deepEqual(fake.violations, []);
    return {
      refused: [...front.refused].sort(),
      heard: fake.heartbeats.some(({ body }) => body.running_task_ids.includes('tsk_one')),
      got: {
        events: fake.events.get('tsk_one'), completion: fake.completions.get('tsk_one')?.body,
        notes: fake.memoryNotes, memory: fake.memoryCalls, knowledge: fake.kbCalls, batches: front.batches,
        syncs: [...fake.kbCompletions].map(([id, { body }]) => ({ id, body })),
      },
    };
  } finally {
    await bridge.stop();
    await front.close();
    await fake.close();
  }
}

void test('every kind of Bridge request that the request limit refuses arrives later, once and complete', { timeout: 180_000 }, async () => {
  const vault = await mkdtemp(join(tmpdir(), 'request-limit-'));
  try {
    const git = (...args: string[]) => execFileSync('git',
      ['-c', 'user.name=fake', '-c', 'user.email=fake@brain-ripple.test', ...args], { cwd: vault, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    await writeFile(join(vault, 'a.md'), '# a\n\nfake');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');

    const free = await play(vault, false);
    assert.deepEqual(free.refused, []);
    assert.equal(free.got.completion?.status, 'succeeded');
    assert.equal(free.got.batches.length, 1);
    assert.deepEqual(free.got.syncs.map(({ body }) => body.status), ['failed', 'succeeded']);

    const busy = await play(vault, true);
    const task = '/api/bridge/tasks/tsk_one/';
    assert.deepEqual(busy.refused, [
      '/api/bridge/claim', '/api/bridge/heartbeat', '/api/bridge/kb/claim', '/api/bridge/kb/runs/kbr_one/complete',
      '/api/bridge/kb/runs/kbr_two/changes', '/api/bridge/kb/runs/kbr_two/complete',
      ...['complete', 'drive/files/' + driveFile.id, 'drive/search', 'events', 'kb/docs/kbd_one', 'kb/list', 'kb/search',
        'memories/save', 'memories/search'].map((path) => task + path),
    ]);
    assert.equal(busy.heard, true, 'a heartbeat that names the running task arrives');
    assert.deepEqual(busy.got, free.got);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});
