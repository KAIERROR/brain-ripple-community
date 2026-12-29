import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { codexArgs, codexCovers, codexEngine } from '../src/codex.ts';
import { EngineFailure, executeWithEngines, failureMessages, localNeedsClaudeText } from '../src/engine.ts';
import type { LocalEngine, LocalEngineId } from '../src/engine.ts';
import { pairingMark } from '../src/folders.ts';
import { localScopeOf } from '../src/local-scope.ts';
import type { LocalScope } from '../src/local-scope.ts';
import { slowCli } from './slow-cli.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
const task = (extra: Partial<Task> = {}): Task => ({
  task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'codex', model: '' } },
  prompt: '整理', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'], ...extra,
});
function tools() {
  const events: BridgeEvent[] = [];
  return {
    events,
    value: {
      signal: new AbortController().signal,
      emit: (list: BridgeEvent[]) => { events.push(...list); return Promise.resolve({ results: [] }); },
      requestAction: () => Promise.resolve(true),
    },
  };
}

/** The Codex features every run must turn off (names from `codex features list`, Codex 0.171). */
const mustBeOff = ['shell_tool', 'hooks', 'memories', 'apps', 'view_image', 'image_generation', 'computer_use',
  'browser_use', 'browser_use_external', 'in_app_browser', 'goals', 'multi_agent', 'collaboration_modes', 'plugins'];
const offIn = (args: readonly string[]) => args.flatMap((arg, index) => arg === '--disable' ? [args[index + 1]] : []);
const excludeTmp = ['sandbox_workspace_write.exclude_slash_tmp=true', 'sandbox_workspace_write.exclude_tmpdir_env_var=true'];

const pairing = pairingMark('fake_pairing_token');
let dir = '';
let roots = { dataRoot: '', workRoot: '', projectsRoot: '' };
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-s5d02d-'));
  roots = { dataRoot: join(dir, 'data'), workRoot: join(dir, 'work'), projectsRoot: join(dir, 'claude-projects') };
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Codex arguments', () => {
  it.each(['A0', 'A1', 'A2'] as const)('%s: every feature the Bridge does not use is off', level => {
    const args = codexArgs({ cwd: '/work/task', model: 'gpt-5.6-sol', level });
    expect(offIn(args)).toEqual(expect.arrayContaining(mustBeOff));
    expect(args).toContain('--ignore-user-config');
    expect(args.at(-1)).toBe('-');
  });

  it('workspace-write (A1, A2) leaves /tmp and $TMPDIR out; only the task folder is writable', () => {
    for (const level of ['A1', 'A2'] as const) {
      const args = codexArgs({ cwd: '/work/task', model: 'gpt-5.6-sol', level });
      expect(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2)).toEqual(['-s', 'workspace-write']);
      expect(args.slice(args.indexOf('-C'), args.indexOf('-C') + 2)).toEqual(['-C', '/work/task']);
      for (const setting of excludeTmp) expect(args[args.indexOf(setting) - 1]).toBe('-c');
      expect(args.join(' ')).not.toMatch(/writable_roots|exclude_\w+=false/);
    }
    const readOnly = codexArgs({ cwd: '/work/task', model: 'gpt-5.6-sol', level: 'A0' });
    expect(readOnly.slice(readOnly.indexOf('-s'), readOnly.indexOf('-s') + 2)).toEqual(['-s', 'read-only']);
  });

  it.each([
    ['A0', false, undefined], ['A1', false, undefined], ['A1', true, undefined], ['A2', true, 'high'],
  ] as const)('%s, web search %s, effort %s: exactly these arguments, nothing else', (level, webSearch, effort) => {
    expect(codexArgs({ cwd: '/work/task', model: 'gpt-5.6-sol', level, effort, webSearch })).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config',
      '-C', '/work/task', '-m', 'gpt-5.6-sol', '-s', level === 'A0' ? 'read-only' : 'workspace-write',
      ...(level === 'A0' ? [] : excludeTmp.flatMap(setting => ['-c', setting])),
      '-c', 'approval_policy="never"',
      '-c', webSearch ? 'web_search="cached"' : 'web_search="disabled"',
      ...(effort ? ['-c', 'model_reasoning_effort="high"'] : []),
      ...mustBeOff.flatMap(feature => ['--disable', feature]),
      '-c', 'project_doc_max_bytes=0', '-',
    ]);
  });

  it('the program gets them: a run spawns Codex with view_image off and /tmp, $TMPDIR left out', async () => {
    const argsFile = join(dir, 'codex-args.txt');
    const bin = join(dir, 'codex');
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi\n'
      + 'printf "%s\\n" "$@" > ' + JSON.stringify(argsFile) + '\ncat >/dev/null\n'
      + 'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"好了"}}\'\n'
      + 'echo \'{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\'\n');
    await chmod(bin, 0o755);
    await codexEngine(bin, slowCli).run({ model: '', cwd: dir, task: task({ action_level: 'A2' }), tools: tools().value });
    const args = (await readFile(argsFile, 'utf8')).trim().split('\n');
    expect(offIn(args)).toEqual(expect.arrayContaining(mustBeOff));
    expect(args).toEqual(expect.arrayContaining(excludeTmp));
  });
});

