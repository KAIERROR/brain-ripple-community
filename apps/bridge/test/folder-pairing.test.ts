// A folder that a person allowed counts only for the pairing it was allowed under: after this Mac is paired again,
// the old list authorizes nothing, whether or not it could be deleted.
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { permissionHook } from '../src/claude.ts';
import { folderRunner, replyPrefix } from '../src/desktop-channel.ts';
import { diskInTime } from '../src/disk-slots.ts';
import { executeWithEngines } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import { loadExtensions, nothing, saveExtensions } from '../src/extensions-file.ts';
import { userExtensions } from '../src/extensions.ts';
import { noteCurrentFolders } from '../src/folder-lists.ts';
import { folderNotes, newRun, notesFolder, type FolderNotes } from '../src/folder-notes.ts';
import { folderStore, forgetFolderLists, forgetUnpaired, pairingMark } from '../src/folders.ts';
import { scopePaths } from '../src/local-scope.ts';
import { realDisk } from '../src/path-walk.ts';

type Task = Parameters<LocalEngine['run']>[0]['task'];
type Tools = Parameters<LocalEngine['run']>[0]['tools'];
type Run = Parameters<LocalEngine['run']>[0];

const first = 'fake_first_pairing_token_0123456789';
const second = 'fake_second_pairing_token_012345678';
const key = 'lk_' + '3'.repeat(32);
const cliFile = join(import.meta.dirname, '..', 'src', 'cli.ts');

let dir = '';
let server: Server | undefined;
let beats = 0;
// Called at the second heartbeat of a run: by then the Bridge has read the answer to the first, which names its key.
let ready: (() => void) | undefined;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-folder-pairing-')));
  server = createServer((request, response) => {
    request.resume();
    const say = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (request.url === '/api/bridge/heartbeat') {
      beats += 1;
      if (beats === 2) ready?.();
      say(200, { cancel_task_ids: [], approvals: [], local_key: key });
    } else if (request.url === '/api/bridge/claim') {
      // Not at once: the Bridge asks again as soon as it has the answer.
      setTimeout(() => { say(200, { task: null }); }, 500);
    } else say(404, { error: { code: 'NOT_FOUND', message: 'x', retryable: false } });
  });
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  await new Promise(resolve => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

/** A home folder with two folders a person could allow. */
async function machine(name: string) {
  const home = join(dir, name);
  const temp = join(home, 'tmp');
  const notes = join(home, 'Projects', 'notes');
  const plans = join(home, 'Projects', 'plans');
  for (const folder of [temp, notes, plans]) await mkdir(folder, { recursive: true });
  for (const folder of [notes, plans]) await writeFile(join(folder, 'a.md'), 'A');
  const roots = { dataRoot: join(home, '.brain-ripple'), workRoot: join(home, 'work'), projectsRoot: join(home, 'projects') };
  const { root } = scopePaths({ key }, roots);
  return { home, temp, notes, plans, roots, root, store: (token: string) => folderStore({ root, home, pairing: pairingMark(token) }) };
}

const node = (args: readonly string[], home: string, temp: string) => {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cliFile, ...args],
    { env: { PATH: process.env['PATH'] ?? '', HOME: home, TMPDIR: temp }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdin.on('error', () => undefined);
  const said = { stdout: '', stderr: '' };
  child.stdout.on('data', (text: string) => { said.stdout += text; });
  child.stderr.on('data', (text: string) => { said.stderr += text; });
  const ended = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, ...said }); });
  });
  return { child, said, ended };
};

interface Reply { id: string; ok: boolean; output?: unknown }
const repliesIn = (stdout: string) => stdout.split('\n').slice(0, -1).filter(line => line.startsWith(replyPrefix))
  .map(line => JSON.parse(line.slice(replyPrefix.length)) as Reply);

/** A whole Bridge as the desktop app starts it, with `token`, and `person` on its second line: it answers the
 *  commands, then it is told to stop. */
