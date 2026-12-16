import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as [string, number | undefined][]);
vi.mock('../src/exec.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Exec>();
  const answers: Record<string, string> = {
    'claude --version': '2.1.400 (Claude Code)',
    'claude auth status': '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}',
    'codex --version': 'codex-cli 0.171.0',
    'codex login status': 'Logged in using ChatGPT',
  };
  const execPath = ((file: string, args: string[], options?: { timeout?: number }) => {
    const call = [file.split('/').pop(), ...args].join(' ');
    calls.push([call, options?.timeout]);
    return Promise.resolve({ stdout: answers[call] ?? '', stderr: '' });
  }) as unknown as typeof real.execPath;
  return { ...real, execPath };
});

import { inspectClaude } from '../src/claude-exec.ts';
import { claudeEngine } from '../src/claude.ts';
import { codexEngine } from '../src/codex.ts';
import { cliDetectTimeoutMs } from '../src/exec.ts';
import type * as Exec from '../src/exec.ts';
import { slowCli } from './slow-cli.ts';

let dir = '';
let claude = '';
let codex = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-detect-'));
  claude = join(dir, 'claude');
  codex = join(dir, 'codex');
  for (const file of [claude, codex]) {
    await writeFile(file, '#!/bin/sh\nexit 1\n');
    await chmod(file, 0o755);
  }
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(() => { calls.length = 0; });

const detectAll = async (options: { detectTimeoutMs?: number }) => {
  expect(await inspectClaude(claude, undefined, options)).toMatchObject({ status: 'ok', version: '2.1.400' });
  expect(await claudeEngine(claude, undefined, { ...options, log: () => undefined }).detect()).toMatchObject({ engine: 'claude' });
  expect(await codexEngine(codex, options).detect()).toMatchObject({ engine: 'codex' });
  return calls.map(([call]) => call);
};
const detectionCalls = ['claude --version', 'claude --version', 'claude auth status', 'codex --version', 'codex login status'];

describe('the CLI detection time limit', () => {
  it('the product gives every detection call 4 seconds', async () => {
    expect(cliDetectTimeoutMs).toBe(4000);
    expect(await detectAll({})).toEqual(detectionCalls);
    expect(calls.map(([, timeout]) => timeout)).toEqual(detectionCalls.map(() => 4000));
  });

  it('a test that passes detectTimeoutMs raises every detection call, Claude and Codex alike', async () => {
    expect(await detectAll(slowCli)).toEqual(detectionCalls);
    expect(calls.map(([, timeout]) => timeout)).toEqual(detectionCalls.map(() => 30_000));
  });
});