/** A fake engine: signed in (or not), records its runs, answers or fails with a quota fallback. */
function fakeEngine(id: LocalEngineId, ran: LocalEngineId[], options: { signedIn?: boolean; quota?: boolean; account?: 'personal' | 'company' } = {}): LocalEngine {
  return {
    id,
    covers: id === 'codex' ? codexCovers : () => true,
    detect: () => Promise.resolve(options.signedIn === false ? null : { engine: id, account: options.account ?? 'personal', models: [id + '-default'] }),
    run: ({ model }) => {
      ran.push(id);
      if (options.quota) return Promise.reject(new EngineFailure('quota', 'usage limit', undefined, 'quota'));
      return Promise.resolve({ text: '好', model });
    },
  };
}
const local = (): ((input: Task) => LocalScope | undefined) => () => ({ key: 'tnt_a:usr_codex', conversationId: 'msg_conv1', agent: 'staff' });

describe('a local task never runs on Codex (temporary rule)', () => {
  it('an agent that prefers Codex runs a local task on Claude', async () => {
    const ran: LocalEngineId[] = [];
    const t = tools();
    const run = executeWithEngines([fakeEngine('claude', ran), fakeEngine('codex', ran)], new Map(), { scopeOf: local(), pairing, roots });
    expect(await run(task(), t.value)).toMatchObject({ status: 'succeeded', engine: 'claude' });
    expect(ran).toEqual(['claude']);
    expect(t.events.filter(event => event.type === 'engine_changed')).toEqual([expect.objectContaining({ engine: 'claude' })]);
  });

  it('with fallback models: Codex as the main model and as a fallback is skipped', async () => {
    const ran: LocalEngineId[] = [];
    const engines = [fakeEngine('claude', ran), fakeEngine('codex', ran)];
    const mainCodex = task({ agent: { ...task().agent, fallback_models: [{ engine: 'claude', model: '' }] } });
    expect(await executeWithEngines(engines, new Map(), { scopeOf: local(), pairing, roots })(mainCodex, tools().value))
      .toMatchObject({ status: 'succeeded', engine: 'claude' });
    expect(ran).toEqual(['claude']);

    ran.length = 0;
    const quotaClaude = [fakeEngine('claude', ran, { quota: true }), fakeEngine('codex', ran)];
    const mainClaude = task({ agent: { ...task().agent, model: { engine: 'claude', model: '' }, fallback_models: [{ engine: 'codex', model: '' }] } });
    expect(await executeWithEngines(quotaClaude, new Map(), { scopeOf: local(), pairing, roots })(mainClaude, tools().value))
      .toMatchObject({ status: 'waiting_quota', engine: 'claude' });
    expect(ran).toEqual(['claude']);
  });

  it('with fallback models: what Codex cannot offer does not stop Claude on a local task', async () => {
    const ran: LocalEngineId[] = [];
    const engines = [fakeEngine('claude', ran), fakeEngine('codex', ran)];
    const a1 = task({ action_level: 'A1', agent: { ...task().agent, fallback_models: [{ engine: 'claude', model: '' }] } });
    const raising = { ...tools().value, requestLevelRaise: () => Promise.resolve(null) };
    expect(codexCovers(a1, raising)).toBe(false);
    expect(await executeWithEngines(engines, new Map(), { scopeOf: local(), pairing, roots })(a1, raising))
      .toMatchObject({ status: 'succeeded', engine: 'claude' });
    expect(ran).toEqual(['claude']);
  });

  it('confidential data of an agent on company Codex does not move to a personal Claude', async () => {
    const ran: LocalEngineId[] = [];
    const engines = [fakeEngine('claude', ran), fakeEngine('codex', ran, { account: 'company' })];
    const secret = task({ data_level: 'confidential', allowed_accounts: ['company', 'personal'] });
    expect(await executeWithEngines(engines, new Map(), { scopeOf: local(), pairing, roots })(secret, tools().value))
      .toMatchObject({ status: 'failed', error_kind: 'unsupported' });
    expect(ran).toEqual([]);
  });

  it('Claude not available: the task fails and says why, Codex never starts', async () => {
    const ran: LocalEngineId[] = [];
    const run = executeWithEngines([fakeEngine('claude', ran, { signedIn: false }), fakeEngine('codex', ran)], new Map(),
      { scopeOf: local(), pairing, roots });
    expect(await run(task(), tools().value)).toMatchObject({ status: 'failed', text: localNeedsClaudeText, error_kind: 'unsupported' });
    expect(ran).toEqual([]);
  });

  it('a task that is not local still runs on Codex when the agent prefers it', async () => {
    const ran: LocalEngineId[] = [];
    const run = executeWithEngines([fakeEngine('claude', ran), fakeEngine('codex', ran)], new Map(), { scopeOf: () => undefined, pairing, roots });
    expect(await run(task(), tools().value)).toMatchObject({ status: 'succeeded', engine: 'codex' });
    expect(ran).toEqual(['codex']);
  });

  it('a local task without its key or its conversation starts neither Claude nor Codex', async () => {
    const ran: LocalEngineId[] = [];
    const run = executeWithEngines([fakeEngine('claude', ran), fakeEngine('codex', ran)], new Map(), { scopeOf: localScopeOf, pairing, roots });
    const local_key = 'lk_' + '0'.repeat(32);
    const claude = { engine: 'claude' as const, model: '' };
    // With both, the same task runs.
    expect(await run(task({ local: true, local_key }), tools().value)).toMatchObject({ status: 'succeeded', engine: 'claude' });
    expect(ran).toEqual(['claude']);

    ran.length = 0;
    for (const incomplete of [
      task({ local: true }),
      task({ local: true, agent: { ...task().agent, model: claude } }),
      task({ local: true, local_key, agent: { name: '助理', system_prompt: '你是助理。', model: claude } }),
    ]) {
      const t = tools();
      expect(await run(incomplete, t.value)).toMatchObject({ status: 'failed', text: failureMessages.blocked, error_kind: 'blocked' });
      expect(t.events).toEqual([]);
    }
    expect(ran).toEqual([]);
  });
});