async function appBridge(home: string, temp: string, token: string, commands: readonly { command: string; input: unknown }[], person?: object) {
  const address = 'http://127.0.0.1:' + String((server?.address() as AddressInfo).port);
  beats = 0;
  const { child, said, ended } = node(['--api', address, '--web', address, '--token-stdin', '--desktop-status', '--fake-engines', ''], home, temp);
  ready = () => { child.stdin.write(commands.map((each, index) => JSON.stringify({ id: 'r' + String(index), ...each }) + '\n').join('')); };
  // Once: a second SIGTERM would cut the stop short.
  let stopping = false;
  child.stdout.on('data', () => {
    if (stopping || repliesIn(said.stdout).length < commands.length) return;
    stopping = true;
    child.kill('SIGTERM');
  });
  child.stdin.write(token + '\n' + (person ? JSON.stringify(person) : '') + '\n\n');
  const result = await ended;
  ready = undefined;
  return { ...result, replies: repliesIn(result.stdout) };
}
const forget = (home: string, temp: string) => node(['user-mcp', 'forget'], home, temp).ended;

const task: Task = {
  task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'],
};
const tools = (): Tools => ({
  signal: new AbortController().signal,
  emit: () => Promise.resolve({ results: [] }),
  requestAction: () => Promise.resolve(true),
});
/** What the engine gets for a local task of this person, on a Bridge that runs with `token`. `during`: what happens in the run. */
async function startedRun(token: string, roots: Awaited<ReturnType<typeof machine>>['roots'], during = () => Promise.resolve()) {
  const runs: Run[] = [];
  const recorder: LocalEngine = { id: 'claude', detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['sonnet'] }),
    run: async input => { runs.push(input); await during(); return { text: '好', model: 'sonnet' }; } };
  await executeWithEngines([recorder], new Map(), { scopeOf: () => ({ key, conversationId: 'msg_p', agent: 'personal' }),
    pairing: pairingMark(token), roots })(task, tools());
  const run = runs[0];
  if (!run) throw new Error('the engine did not run');
  return run;
}
async function mayRead(run: Run, file_path: string) {
  const answer = await permissionHook(run)({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path } } as never,
    undefined, { signal: new AbortController().signal }) as { hookSpecificOutput: { permissionDecision: string } };
  return answer.hookSpecificOutput.permissionDecision;
}
const saved = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as { version: number; pairing: string; folders: { path: string }[] };
const forAll = { agents: 'staff_and_personal' } as const;

