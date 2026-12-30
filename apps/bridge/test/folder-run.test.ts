// What claude.ts tells the list of folder tasks, and when. Unless a test says otherwise, the engine and the SDK are real,
// and Claude Code is a fake program. A test can hand over a ps of its own.
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { claudeEngine, decideTool, permissionHook } from '../src/claude.ts';
import type { ClaudeQuery } from '../src/claude-process.ts';
import { folderRunner } from '../src/desktop-channel.ts';
import { executeWithEngines, type LocalEngine } from '../src/engine.ts';
import { FolderUse, type FolderUseOptions } from '../src/folder-use.ts';
import { folderStore, pairingMark } from '../src/folders.ts';
import { localScopeOf, projectFolderName, scopePaths, sessionStore, unlimited, type RunLimits } from '../src/local-scope.ts';
import { readProcesses } from '../src/processes.ts';
import { UseFiles, useFileActions, type UseFileActions } from '../src/use-files.ts';
import { alive, claudeThat, newPlace, pidsOf, program, removePlace, until, type FakeClaude, type Place } from './bridge-place.ts';
import { slowCli } from './slow-cli.ts';

type Input = Parameters<LocalEngine['run']>[0];
const key = 'lk_' + '1'.repeat(32);
const pairing = pairingMark('fake_pairing_token');
const limitMs = 60_000;
const task: Input['task'] = {
  task_id: 'tsk_one', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: 'work-one', context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'],
  local: true, local_key: key, local_agent: 'staff', conversation_id: 'msg_one',
};
const command = "await tool('Bash', { command: 'make' });";
/** A program in a group of its own: it stays when Claude Code ends. */
const background = "childOf('ignore', { detached: true });";

let place: Place;
let folder = '';
beforeEach(async () => {
  place = await newPlace();
  folder = join(place.home, 'Projects', 'app');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'notes.md'), 'x');
});
afterEach(async () => { await removePlace(place); });

const roots = () => ({ dataRoot: join(place.dir, 'data'), workRoot: join(place.dir, 'work'), projectsRoot: join(place.dir, 'projects') });

interface Setup {
  read?: FolderUseOptions['read'];
  limits?: RunLimits;
  /** In place of the SDK. */
  ask?: ClaudeQuery;
  /** While the engine asks for the sandbox, before it looks at the links. */
  before?: () => void;
  onInstruction?: Input['tools']['onInstruction'];
  /** With notes on the disk, written like this. */
  write?: UseFileActions['write'];
}

/** Writes each note, and does this before the ones that say so. */
const beforeNote = (says: string, work: () => void): UseFileActions['write'] => async (path, text) => {
  if (text.includes(says)) work();
  await useFileActions.write(path, text);
};
const diskFull = () => { throw new Error('no space left on the disk'); };