describe('the folder of a task that runs on Codex', () => {
  /** Runs an ordinary task on a stand-in Codex that ends with `code`: the result, the folder Codex was told to work in
   *  (-C), and whether that folder was there when Codex started. */
  async function runOnCodex(code: 0 | 1) {
    const place = await mkdtemp(join(dir, 'stand-in-'));
    const bin = join(place, 'codex');
    const argsFile = join(place, 'args.txt');
    const thereFile = join(place, 'there.txt');
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi\n'
      + 'if [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\n'
      + 'printf "%s\\n" "$@" > ' + JSON.stringify(argsFile) + '\ncat >/dev/null\n'
      + 'while [ "$1" != "-C" ]; do shift; done\nif [ -d "$2" ]; then echo yes > ' + JSON.stringify(thereFile) + '; fi\n'
      + 'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"好了"}}\'\n'
      + 'echo \'{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\'\nexit ' + String(code) + '\n');
    await chmod(bin, 0o755);
    const run = executeWithEngines([codexEngine(bin, slowCli)], new Map(), { scopeOf: localScopeOf, pairing, roots });
    const result = await run(task(), tools().value);
    const args = (await readFile(argsFile, 'utf8')).trim().split('\n');
    return { result, folder: args[args.indexOf('-C') + 1] ?? '', there: (await readFile(thereFile, 'utf8')).trim() };
  }

  it('Codex works in a new temporary folder for each task', async () => {
    const first = await runOnCodex(0);
    const second = await runOnCodex(0);
    for (const { result, folder, there } of [first, second]) {
      expect(result).toMatchObject({ status: 'succeeded', engine: 'codex' });
      expect(basename(folder)).toMatch(/^brain-ripple-task-/);
      expect(there).toBe('yes');
    }
    expect(second.folder).not.toBe(first.folder);
  });

  it('the temporary folder is removed when Codex is done, also after a failure', async () => {
    for (const [code, status] of [[0, 'succeeded'], [1, 'failed']] as const) {
      const { result, folder, there } = await runOnCodex(code);
      expect(result).toMatchObject({ status, engine: 'codex' });
      expect(there).toBe('yes');
      await expect(stat(folder)).rejects.toThrow('ENOENT');
    }
  });
});