describe('the mark of a pairing', () => {
  it('is fixed for one token, another for another, and not the token', () => {
    expect(pairingMark('t'.repeat(40))).toBe('0b2b79cad5141be1e93d3d479fa8036a89c1d84ac6b7b1a4f1c090a3e6735af1');
    expect(pairingMark('t'.repeat(39) + 'u')).not.toBe(pairingMark('t'.repeat(40)));
  });

  it('a whole Bridge keeps the folders for the same token and has none with another one', async () => {
    const { home, temp, notes, root } = await machine('whole');
    const added = await appBridge(home, temp, first, [{ command: 'folder_add', input: { path: notes } }]);
    expect(added.replies, added.stderr).toMatchObject([{ ok: true, output: { path: notes } }]);
    expect(added.code).toBe(0);
    const text = await readFile(join(root, 'folders.json'), 'utf8');
    expect(text).not.toContain(first);
    expect((await saved(join(root, 'folders.json'))).pairing).toBe(pairingMark(first));
    const again = await appBridge(home, temp, first, [{ command: 'folders_list', input: {} }]);
    expect(again.replies, again.stderr).toMatchObject([{ ok: true, output: { items: [{ path: notes }] } }]);
    const paired = await appBridge(home, temp, second, [{ command: 'folders_list', input: {} }]);
    expect(paired.replies, paired.stderr).toEqual([{ id: 'r0', ok: true, output: { items: [] } }]);
  }, 100_000);

  it('a whole Bridge keeps an MCP server on for the same token and has it off with another one', async () => {
    const { home, temp, roots, root } = await machine('servers');
    const person = { desktop_public_key: 'A'.repeat(43), bridge_id: 'brg_1', tenant_id: 'tnt_1', user_id: 'usr_1' };
    const settings = join(home, '.claude.json');
    // It has no keys, so no keychain is asked, and it is only listed, never started.
    await writeFile(settings, JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: ['notes.js'] } } }));
    const mark = pairingMark(first);
    const none = () => Promise.resolve();
    await userExtensions({ roots, person, pairing: mark, store: { read: () => Promise.resolve(null), save: none, remove: none },
      files: () => [{ source: 'claude', path: settings }],
      texts: () => ({ claude_md: join(home, '.claude', 'CLAUDE.md'), skills: join(home, '.claude', 'skills') }) }).tidy(key);
    const state = await loadExtensions(root, mark);
    expect(state.mcp_servers).toMatchObject([{ name: 'notes', accepted: null }]);
    await saveExtensions(root, { ...state, mcp_servers: state.mcp_servers.map(entry =>
      ({ ...entry, accepted: { id: 'd'.repeat(32), has_keys: false, tools: [], confirmed: true as const } })) }, mark);
    // In this order: the other pairing's Bridge writes the list again.
    const ask = [{ command: 'extensions_list', input: {} }];
    const same = await appBridge(home, temp, first, ask, person);
    expect(same.replies, same.stderr).toMatchObject([{ ok: true, output: { mcp_servers: [{ name: 'notes', enabled: true }] } }]);
    const paired = await appBridge(home, temp, second, ask, person);
    expect(paired.replies, paired.stderr).toMatchObject([{ ok: true, output: { mcp_servers: [{ name: 'notes', enabled: false }] } }]);
    const text = await readFile(join(root, 'extensions.json'), 'utf8');
    expect([text.includes(pairingMark(second)), text.includes(first), text.includes(second)]).toEqual([true, false, false]);
  }, 70_000);

  it('the Bridge makes it from its token and gives the same one to the App\'s commands and to the runs', async () => {
    // cli.ts starts a whole Bridge when it is loaded, and a local run needs a real engine: its text is read instead.
    const cli = await readFile(cliFile, 'utf8');
    const lines = cli.split('\n');
    // The other one is for the MCP servers and texts, which start earlier.
    expect(cli.match(/\bpairingMark\((?:stdin\.)?token\)/g)).toHaveLength(2);
    expect(cli.match(/\bpairingMark\(/g)).toHaveLength(2);
    expect(lines).toContain('const pairing = pairingMark(token);');
    expect(lines).toContain('const runFolder = folderRunner(keyFor, pairing, {}, {}, folderUse, marks, () => rights.signal());');
    expect(cli).toMatch(/execute: executeWithEngines\(engines, order, \{\n\s*scopeOf: localScopeOf,\n\s*pairing,\n/);
    // Deleting the keys first and the lists after it would leave the lists when the keychain waits too long.
    expect(cli).not.toContain('forgetAll(');
  });
});

describe('a list of another pairing', () => {
  it('authorizes nothing: not in the App and not in a run', async () => {
    const { store, notes, roots } = await machine('other');
    await store(first).add({ path: notes, ...forAll });
    expect(await store(second).list()).toEqual([]);
    const run = await startedRun(second, roots);
    expect(run.local?.folders).toBeUndefined();
    expect(await mayRead(run, join(notes, 'a.md'))).toBe('deny');
  });

  it('is replaced as a whole by the next folder that is allowed', async () => {
    const { store, notes, plans } = await machine('replaced');
    await store(first).add({ path: notes });
    await store(second).add({ path: plans });
    const file = await saved(store(second).file);
    expect([file.version, file.pairing, file.folders.map(folder => folder.path)]).toEqual([2, pairingMark(second), [plans]]);
  });

  it('a list from before the mark authorizes nothing either', async () => {
    const { store, notes } = await machine('before');
    await store(first).add({ path: notes });
    const { folders } = await saved(store(first).file);
    expect(folders).toHaveLength(1);
    await writeFile(store(first).file, JSON.stringify({ version: 1, folders }));
    expect(await store(first).list()).toEqual([]);
  });

  it('a damaged list is refused and never replaced, also one of another pairing', async () => {
    const { store, notes, plans } = await machine('damaged');
    await store(first).add({ path: notes });
    const { folders } = await saved(store(first).file);
    const broken = [{ path: '/' }];
    for (const [what, list] of Object.entries({
      'version 1, damaged': { version: 1, folders: broken },
      'no mark': { version: 2, folders },
      'another mark, damaged': { version: 2, pairing: pairingMark(second), folders: broken },
      'a mark that is none': { version: 2, pairing: pairingMark(first).toUpperCase(), folders },
    })) {
      const text = JSON.stringify(list);
      await writeFile(store(first).file, text);
      await expect(store(first).load(), what).rejects.toThrow();
      await expect(store(first).add({ path: plans }), what).rejects.toThrow();
      expect(await readFile(store(first).file, 'utf8'), what).toBe(text);
    }
  });

  it('a list of a later version is refused and never replaced', async () => {
    const { store, notes, plans } = await machine('later');
    await store(first).add({ path: notes });
    const text = JSON.stringify({ ...await saved(store(first).file), version: 3 });
    await writeFile(store(first).file, text);
    await expect(store(first).load()).rejects.toThrow();
    await expect(store(first).add({ path: plans })).rejects.toThrow();
    expect(await readFile(store(first).file, 'utf8')).toBe(text);
  });
});

const notesIn = async (dataRoot: string) => Promise.all((await readdir(notesFolder(dataRoot))).map(async name =>
  JSON.parse(await readFile(join(notesFolder(dataRoot), name), 'utf8')) as { folder_id: string; numbers: { ino: string } | null }));
/** The ids of the folders that are written down. */
const noted = async (dataRoot: string) => (await notesIn(dataRoot)).map(note => note.folder_id).toSorted();
const folderOf = (id: string, path: string) => ({ id, path, name: id, access: 'read_write', max_data_level: 'internal', agents: 'staff', last_used: null,
  created_at: '2026-01-01T00:00:00.000Z' });

it('a whole Bridge writes down what the agent could write with an earlier pairing, before anybody asks it something', async () => {
  const { home, temp, notes, roots, root } = await machine('starts');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'folders.json'), JSON.stringify({ version: 2, pairing: pairingMark(first), folders: [folderOf('fld_before', notes)] }));
  const { replies } = await appBridge(home, temp, second, [{ command: 'folders_list', input: {} }]);
  expect(replies).toMatchObject([{ ok: true, output: { items: [] } }]);
  expect(await noted(roots.dataRoot)).toEqual(['fld_before']);
}, 40_000);

