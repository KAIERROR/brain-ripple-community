import { promises, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { claudeEngine } from '../src/claude.ts';
import { codexEngine } from '../src/codex.ts';
import { engineEnv } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import { isCredentialPath, sandboxSettings } from '../src/sandbox.ts';
import { slowCli } from './slow-cli.ts';

const opened = vi.hoisted(() => [] as string[]);
/** Wraps the functions of an fs module that read or copy a file's contents, so their path is recorded. Resolving a
 *  path (realpath, stat) is not opening it: the Bridge does that to deny these very files. */
const recording = vi.hoisted(() => {
  const wrap = (actual: Record<string, unknown>): Record<string, unknown> => {
    const wrapped: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(actual)) {
      // `import { promises } from 'node:fs'` is a second door to the same functions.
      wrapped[name] = name === 'promises' ? wrap(value as Record<string, unknown>)
        : typeof value !== 'function' || !/^(readFile|open|createReadStream|copyFile|cp)(Sync)?$/.test(name) ? value : Object.assign(
          (...args: unknown[]) => {
            if (typeof args[0] === 'string' || args[0] instanceof URL) opened.push(String(args[0]));
            return (value as (...a: unknown[]) => unknown)(...args);
          }, value);
    }
    return { ...wrapped, default: wrapped };
  };
  return wrap;
});
vi.mock('node:fs', async (original) => recording(await original()));
vi.mock('node:fs/promises', async (original) => recording(await original()));

const credentials = '.claude/.credentials.json';
const signIns = [credentials, '.claude.json', '.codex/auth.json'];
const canary = 'canary-sign-in-token';
let dir = '';
let home = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-secrets-files-'));
  home = join(dir, 'home');
  for (const file of signIns) {
    await mkdir(join(home, file, '..'), { recursive: true });
    await writeFile(join(home, file), JSON.stringify({ token: canary }));
  }
  vi.stubEnv('HOME', home);
});
afterAll(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

describe('sign-in files', () => {
  it('detecting and running Claude and Codex never opens them', async () => {
    const fake = async (name: string, body: string) => {
      const file = join(dir, name);
      await writeFile(file, '#!/bin/sh\n' + body);
      await chmod(file, 0o755);
      return file;
    };
    const claude = await fake('claude', 'if [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
      + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
    const codex = await fake('codex', 'case "$1" in --version) echo "codex-cli 0.200.0";; login) echo "Logged in using ChatGPT";;\n'
      + 'exec) cat > /dev/null; echo \'{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\'; '
      + 'echo \'{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\';; esac\n');
    const run = (() => (async function* () {
      await Promise.resolve();
      yield { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage;
    })()) as unknown as Parameters<typeof claudeEngine>[1];
    const task = {
      task_id: 'tsk_1', agent: { name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
      prompt: '整理', context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'],
    } as Parameters<LocalEngine['run']>[0]['task'];
    const emitted: unknown[] = [];
    const tools = { signal: new AbortController().signal, requestAction: () => Promise.resolve(true),
      emit: (events: unknown) => { emitted.push(events); return Promise.resolve({ results: [] }); } };
    const results: unknown[] = [];
    const control = join(dir, 'control.txt');
    await writeFile(control, 'control');
    opened.length = 0;
    readFileSync(control);
    await readFile(control);
    await promises.readFile(control);
    expect(opened).toEqual([control, control, control]);
    opened.length = 0;
    for (const engine of [claudeEngine(claude, run, { ...slowCli, log: () => undefined,
      sandbox: () => Promise.resolve({ available: true, reason: '' }) }), codexEngine(codex, slowCli)]) {
      results.push(await engine.detect());
      results.push(await engine.run({ model: '', cwd: dir, task: { ...task, ...(engine.id === 'codex' && { action_level: 'A1' }) }, tools }));
    }
    // No sign-in file by name.
    expect(opened.filter((path) => signIns.some((file) => path.endsWith(sep + basename(file))))).toEqual([]);
    expect(JSON.stringify([results, emitted])).not.toContain(canary);
  });
});

describe('the command sandbox and the sign-in files', () => {
  it('each sign-in file is closed to commands and to file tools', async () => {
    const settings = await sandboxSettings({ writable: [dir + '/work'], probe: { available: true, reason: '' }, home });
    for (const file of signIns) {
      const path = join(home, file);
      for (const list of [settings.filesystem?.denyRead ?? [], settings.filesystem?.denyWrite ?? []]) {
        expect(list.some((root) => path === root || path.startsWith(root + sep)), file).toBe(true);
      }
      expect(await isCredentialPath(path, home), file).toBe(true);
    }
  });

  // The real sandbox (macOS only; no keychain, no window). A fake HOME, so no real sign-in is involved.
  it.runIf(process.platform === 'darwin' && SandboxManager.isSupportedPlatform() && process.env['BR_SANDBOX_CANARY'] === '1')(
    'a sandboxed command cannot read them', async () => {
      // The real path of the temporary folder. A path a command may not reach is tried by its real path and as written.
      const real = await realpath(dir);
      const both = (path: string) => [join(real, relative(dir, path)), path];
      const work = join(dir, 'work');
      await mkdir(work, { recursive: true });
      await writeFile(join(work, 'plain.txt'), 'readable-control');
      const settings = await sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home });
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: settings.filesystem?.denyRead ?? [], allowRead: settings.filesystem?.allowRead ?? [],
          allowWrite: settings.filesystem?.allowWrite ?? [], denyWrite: settings.filesystem?.denyWrite ?? [] },
      });
      try {
        const command = ['cat ' + join(real, 'work', 'plain.txt'), ...signIns.flatMap((file) => both(join(home, file))).map((path) => 'cat ' + path), 'echo done'].join('; ');
        const wrapped = await SandboxManager.wrapWithSandbox(command);
        const { stdout } = await promisify(execFile)('/bin/bash', ['-c', wrapped], { env: engineEnv() });
        expect(stdout).toContain('readable-control');
        expect(stdout).toContain('done');
        expect(stdout).not.toContain(canary);
        expect(await readFile(join(home, credentials), 'utf8')).toContain(canary);
      } finally {
        await SandboxManager.reset();
      }
    }, 60_000);
});
