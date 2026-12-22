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

describe('the Claude API key is set in the app, not in the terminal Bridge', () => {
  for (const args of [['api-key', 'set'], ['api-key', 'remove'], ['api-key'], ['api-key', 'set', '--api-key-profile', 'work']]) {
    it(`\`bridge ${args.join(' ')}\` refuses, says where to set it, and shows no key`, async () => {
      const { code, out } = await bridge(args);
      expect(code).not.toBe(0);
      expect(out).toContain(apiKeyNeedsApp);
      expect(out).toContain('請在 App 設定');
      expect(out).not.toContain(fakeKey);
      expect(out).not.toMatch(/sk-ant-/);
    }, 30_000);
  }

  it('`--claude-auth api-key` in the terminal stops with "needs the app" and starts nothing else', async () => {
    const { code, out } = await bridge(['--claude-auth', 'api-key']);
    expect(code).not.toBe(0);
    expect(out).toContain('這個模式需要 App');
    expect(out).not.toContain(fakeKey);
  }, 30_000);
});
