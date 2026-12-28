import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { keepForDesktop, keepInFile, tokenRenewal } from '../src/token-renewal.ts';

const current = 'c'.repeat(43);
const next = 'n'.repeat(43);
const answer = (status: number, body: unknown = { token: next }) => new Response(JSON.stringify(body), { status });

function renewal(reply: () => Promise<Response>) {
  const asked: { url: string; init: RequestInit }[] = [];
  const kept: string[] = [];
  const logs: string[] = [];
  const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    return reply();
  }) as unknown as typeof globalThis.fetch;
  const heard = tokenRenewal({
    apiUrl: 'http://127.0.0.1:9', token: current, fetch, log: (line) => { logs.push(line); },
    keep: (token) => { kept.push(token); return Promise.resolve(); },
  });
  return { heard, asked, kept, logs };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('the next pairing token', () => {
  it('is asked for only after a heartbeat that says so, with the present token, and handed over once', async () => {
    const r = renewal(() => Promise.resolve(answer(201)));
    r.heard({});
    await settled();
    expect(r.asked).toHaveLength(0);
    r.heard({ token_renewal: true });
    r.heard({ token_renewal: true });
    await settled();
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]?.url).toBe('http://127.0.0.1:9/api/bridge/token');
    expect(r.asked[0]?.init.method).toBe('POST');
    expect(r.asked[0]?.init.body).toBe('{}');
    expect(new Headers(r.asked[0]?.init.headers).get('authorization')).toBe('Bearer ' + current);
    expect(r.kept).toEqual([next]);
    expect(r.logs.join('\n')).not.toContain(next);
  });

  it('keeps nothing when the service says no, says the present token still works, and asks again later', async () => {
    const r = renewal(() => Promise.resolve(answer(409, { error: { code: 'CONFLICT' } })));
    r.heard({ token_renewal: true });
    await settled();
    expect(r.kept).toEqual([]);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('目前的仍可用');
    r.heard({ token_renewal: true });
    await settled();
    expect(r.asked).toHaveLength(2);
  });

  it('keeps nothing from an answer that is not a token', async () => {
    const r = renewal(() => Promise.resolve(answer(201, { token: 'short' })));
    r.heard({ token_renewal: true });
    await settled();
    expect(r.kept).toEqual([]);
  });

  it('goes on when the request is cut off', async () => {
    const r = renewal(() => Promise.reject(new TypeError('fetch failed')));
    r.heard({ token_renewal: true });
    await settled();
    expect(r.kept).toEqual([]);
    expect(r.logs[0]).toContain('目前的仍可用');
  });
});

describe('where the next token is kept', () => {
  let folder: string | undefined;
  afterEach(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });

  it('is one stdout line for the desktop app', async () => {
    const lines: string[] = [];
    await keepForDesktop((line) => { lines.push(line); })(next);
    expect(lines).toEqual(['BRIDGE_TOKEN ' + next + '\n']);
  });

  it('replaces the token file, for its owner only', async () => {
    folder = await mkdtemp(join(tmpdir(), 'token-renewal-'));
    const file = join(folder, 'token');
    await writeFile(file, current + '\n', { mode: 0o644 });
    await keepInFile(file)(next);
    expect(await readFile(file, 'utf8')).toBe(next + '\n');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