/** One task with `folder`, run by the real engine, and how the same person revokes it. */
async function start(claude: FakeClaude, setup: Setup = {}) {
  const over = new AbortController();
  const use = new FolderUse({ stopTasks: () => { over.abort(); }, ...(setup.read && { read: setup.read }),
    ...(setup.write && { files: new UseFiles({ boot: randomUUID(), root: roots().dataRoot, actions: { write: setup.write } }) }) });
  const run = folderRunner(() => key, pairing, roots(), { home: place.home }, use);
  const { id } = await folderStore({ root: scopePaths({ key }, roots()).root, home: place.home, pairing })
    .add({ path: folder, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal' });
  const engine = claudeEngine(await program(place, 'claude', claudeThat(place, claude)), setup.ask, {
    ...slowCli, requiredVersion: [2, 1, 329], log: () => undefined,
    sandbox: () => { setup.before?.(); return Promise.resolve({ available: true, reason: '' }); },
  });
  const result = executeWithEngines([engine], new Map(), {
    scopeOf: localScopeOf, pairing, roots: roots(), use, limits: () => Promise.resolve(setup.limits ?? unlimited),
  })(task, {
    signal: over.signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(true),
    ...(setup.onInstruction && { onInstruction: setup.onInstruction }),
  });
  result.catch(() => undefined);
  return { over, result, revoke: (confirm = false) => run('folder_revoke', { id, confirm }) };
}

/** The program that the task left behind counts as use, and a confirmed revoke ends it. */
async function leftAndEnded({ revoke }: Awaited<ReturnType<typeof start>>, child: number) {
  expect(alive(child)).toBe(true);
  expect(await revoke()).toEqual({ ok: false, error: 'in_use' });
  expect(await revoke(true)).toMatchObject({ ok: true, output: { stopped_task_ids: ['tsk_one'] } });
  expect(alive(child)).toBe(false);
}

describe('at a result, before the input of Claude Code ends', () => {
  it('its programs are looked for, although it ends as soon as its input does', async () => {
    const started = await start({ turn: command + background + "setTimeout(() => { result('好'); }, 500);" },
      { read: async () => { await sleep(700); return readProcesses(); } });
    expect(await started.result).toMatchObject({ status: 'succeeded' });
    await leftAndEnded(started, (await pidsOf(place)).at(-1) ?? 0);
  }, limitMs);

  it('an instruction that comes meanwhile still gets its turn, and what that turn leaves behind is found', async () => {
    let tell: (body: string) => void = () => undefined;
    let looks = 0;
    const started = await start({ turn: `if (task === 'one') result('好');
      else { ${command} ${background} setTimeout(() => { result('也好'); }, 2000); }` }, {
      onInstruction: (listener) => { tell = listener; return () => undefined; },
      read: async () => {
        looks += 1;
        if (looks === 1) {
          tell('work-two');
          await sleep(1000);
        }
        // Time enough for Claude Code to end, had its input ended too early.
        if (looks === 2) await sleep(700);
        return readProcesses();
      },
    });
    await started.result;
    await until('the program', async () => (await pidsOf(place)).length === 2);
    await leftAndEnded(started, (await pidsOf(place)).at(-1) ?? 0);
    expect(await started.result).toMatchObject({ status: 'succeeded', text: '也好' });
  }, limitMs);

  it('a ps that fails changes nothing for the task', async () => {
    const { result } = await start({}, { read: () => Promise.reject(new Error('ps failed')) });
    expect(await result).toMatchObject({ status: 'succeeded', text: '好' });
  }, limitMs);

  it('a ps that does not answer is stopped, and the task ends as it would have', async () => {
    const ps = await program(place, 'fake-ps', 'ready(); setInterval(() => undefined, 1000);');
    const { result } = await start({}, { read: () => readProcesses(ps) });
    expect(await result).toMatchObject({ status: 'succeeded', text: '好' });
    // Claude Code first, then ps. It may have been stopped before it could write its number down.
    for (const pid of (await pidsOf(place)).slice(1)) expect(alive(pid)).toBe(false);
  }, limitMs);

  it('that time does not count for the time limit', async () => {
    const { result } = await start({}, { limits: { ...unlimited, max_minutes: 0.1 }, read: async () => { await sleep(7000); return readProcesses(); } });
    expect(await result).toMatchObject({ status: 'succeeded', text: '好' });
  }, limitMs);
});

it('a task that its time limit stopped is followed until its Claude Code is gone', async () => {
  const started = await start({ turn: command + background, end: 'setTimeout(() => process.exit(0), 1000);' }, { limits: { ...unlimited, max_minutes: 0.1 } });
  expect(await started.result).toMatchObject({ status: 'failed' });
  await until('the program', async () => (await pidsOf(place)).length === 2);
  const [claude = 0, child = 0] = await pidsOf(place);
  await until('the end of Claude Code', () => !alive(claude));
  await leftAndEnded(started, child);
}, limitMs);

describe('a task that was stopped', () => {
  it('starts no Claude Code when that came just before', async () => {
    const ask = vi.fn<ClaudeQuery>();
    const box: { over?: AbortController } = {};
    // Later than the check after the look at the links: only the last one, right before Claude Code, is left.
    const { over, result } = await start({}, { ask, onInstruction: () => { box.over?.abort(); return () => undefined; } });
    box.over = over;
    await expect(result).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
  }, limitMs);

  it('starts none when that came while the engine asked for the sandbox', async () => {
    const ask = vi.fn<ClaudeQuery>();
    const box: { over?: AbortController } = {};
    const { over, result } = await start({}, { ask, before: () => { box.over?.abort(); } });
    box.over = over;
    await expect(result).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
  }, limitMs);

  it('starts none again after a stored session was gone', async () => {
    const paths = scopePaths({ key }, roots());
    await mkdir(paths.cwd, { recursive: true });
    const transcripts = join(roots().projectsRoot, projectFolderName(await realpath(paths.cwd)));
    await mkdir(transcripts, { recursive: true });
    await writeFile(join(transcripts, 'ses_pruned.jsonl'), '{}');
    await sessionStore(paths.sessions).set('msg_one', 'ses_pruned');
    const box: { over?: AbortController } = {};
    const ask = vi.fn<ClaudeQuery>(async function* () {
      // After the engine has seen the error, and while it forgets the session.
      setImmediate(() => { box.over?.abort(); });
      await Promise.resolve();
      yield* [];
      throw new Error('Claude Code process exited with code 1. stderr: No conversation found with session ID: ses_pruned');
    });
    const { over, result } = await start({}, { ask });
    box.over = over;
    await expect(result).rejects.toThrow();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await sessionStore(paths.sessions).get('msg_one')).toBeUndefined();
  }, limitMs);

  it('gets no tool any more, not even one that it may use without asking', async () => {
    const list = [await folderStore({ root: join(place.dir, 'data'), home: place.home, pairing })
      .add({ path: folder, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal' })];
    const over = new AbortController();
    const input = { model: '', cwd: place.temp, task, tools: { signal: over.signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(true) },
      local: { folders: { list, agent: 'staff', versions: join(place.dir, 'versions'), current: () => Promise.resolve(list), log: () => Promise.resolve() } } } as unknown as Input;
    const read = { file_path: join(folder, 'notes.md') };
    const hook = () => permissionHook(input)({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: read } as never, 'use_1', { signal: new AbortController().signal });
    expect(await decideTool(input, 'Read', read)).toMatchObject({ allow: true });
    expect(await hook()).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    over.abort();
    expect(await decideTool(input, 'Read', read)).toMatchObject({ allow: false });
    expect(await hook()).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  }, limitMs);
});

describe('what is about to start is noted on the disk first', () => {
  const opening = '"state":"opening"';

  it('no Claude Code starts when that fails', async () => {
    const ask = vi.fn<ClaudeQuery>();
    const { result } = await start({}, { ask, write: beforeNote(opening, diskFull) });
    const answer = await result;
    expect(ask).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ status: 'failed', error_kind: 'blocked' });
  }, limitMs);

  it('no Claude Code starts when the task was stopped while that was written', async () => {
    const ask = vi.fn<ClaudeQuery>();
    const box: { over?: AbortController } = {};
    const { over, result } = await start({}, { ask, write: beforeNote(opening, () => { box.over?.abort(); }) });
    box.over = over;
    await expect(result).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
  }, limitMs);

  it('a command is not allowed when that fails, and the next one is once it works again', async () => {
    let times = 0;
    const { result } = await start({ turn: "const said = await tool('Bash', { command: 'make' }); result(said + ', ' + await tool('Bash', { command: 'make' }));" },
      { write: beforeNote('"allowed":true', () => {
        times += 1;
        if (times === 1) diskFull();
      }) });
    expect(await result).toMatchObject({ status: 'succeeded', text: 'deny, allow' });
  }, limitMs);

  it('a command that is not allowed says why: it could not be noted, or the task was stopped meanwhile', async () => {
    const over = new AbortController();
    const bash = (allowed: () => Promise<boolean>) => decideTool({
      model: '', cwd: place.temp, task, local: { use: { allowed } },
      tools: { signal: over.signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(true) },
    } as unknown as Input, 'Bash', { command: 'make' });
    expect(await bash(() => Promise.resolve(true))).toEqual({ allow: true, reason: '' });
    expect(await bash(() => Promise.resolve(false)))
      .toEqual({ allow: false, reason: 'This command cannot run now: the computer could not note that a command was started.', code: 'not_allowed' });
    expect(await bash(() => { over.abort(); return Promise.resolve(true); })).toEqual({ allow: false, reason: 'This task was stopped.', code: 'not_allowed' });
  }, limitMs);
});
