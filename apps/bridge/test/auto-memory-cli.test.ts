import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { projectFolderName } from '../src/local-scope.ts';

const installed = spawnSync('claude', ['--version'], { stdio: 'ignore' }).status === 0;
const canary = 'S6P138B_AUTOMEM_CANARY';
let root = '';

beforeAll(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 's6p138b-automem-'))); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

/** Runs `claude -p` in a fresh config whose project auto memory holds the canary; returns every request body sent. */
async function requestsWith(name: string, extra: Record<string, string>) {
  const cwd = join(root, name, 'work');
  const config = join(root, name, 'config');
  const memory = join(config, 'projects', projectFolderName(cwd), 'memory');
  await mkdir(cwd, { recursive: true });
  await mkdir(memory, { recursive: true });
  await writeFile(join(memory, 'MEMORY.md'), '- ' + canary + ' the user prefers tables\n');
  let bodies = '';
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => {
      if (request.url?.includes('/v1/messages')) bodies += body;
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fake api' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const env = { PATH: process.env['PATH'] ?? '', HOME: join(root, name), CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + String((server.address() as AddressInfo).port),
      ANTHROPIC_API_KEY: 'fake-key-s6p138b', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...extra };
    await new Promise<void>((resolve) => {
      const child = spawn('claude', ['-p', 'hi', '--max-turns', '1'], { cwd, env, stdio: 'ignore' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 40_000);
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }
  return bodies;
}

describe.skipIf(!installed)('A-2: the installed Claude Code honours CLAUDE_CODE_DISABLE_AUTO_MEMORY', () => {
  it('without the variable MEMORY.md reaches the request; with it, nothing of it does', async () => {
    const loaded = await requestsWith('on', {});
    expect(loaded.length).toBeGreaterThan(0); // the fake API was reached at all
    // Booleans, not the bodies: a failure must not print the whole request.
    expect(loaded.includes(canary), 'auto memory reached the request without the variable').toBe(true);
    const off = await requestsWith('off', { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    expect(off.length).toBeGreaterThan(0);
    expect(off.includes(canary), 'MEMORY.md reached the request with CLAUDE_CODE_DISABLE_AUTO_MEMORY=1').toBe(false);
  }, 90_000);
});
