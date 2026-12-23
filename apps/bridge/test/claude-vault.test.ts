import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { permissionGate } from '../src/claude.ts';
import type { LocalEngine } from '../src/engine.ts';
import { localPrograms, vaultOpenText } from '../src/local-programs.ts';
import { sandboxSettings } from '../src/sandbox.ts';

type Run = Parameters<LocalEngine['run']>[0];
const task: Run['task'] = {
  task_id: 'tsk_1', agent: { name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'],
};

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'bridge-claude-vault-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

it('Claude Code is told to run commands only in the sandbox, and none when the sandbox cannot start', async () => {
  const settings = await sandboxSettings({ writable: [dir], probe: { available: true, reason: '' }, home: dir });
  expect(settings).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
});

it('without a sandbox no command runs while the vault\'s window is open, also one approved before, and the run goes on', async () => {
  const open = () => localPrograms.hold(() => Promise.resolve({ available: true }));
  const actions: BridgeEvent[] = [];
  const signal = new AbortController().signal;
  const tools = (approved: () => Promise<boolean>): Run['tools'] => ({
    signal,
    emit: () => Promise.resolve({ results: [] }),
    requestAction: (event: BridgeEvent) => { actions.push(event); return approved(); },
  });
  const input = {
    model: '', cwd: dir, task, tools: tools(() => Promise.resolve(true)),
    sandbox: { available: false, reason: 'unsupported platform' },
  };
  const ask = (from = input) => permissionGate(from)('Bash', { command: 'ls' }, { signal, toolUseID: 't', requestId: 'r' });
  const no = { behavior: 'deny', message: vaultOpenText, interrupt: false };
  try {
    // The window opens while the person is asked about the command.
    expect(await ask({ ...input, tools: tools(async () => await open() === null) })).toEqual(no);
    expect(actions).toHaveLength(1);
    expect(await ask()).toEqual(no);
    expect(actions, 'nobody is asked for nothing').toHaveLength(1);
    expect(await ask({ ...input, sandbox: { available: true, reason: '' } })).toMatchObject({ behavior: 'allow' });
    localPrograms.release();
    expect(await ask()).toMatchObject({ behavior: 'allow' });
  } finally {
    localPrograms.release();
  }
});