describe('what the agent can write now is written down', () => {
  const mark = pairingMark(first);
  /** Each folder with its number on the disk, or null when nobody could look. */
  const numbered = async (dataRoot: string) =>
    (await notesIn(dataRoot)).map(({ folder_id, numbers }) => folder_id + ' ' + (numbers?.ino ?? 'null')).toSorted();
  const numberOf = async (path: string) => String((await stat(path, { bigint: true })).ino);
  /** A machine with a list of this pairing that has no notes: an earlier version wrote none. */
  async function unnoted(name: string) {
    const all = await machine(name);
    const file = join(all.root, 'folders.json');
    const text = JSON.stringify({ version: 2, pairing: mark, folders: [{ ...folderOf('fld_notes', all.notes), ...forAll }, folderOf('fld_plans', all.plans)] });
    await mkdir(all.root, { recursive: true });
    await writeFile(file, text);
    const { dataRoot } = all.roots;
    return { ...all, dataRoot, file, text, run: folderRunner(() => key, mark, { dataRoot }, { home: all.home }),
      both: ['fld_notes ' + await numberOf(all.notes), 'fld_plans ' + await numberOf(all.plans)] };
  }
  const soon = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000 });

  it('when a whole Bridge starts, which does not wait for the disk', async () => {
    const { home, temp, dataRoot, file, text, both } = await unnoted('now-start');
    // Without a person there are no servers to ask about, so this command itself writes nothing down.
    const { replies, stderr } = await appBridge(home, temp, first, [{ command: 'extensions_list', input: {} }]);
    expect(replies, stderr).toMatchObject([{ ok: false, error: 'unsupported' }]);
    expect(await numbered(dataRoot)).toEqual(both);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect((await readFile(cliFile, 'utf8')).split('\n')).toContain('void noteCurrentFolders(pairing);');
  }, 40_000);

  it('before a run can write there', async () => {
    const { roots, dataRoot, both } = await unnoted('now-run');
    let before: string[] = [];
    await startedRun(first, roots, async () => { before = await numbered(dataRoot); });
    expect(before).toEqual(both);
  });

  it('when a run has ended, which may have put another folder there', async () => {
    const { roots, dataRoot, notes, both } = await unnoted('now-ended');
    await startedRun(first, roots, async () => {
      await rename(notes, notes + '-moved');
      await mkdir(notes);
    });
    const other = 'fld_notes ' + await numberOf(notes);
    expect(both).not.toContain(other);
    await soon(async () => { expect(await numbered(dataRoot)).toEqual([...both, other].toSorted()); });
  });

  it('when the settings page asks for the folders', async () => {
    const { run, dataRoot, both } = await unnoted('now-page');
    expect(await run('folders_list', {})).toMatchObject({ ok: true });
    await soon(async () => { expect(await numbered(dataRoot)).toEqual(both); });
  });

  it('when another folder is taken back', async () => {
    const { run, dataRoot, both } = await unnoted('now-revoke');
    expect(await run('folder_revoke', { id: 'fld_plans' })).toMatchObject({ ok: true, output: { revoked: 1 } });
    await soon(async () => { expect(await numbered(dataRoot)).toEqual([both[0], 'fld_plans null']); });
  });

  it('when another folder can only be read from now on', async () => {
    const { run, dataRoot, both } = await unnoted('now-read');
    expect(await run('folder_update', { id: 'fld_plans', access: 'read' })).toMatchObject({ ok: true });
    await soon(async () => { expect(await numbered(dataRoot)).toEqual([both[0], 'fld_plans null']); });
  });

  it('after the answer to the settings page, which a slow disk does not hold', async () => {
    const { run, dataRoot, both } = await unnoted('now-slow');
    let answers: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { answers = resolve; });
    // The Mac's own disk has one line, and this is the first in it.
    const held = diskInTime(() => new AbortController().signal, { ...realDisk, lstat: async (path) => { await slow; return realDisk.lstat(path); } }).lstat('/');
    try {
      const late = new Promise(resolve => setTimeout(resolve, 2000, 'too late'));
      // folders_list looks at the folders itself. This one only reads the list, so all that could hold it is the note.
      expect(await Promise.race([run('folders_saved', {}), late])).toMatchObject({ ok: true });
      expect(existsSync(notesFolder(dataRoot))).toBe(false);
    } finally {
      answers();
      await held;
    }
    await soon(async () => { expect(await numbered(dataRoot)).toEqual(both); });
  });

  it('or else the run goes on, and the folder stays in the list', async () => {
    const { roots, dataRoot, notes, file, text } = await unnoted('now-never');
    await writeFile(notesFolder(dataRoot), 'not a folder');
    const run = await startedRun(first, roots);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(await mayRead(run, join(notes, 'a.md'))).toBe('allow');
  });

  it('for every company, once, and without its number when it is not there', async () => {
    const { roots, dataRoot, notes, plans, both } = await unnoted('now-gone');
    const other = join(dataRoot, 'scopes', 'b2');
    await mkdir(other);
    await writeFile(join(other, 'folders.json'), JSON.stringify({ version: 2, pairing: mark, folders: [folderOf('fld_other', plans)] }));
    await rm(notes, { recursive: true });
    for (const time of ['first', 'second']) {
      await noteCurrentFolders(mark, roots);
      expect(await numbered(dataRoot), time).toEqual(['fld_notes null', 'fld_other ' + await numberOf(plans), both[1]]);
    }
  });

  it('but not when it is taken back while it is looked at', async () => {
    const { roots, dataRoot, file } = await unnoted('now-taken');
    const looking = noteCurrentFolders(mark, roots);
    rmSync(file);
    await looking;
    expect(existsSync(notesFolder(dataRoot))).toBe(false);
  });
});

