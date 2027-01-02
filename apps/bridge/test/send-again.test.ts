import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Timers from 'node:timers/promises';

import { startBridge } from '@brain-ripple/bridge-mock/transport';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { startFakeService } from '../../bridge-mock/test/fake-service.ts';
import { executeWithEngines } from '../src/engine.ts';
import { fakeEngines } from '../src/fake.ts';
import { driveQaTools, kbQaTools } from '../src/kb-qa.ts';
import { syncKnowledgeOnce } from '../src/kb-sync.ts';

/** The waits the code asked for. They end at once, unless a test keeps them as long as they are. */
const waits = vi.hoisted(() => ({ asked: [] as number[], real: false }));
vi.mock('node:timers/promises', async (original) => {
  const timers = await original<typeof Timers>();
  return { ...timers, setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) => {
    waits.asked.push(ms);
    return timers.setTimeout(waits.real ? ms : 0, value, options);
  } };
});

let vault = '';
beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'send-again-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@brain-ripple.test', ...args],
    { cwd: vault, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(vault, 'a.md'), '# a\n\nfake');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
});
afterAll(async () => { await rm(vault, { recursive: true, force: true }); });
afterEach(() => {
  vi.unstubAllGlobals();
  waits.asked = [];
  waits.real = false;
});

const base = 'http://127.0.0.1:9';
const never = new AbortController().signal;
const busy = (retryAfter?: string) => Response.json({ error: { code: 'RATE_LIMITED' } },
  { status: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
const busyMessage = '查詢現在太忙，這次沒有查到資料，這不代表查無結果。請告訴提問人一分鐘後再問。';

describe('a knowledge sync round while the service is busy', () => {
  /** A service with one sync job. `answer` gives the answer to the n-th completion (from 1); `changes` to every batch. */
  function service(answer: (nth: number) => Response, changes = () => Response.json({ applied: 1 })) {
    const completed: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn((url: URL, init: { body: string; signal: AbortSignal }) => {
      if (init.signal.aborted) return Promise.reject(new Error('aborted'));
      if (url.pathname.endsWith('/claim')) {
        return Promise.resolve(Response.json({ job: {
          run_id: 'kbr_busy', source_id: 'kbs_busy', repo: 'o/r', branch: 'main', base_commit: null } }));
      }
      if (url.pathname.endsWith('/changes')) return Promise.resolve(changes());
      completed.push(JSON.parse(init.body));
      return Promise.resolve(answer(completed.length));
    }));
    return completed;
  }
  const done = () => new Response(null, { status: 204 });
  const statuses = (completed: unknown[]) => completed.map((body) => (body as { status: string }).status);

  it('a completion refused twice goes again and the round succeeds; no failure is reported', async () => {
    const completed = service((nth) => nth <= 2 ? busy('2') : done());
    expect(await syncKnowledgeOnce(base, 'token', never, vault)).toBe(true);
    expect(statuses(completed)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(completed[2]).toEqual(completed[0]);
    expect(waits.asked).toEqual([2000, 2000]);
  });

  it('a failure report that is refused goes again', async () => {
    const completed = service((nth) => nth === 1 ? busy('2') : done(), () => new Response(null, { status: 500 }));
    await expect(syncKnowledgeOnce(base, 'token', never, vault)).rejects.toThrow('Knowledge sync did not finish');
    expect(completed).toEqual([{ status: 'failed', error_kind: 'other' }, { status: 'failed', error_kind: 'other' }]);
  });

  it('the report for a repository that is not allowed goes again when it is refused', async () => {
    const completed = service((nth) => nth === 1 ? busy('2') : done());
    expect(await syncKnowledgeOnce(base, 'token', never, undefined, new Set(['o/other']))).toBe(true);
    expect(completed).toEqual([{ status: 'failed', error_kind: 'not_found' }, { status: 'failed', error_kind: 'not_found' }]);
  });

  it('a completion that is always refused ends after 10 repeats, and so does its failure report', async () => {
    const completed = service(() => busy('2'));
    await expect(syncKnowledgeOnce(base, 'token', never, vault)).rejects.toThrow('Knowledge sync did not finish');
    expect(statuses(completed)).toEqual([...Array<string>(11).fill('succeeded'), ...Array<string>(11).fill('failed')]);
  });

  it('completion and failure each wait 60 seconds per retry and spend at most three minutes', async () => {
    const completed = service(() => busy('60'));
    await expect(syncKnowledgeOnce(base, 'token', never, vault)).rejects.toThrow('Knowledge sync did not finish');
    expect(statuses(completed)).toEqual([...Array<string>(4).fill('succeeded'), ...Array<string>(4).fill('failed')]);
    expect(waits.asked).toEqual(Array<number>(6).fill(60_000));
  });

  it('a sync retry caps a longer service delay at 60 seconds', async () => {
    const completed = service((nth) => nth === 1 ? busy('3600') : done());
    expect(await syncKnowledgeOnce(base, 'token', never, vault)).toBe(true);
    expect(statuses(completed)).toEqual(['succeeded', 'succeeded']);
    expect(waits.asked).toEqual([60_000]);
  });

  it('a busy sync still backs off when the service asks for one second', async () => {
    const completed = service((nth) => nth <= 10 ? busy('1') : done());
    expect(await syncKnowledgeOnce(base, 'token', never, vault)).toBe(true);
    expect(statuses(completed)).toEqual(Array<string>(11).fill('succeeded'));
    expect(waits.asked).toEqual([1000, 2000, 4000, ...Array<number>(7).fill(5000)]);
  });

  it('a completion that fails in another way is sent once', async () => {
    for (const answer of [() => busy(), () => new Response(null, { status: 503, headers: { 'retry-after': '1' } }),
      () => new Response(null, { status: 409 })]) {
      const completed = service((nth) => nth === 1 ? answer() : done());
      await expect(syncKnowledgeOnce(base, 'token', never, vault)).rejects.toThrow('Knowledge sync did not finish');
      expect(statuses(completed)).toEqual(['succeeded', 'failed']);
    }
    expect(waits.asked).toEqual([]);
  });

  it('stopping the Bridge while a completion waits ends the round; nothing more is sent', async () => {
    waits.real = true;
    const completed = service(() => busy('5'));
    const stop = new AbortController();
    const ended = expect(syncKnowledgeOnce(base, 'token', stop.signal, vault)).rejects.toThrow('Knowledge sync did not finish');
    await vi.waitFor(() => { expect(waits.asked).toEqual([5000]); }, 10_000);
    const stopped = performance.now();
    stop.abort();
    await ended;
    expect(performance.now() - stopped).toBeLessThan(2000);
    expect(statuses(completed)).toEqual(['succeeded']);
  }, 20_000);
});

describe('a knowledge question of a running task while the service is busy', () => {
  const doc = { id: 'kbd_one', source_id: 'kbs_one', space: 'docs', path: 'docs/one.md', title: 'One', data_level: 'internal',
    archived: false, commit: 'a'.repeat(40), updated_at: '2026-01-01T00:00:00Z' };
  const file = { id: 'fileA1', name: 'fake budget', mime_type: 'text/plain', web_view_link: null, modified_time: null };
  const questions = [
    { name: 'kb list', ask: (signal: AbortSignal) => kbQaTools(base, 'token', 'tsk_one', signal).list(),
      result: { items: [{ source_id: 'kbs_one', space: 'docs', docs: [doc] }] } },
    { name: 'kb search', ask: (signal: AbortSignal) => kbQaTools(base, 'token', 'tsk_one', signal).search('one'),
      result: { items: [{ doc, anchor: null, snippet: 'fake' }], total: 1 } },
    { name: 'kb read', ask: (signal: AbortSignal) => kbQaTools(base, 'token', 'tsk_one', signal).read('kbd_one'),
      result: { ...doc, body: 'fake', headings: [], links: [], backlinks: [], web_url: 'https://example.com/one',
        obsidian_url: 'obsidian://open?file=one' } },
    { name: 'drive search', ask: (signal: AbortSignal) => driveQaTools(base, 'token', 'tsk_one', signal).search('one'),
      result: { status: 'ok', items: [file] } },
    { name: 'drive read', ask: (signal: AbortSignal) => driveQaTools(base, 'token', 'tsk_one', signal).read('fileA1'),
      result: { status: 'ok', file, text: 'fake' } },
  ];
  function answers(answer: (nth: number) => Response) {
    const sent: string[] = [];
    vi.stubGlobal('fetch', vi.fn((url: URL, init: { body: string }) => {
      sent.push(url.pathname + ' ' + init.body);
      return Promise.resolve(answer(sent.length));
    }));
    return sent;
  }

  it('each of the five questions goes again and gets its normal answer', async () => {
    for (const { name, ask, result } of questions) {
      const sent = answers((nth) => nth === 1 ? busy('2') : Response.json(result));
      expect(await ask(never), name).toMatchObject(result);
      expect(sent, name).toHaveLength(2);
      expect(sent[1], name).toBe(sent[0]);
    }
    expect(waits.asked).toEqual([2000, 2000, 2000, 2000, 2000]);
  });

  it('a 429 without Retry-After, or another error, goes back to the AI after one request', async () => {
    for (const [status, answer] of [[429, () => busy()], [409, () => new Response(null, { status: 409 })],
      [503, () => new Response(null, { status: 503, headers: { 'retry-after': '1' } })]] as const) {
      for (const { name, ask } of questions) {
        const sent = answers(answer);
        await expect(ask(never), name).rejects.toThrow('kb tool → HTTP ' + String(status));
        expect(sent, name).toHaveLength(1);
      }
    }
    expect(waits.asked).toEqual([]);
  });

  it('a lost connection is not repeated', async () => {
    const lost = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    vi.stubGlobal('fetch', lost);
    for (const { name, ask } of questions) await expect(ask(never), name).rejects.toThrow('fetch failed');
    expect(lost).toHaveBeenCalledTimes(questions.length);
  });

  it('a question that is always refused ends after 5 repeats, each wait at most 5 seconds', async () => {
    const short = answers(() => busy('1'));
    await expect(questions[1]?.ask(never)).rejects.toThrow(busyMessage);
    expect(short).toHaveLength(6);
    expect(waits.asked).toEqual([1000, 2000, 4000, 5000, 5000]);
    waits.asked = [];
    const long = answers(() => busy('3600'));
    await expect(questions[1]?.ask(never)).rejects.toThrow(busyMessage);
    expect(long).toHaveLength(1);
    expect(waits.asked).toEqual([]);
  });

  it('each of the five questions reports a longer service delay immediately', async () => {
    for (const { name, ask } of questions) {
      const sent = answers(() => busy('6'));
      await expect(ask(never), name).rejects.toThrow(busyMessage);
      expect(sent, name).toHaveLength(1);
    }
    expect(waits.asked).toEqual([]);
  });

  it('each of the five questions retries after a five second service delay', async () => {
    for (const { name, ask, result } of questions) {
      const sent = answers((nth) => nth === 1 ? busy('5') : Response.json(result));
      expect(await ask(never), name).toMatchObject(result);
      expect(sent, name).toHaveLength(2);
    }
    expect(waits.asked).toEqual(Array<number>(5).fill(5000));
  });

  it('a question stops when its second response requests a longer wait', async () => {
    const sent = answers((nth) => busy(nth === 1 ? '1' : '6'));
    await expect(kbQaTools(base, 'token', 'tsk_one', never).list()).rejects.toThrow(busyMessage);
    expect(sent).toHaveLength(2);
    expect(waits.asked).toEqual([1000]);
  });

  it('stopping the task while its question waits ends the wait; the question is not sent again', async () => {
    waits.real = true;
    const fake = await startFakeService();
    const real = globalThis.fetch;
    let asked = 0;
    let over = false;
    vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => {
      const to = args[0] instanceof Request ? args[0].url : args[0].toString();
      if (!to.endsWith('/kb/search')) return real(...args);
      asked += 1;
      return Promise.resolve(over ? Response.json({ items: [], total: 0 }) : busy('5'));
    });
    const bridge = startBridge({
      apiUrl: fake.url, token: fake.token, heartbeatMs: 100,
      accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
      execute: executeWithEngines(fakeEngines(['claude:personal:sonnet'])),
      kb: (taskId, signal) => kbQaTools(fake.url, fake.token, taskId, signal),
    });
    try {
      fake.push({ task_id: 'tsk_stopped', prompt: '[知識:fake]' });
      await fake.waitFor(() => waits.asked.includes(5000));
      fake.cancel('tsk_stopped');
      await vi.waitFor(() => { expect(fake.completions.has('tsk_stopped')).toBe(true); }, 3000);
      expect(fake.completions.get('tsk_stopped')?.body.status).toBe('stopped');
      expect(asked).toBe(1);
    } finally {
      over = true;
      await bridge.stop();
      await fake.close();
    }
  }, 20_000);
});
