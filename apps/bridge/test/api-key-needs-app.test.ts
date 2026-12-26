import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { apiKeyNeedsApp } from '../src/api-key.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const fakeKey = 'sk-ant-api03-' + 'T3stOnlyNotARealKey_'.repeat(3);

let home = '';
beforeAll(async () => { home = await mkdtemp(join(tmpdir(), 'api-key-needs-app-')); });
afterAll(async () => { await rm(home, { recursive: true, force: true }); });

/** Runs the terminal Bridge with a fake key on stdin, as a paste would give it. */
const bridge = (args: string[]) => new Promise<{ code: number | null; out: string }>((resolve, reject) => {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], {
    env: { PATH: process.env['PATH'] ?? '', HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.on('error', reject);
  child.on('close', code => { resolve({ code, out }); });
  child.stdin.end(fakeKey + '\n');
});

describe('the terminal Bridge has no API key mode', () => {
  for (const args of [['api-key', 'set'], ['api-key', 'remove'], ['api-key'], ['api-key', 'set', '--api-key-profile', 'work']]) {
    it(`\`bridge ${args.join(' ')}\` refuses, says that this mode cannot be used, and shows no key`, async () => {
      const { code, out } = await bridge(args);
      expect(code).not.toBe(0);
      expect(out).toContain(apiKeyNeedsApp);
      expect(out).toContain('App 也沒有設定它的畫面');
      expect(out).not.toContain(fakeKey);
      expect(out).not.toMatch(/sk-ant-/);
    }, 30_000);
  }

  it('`--claude-auth api-key` in the terminal says that this mode cannot be used and starts nothing else', async () => {
    const { code, out } = await bridge(['--claude-auth', 'api-key']);
    expect(code).not.toBe(0);
    expect(out).toContain('API 金鑰模式現在不能用');
    expect(out).not.toContain(fakeKey);
  }, 30_000);
});