describe('a list of this pairing', () => {
  it('is still there after the Bridge starts again', async () => {
    const { store, notes } = await machine('again');
    await store(first).add({ path: notes });
    expect((await store(first).list()).map(folder => folder.path)).toEqual([notes]);
  });

  it('a folder allowed in the App can be used by a run', async () => {
    const { home, notes, roots } = await machine('used');
    const run = folderRunner(() => key, pairingMark(first), { dataRoot: roots.dataRoot }, { home });
    expect(await run('folder_add', { path: notes, ...forAll })).toMatchObject({ ok: true });
    expect(await mayRead(await startedRun(first, roots), join(notes, 'a.md'))).toBe('allow');
  });

  it('stops counting while a run is going, when the list becomes one of another pairing', async () => {
    const { store, notes, roots } = await machine('during');
    await store(first).add({ path: notes, ...forAll });
    const run = await startedRun(first, roots);
    expect(await mayRead(run, join(notes, 'a.md'))).toBe('allow');
    // Nothing but the mark: a folder added again would have a new id, which a started run refuses anyway.
    await writeFile(store(first).file, JSON.stringify({ ...await saved(store(first).file), pairing: pairingMark(second) }));
    expect(await mayRead(run, join(notes, 'a.md'))).toBe('deny');
  });
});

