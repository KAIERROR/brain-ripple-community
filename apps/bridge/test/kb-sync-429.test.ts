import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { syncKnowledgeOnce } from '../src/kb-sync.ts';

let vault = '';
beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'kb-429-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@brain-ripple.test', ...args],
    { cwd: vault, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(vault, 'a.md'), '# a\n\nfake');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
});
afterAll(async () => { await rm(vault, { recursive: true, force: true }); });
afterEach(() => { vi.unstubAllGlobals(); });

/** A service that answers 429 to the first `refusals` batches. */
function service(refusals: number) {
  const batches: { at: number; body: string }[] = [];
  const completed: { status: string }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: URL, init: { body: string }) => {
    if (url.pathname.endsWith('/claim')) {
      return Promise.resolve(Response.json({ job: {
        run_id: 'kbr_429', source_id: 'kbs_429', repo: 'o/r', branch: 'main', base_commit: null } }));
    }
    if (url.pathname.endsWith('/changes')) {
      batches.push({ at: Date.now(), body: init.body });
      return Promise.resolve(batches.length <= refusals
        ? Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429, headers: { 'retry-after': '2' } })
        : Response.json({ applied: 1 }));
    }
    completed.push(JSON.parse(init.body) as { status: string });
    return Promise.resolve(new Response(null, { status: 204 }));
  }));
  return { batches, completed };
}

it('a batch refused with 429 goes again, not before Retry-After, and the round succeeds', async () => {
  const { batches, completed } = service(1);
  expect(await syncKnowledgeOnce('http://127.0.0.1:9', 'token', AbortSignal.timeout(20_000), vault)).toBe(true);
  expect(batches).toHaveLength(2);
  expect(batches[1]?.body).toBe(batches[0]?.body);
  expect((batches[1]?.at ?? 0) - (batches[0]?.at ?? 0)).toBeGreaterThanOrEqual(1990);
  expect(completed).toMatchObject([{ status: 'succeeded' }]);
}, 20_000);

it('stopping the Bridge ends the wait', async () => {
  const { batches, completed } = service(99);
  const stop = new AbortController();
  const round = syncKnowledgeOnce('http://127.0.0.1:9', 'token', stop.signal, vault);
  const ended = expect(round).rejects.toThrow('Knowledge sync did not finish');
  await vi.waitFor(() => { expect(batches).toHaveLength(1); }, 10_000);
  stop.abort();
  await ended;
  expect(batches).toHaveLength(1);
  expect(completed).toEqual([]);
}, 20_000);