describe('unpairing', () => {
  const left = '選過的資料夾清單沒有刪掉，桌面 App 可能還會用。要停掉，請在桌面 App 按「中斷配對」。';
  const temporary = 'folders.json.0123456789ab.tmp';

  it('deletes every folder list, also a damaged one, and nothing else', async () => {
    const { home, temp, roots } = await machine('forget');
    const slots = ['a1', 'b2'].map(name => join(roots.dataRoot, 'scopes', name));
    for (const slot of slots) {
      for (const folder of ['running', 'stopping']) {
        await mkdir(join(slot, folder), { recursive: true });
        await writeFile(join(slot, folder, 'x'), 'x');
      }
      for (const file of ['sessions.json', temporary]) await writeFile(join(slot, file), '{}');
      await writeFile(join(slot, 'folders.json'), slot === slots[0] ? '{ damaged' : JSON.stringify({ version: 1, folders: [] }));
    }
    const result = await forget(home, temp);
    for (const slot of slots) {
      for (const file of ['folders.json', temporary]) expect(existsSync(join(slot, file)), join(slot, file)).toBe(false);
      for (const file of ['sessions.json', 'running/x', 'stopping/x']) expect(existsSync(join(slot, file)), join(slot, file)).toBe(true);
    }
    expect(result.stdout).toContain('選過的資料夾清單也清掉了（資料夾和裡面的檔案都還在），之後要再選一次。');
    expect(result.code, result.stderr).toBe(0);
  }, 40_000);

  it('keeps every list as long as it cannot be written down what the agent could write, and deletes it the next time', async () => {
    const { home, temp, notes, roots } = await machine('unnoted');
    const lists = ['a1', 'b2'].map(name => ({ slot: join(roots.dataRoot, 'scopes', name),
      text: JSON.stringify({ version: 1, folders: [folderOf('fld_of_' + name, notes)] }) }));
    for (const { slot, text } of lists) {
      await mkdir(slot, { recursive: true });
      await writeFile(join(slot, 'folders.json'), text);
      await writeFile(join(slot, temporary), text);
    }
    await writeFile(notesFolder(roots.dataRoot), 'not a folder');
    const result = await forget(home, temp);
    for (const { slot, text } of lists) {
      expect(await readFile(join(slot, 'folders.json'), 'utf8')).toBe(text);
      expect(existsSync(join(slot, temporary))).toBe(false);
    }
    expect(result.stdout.split('\n')).toContain(left);
    expect(result.stdout + result.stderr).not.toContain(home);
    expect(result.code, result.stderr).toBe(0);
    await rm(notesFolder(roots.dataRoot));
    expect((await forget(home, temp)).stdout.split('\n')).not.toContain(left);
    expect(lists.map(({ slot }) => existsSync(join(slot, 'folders.json')))).toEqual([false, false]);
    expect(await noted(roots.dataRoot)).toEqual(['fld_of_a1', 'fld_of_b2']);
  }, 60_000);

  it('deletes the list of the next company when the folders of one cannot be written down', async () => {
    const { notes, roots } = await machine('next');
    const file = (name: string) => join(roots.dataRoot, 'scopes', name, 'folders.json');
    for (const name of ['a1', 'b2', 'c3']) {
      await mkdir(join(file(name), '..'), { recursive: true });
      await writeFile(file(name), JSON.stringify({ version: 2, pairing: pairingMark(first), folders: [folderOf('fld_of_' + name, notes)] }));
    }
    const old = vi.fn<FolderNotes['old']>(rows => rows.filter(({ id }) => id === 'fld_of_b2'));
    expect(await forgetFolderLists(roots, undefined, { old })).toBe(false);
    expect(['a1', 'b2', 'c3'].map(name => existsSync(file(name)))).toEqual([false, true, false]);
  });

  it('deletes a list that nobody can read without writing anything down, and not what a link leads to', async () => {
    const { home, notes, roots } = await machine('unread');
    const elsewhere = join(home, 'elsewhere.json');
    const list = JSON.stringify({ version: 3, pairing: pairingMark(first), folders: [folderOf('fld_later', notes)] });
    await writeFile(elsewhere, list);
    const file = (name: string) => join(roots.dataRoot, 'scopes', name, 'folders.json');
    for (const name of ['a1', 'b2', 'c3']) await mkdir(join(file(name), '..'), { recursive: true });
    await writeFile(file('a1'), '{ damaged');
    await writeFile(file('b2'), list);
    await symlink(elsewhere, file('c3'));
    const old = vi.fn<FolderNotes['old']>(rows => [...rows]);
    expect(await forgetFolderLists(roots, undefined, { old })).toBe(true);
    expect(old).not.toHaveBeenCalled();
    for (const name of ['a1', 'b2', 'c3']) expect(await readdir(join(file(name), '..')), name).toEqual([]);
    expect(await readFile(elsewhere, 'utf8')).toBe(list);
  });

  it('needs no new note for a list that has one, and a damaged note is none', async () => {
    const { notes, roots, root } = await machine('noted');
    const dir = notesFolder(roots.dataRoot);
    const list = { version: 2, pairing: pairingMark(first), folders: [folderOf('fld_noted', notes)] };
    const put = async () => {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, 'folders.json'), JSON.stringify(list));
    };
    expect(folderNotes(dir, { run: newRun() }).old([{ id: 'fld_noted', path: notes }], false)).toEqual([]);
    const full = () => folderNotes(dir, { run: newRun(), save: () => { throw new Error('no space left'); } });
    await put();
    expect(await forgetFolderLists(roots, undefined, full())).toBe(true);
    expect(existsSync(join(root, 'folders.json'))).toBe(false);
    await put();
    for (const name of await readdir(dir)) await writeFile(join(dir, name), '{ damaged');
    expect(await forgetFolderLists(roots, undefined, full())).toBe(false);
    expect(existsSync(join(root, 'folders.json'))).toBe(true);
  });

  it('a list that cannot be deleted does not keep the next one, and is told without its path', async () => {
    const { home, temp, roots } = await machine('stuck');
    const scopes = join(roots.dataRoot, 'scopes');
    await mkdir(join(scopes, 'a1', 'folders.json', 'full'), { recursive: true });
    await mkdir(join(scopes, 'b2'));
    await writeFile(join(scopes, 'b2', 'folders.json'), '{}');
    const result = await forget(home, temp);
    expect(existsSync(join(scopes, 'b2', 'folders.json'))).toBe(false);
    expect(result.stdout.split('\n')).toContain(left);
    expect(result.stdout + result.stderr).not.toContain(home);
    expect(result.code, result.stderr).toBe(0);
  }, 40_000);

  it('does not follow a link to delete a list', async () => {
    const { home, temp, roots } = await machine('link');
    const scopes = join(roots.dataRoot, 'scopes');
    const elsewhere = join(home, 'elsewhere');
    for (const folder of [elsewhere, join(scopes, 'b2')]) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'folders.json'), '{}');
    }
    await symlink(elsewhere, join(scopes, 'a1'));
    const result = await forget(home, temp);
    expect(existsSync(join(elsewhere, 'folders.json'))).toBe(true);
    expect(existsSync(join(scopes, 'b2', 'folders.json'))).toBe(false);
    expect(result.stdout.split('\n')).toContain(left);
  }, 40_000);

  it('leaves the list in a key\'s folder that belongs to another user, and deletes the next one', async () => {
    const { roots } = await machine('owner');
    const scopes = join(roots.dataRoot, 'scopes');
    for (const name of ['a1', 'b2']) {
      await mkdir(join(scopes, name), { recursive: true });
      await writeFile(join(scopes, name, 'folders.json'), '{}');
    }
    const owners = { own: 501, of: (folder: string) => Promise.resolve(folder === join(scopes, 'a1') ? 502 : 501) };
    expect(await forgetFolderLists(roots, owners)).toBe(false);
    expect(['a1', 'b2'].map(name => existsSync(join(scopes, name, 'folders.json')))).toEqual([true, false]);
  });

  it('the keys are deleted also when a list has to stay', async () => {
    const { store, notes, roots, root } = await machine('keys');
    await store(first).add({ path: notes });
    await writeFile(store(first).file, JSON.stringify({ version: 1, folders: [folderOf('fld_stays', notes)] }));
    await writeFile(notesFolder(roots.dataRoot), 'not a folder');
    await saveExtensions(root, { ...nothing(), keys_left: [{ id: 'mcp_' + 'a'.repeat(16), name: 'notes' }] }, pairingMark(first));
    const remove = vi.fn(() => Promise.resolve());
    const extensions = userExtensions({ roots, pairing: null, store: { read: () => Promise.resolve(null), save: () => Promise.resolve(), remove } });
    expect(await forgetUnpaired(extensions, roots)).toEqual({ lists: false, keys: true });
    expect(remove).toHaveBeenCalledOnce();
    expect(existsSync(store(first).file)).toBe(true);
  });

  it('the lists are gone before the first key is deleted', async () => {
    const { store, notes, roots, root } = await machine('order');
    await store(first).add({ path: notes });
    await saveExtensions(root, { ...nothing(), keys_left: [{ id: 'mcp_' + 'a'.repeat(16), name: 'notes' }] }, pairingMark(first));
    // Only noted here: what this throws would count as a key that stays.
    const listThere: boolean[] = [];
    const extensions = userExtensions({ roots, pairing: null, store: {
      read: () => Promise.resolve(null), save: () => Promise.resolve(),
      remove: () => { listThere.push(existsSync(store(first).file)); return Promise.resolve(); },
    } });
    expect(await forgetUnpaired(extensions, roots)).toEqual({ lists: true, keys: true });
    expect(listThere).toEqual([false]);
  });
});
