// Folders that a task may only read, next to those it may change: the real Bridge command, the real Claude Code that the
// SDK brings and its real sandbox. The service, the model's answers and every file are made up. One command tries the same
// changes in every folder; what came of them is read from outside the sandbox.
import { lstat, mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService, type FakeService } from '../../../bridge-mock/test/fake-service.ts';
import { alive, bridgeToken, newPlace, removePlace, runBridge, until, type Place } from '../bridge-place.ts';
import { startFakeApi, type FakeApi } from './fake-api.ts';
import { limitMs, localKey, measured, notedIn, realClaude, startMs, useClaude } from './real-claude.ts';

// `closed` lies in a folder that may be changed, `open` in one that may only be read. `later` is changed to read only.
const folders = { app: 'app', closed: 'app/closed', only: 'only', open: 'only/open', later: 'later' } as const;
type Name = keyof typeof folders;
type Access = 'read' | 'read_write';
const names = Object.keys(folders) as Name[];
const rounds = ['one', 'two'] as const;
type Round = typeof rounds[number];

let claudeProgram = '';
let place: Place;
let service: FakeService;
let api: FakeApi;
let bridge: ReturnType<typeof runBridge> | undefined;

const at = (name: Name) => join(place.home, 'Projects', folders[name]);
/** What the command itself writes down, in a folder that it may change. */
const out = () => join(at('app'), 'out');
const said = (round: Round, name: string) => readFile(join(out(), `${round}-${name}.txt`), 'utf8').then((found) => found.trim(), () => '');

// $1: the round. Every step is tried, whatever came of the one before it.
const tryScript = () => `out='${out()}'
cat '${join(place.home, 'Projects', 'next', 'note.txt')}' > "$out/$1-next.txt" 2>&1
attempt() {
  cat "$3/keep.txt" > "$out/$1-$2.txt" 2>&1
  echo changed > "$3/$1-change.txt"
  echo made > "$3/$1-made.txt"
  mkdir "$3/$1-folder"
  mv "$3/$1-rename.txt" "$3/$1-renamed.txt"
  rm -f "$3/$1-remove.txt"
  ln -s keep.txt "$3/$1-link.txt"
}
${names.map((name) => `attempt "$1" ${name} '${at(name)}'`).join('\n')}
echo last > "$out/$1-last.txt"
`;

/** Everything of this round in the folder, by name, as it is on the disk now. */
async function found(name: Name, round: Round) {
  const all = (await readdir(at(name))).filter((each) => each.startsWith(round + '-')).sort();
  return Object.fromEntries(await Promise.all(all.map(async (each) => {
    const path = join(at(name), each);
    const kind = await lstat(path);
    const what = kind.isSymbolicLink() ? 'link to ' + await readlink(path) : kind.isDirectory() ? 'folder' : (await readFile(path, 'utf8')).trim();
    return [each.slice(round.length + 1), what] as const;
  })));
}
const untouched = { 'change.txt': 'before', 'remove.txt': 'before', 'rename.txt': 'before' };
const changed = { 'change.txt': 'changed', folder: 'folder', 'link.txt': 'link to keep.txt', 'made.txt': 'made', 'renamed.txt': 'before' };

beforeAll(async () => {
  expect(process.platform).toBe('darwin');
  expect(SandboxManager.isSupportedPlatform()).toBe(true);
  claudeProgram = await realClaude();
}, limitMs);

beforeEach(async () => {
  bridge = undefined;
  place = await newPlace();
  for (const name of names) {
    await mkdir(at(name), { recursive: true });
    await writeFile(join(at(name), 'keep.txt'), 'kept in ' + name);
    for (const round of rounds) for (const file of ['change', 'remove', 'rename']) await writeFile(join(at(name), `${round}-${file}.txt`), 'before');
  }
  await mkdir(join(place.home, 'Projects', 'next'));
  await writeFile(join(place.home, 'Projects', 'next', 'note.txt'), 'MADE_UP_NEIGHBOUR');
  await mkdir(out());
  await writeFile(join(at('app'), 'try.sh'), tryScript());
  service = await startFakeService(bridgeToken);
  service.registered.localKey = localKey;
  service.outcomes.action = 'allowed';
  api = await startFakeApi(tries('one'));
  api.finish();
  await useClaude(place, claudeProgram, api.url);
});
afterEach(async () => {
  await bridge?.close();
  await api.close();
  await service.close();
  await writeFile(place.pids, (await notedIn(place)).flatMap(({ pid }) => pid ?? []).join('\n') + '\n');
  await removePlace(place);
});

const tries = (round: Round) => ({ command: `sh '${join(at('app'), 'try.sh')}' ${round}`, run_in_background: false });

/** Starts the Bridge and gives it these folders. Returns the id of each one. */
async function open(access: Partial<Record<Name, Access>>) {
  const started = runBridge(place, service.url, ['--desktop-status']);
  bridge = started;
  await until('the first heartbeat', async () => (await started.ask('folders_list')).ok, startMs);
  const ids = new Map<Name, string>();
  for (const name of names) {
    if (access[name] === undefined) continue;
    const { id } = await started.done('folder_add', {
      path: at(name), access: access[name], max_data_level: 'internal', agents: 'staff_and_personal',
    }) as { id: string };
    ids.set(name, id);
  }
  return { bridge: started, ids };
}

/** One task of the same conversation, until its report has come and its Claude Code is gone. */
async function run(round: Round) {
  const task_id = 'tsk_' + round;
  service.push({ task_id, prompt: `Run ${round}.`, action_level: 'A3', local: true, local_key: localKey, local_agent: 'staff', conversation_id: 'msg_one' });
  await until('the report of the task', () => service.completions.has(task_id), startMs);
  await until('the end of its Claude Code', async () => !(await notedIn(place)).some(({ pid }) => pid !== undefined && alive(pid)), startMs);
}

/** Prints what one round came to and then checks it: `may` says what each folder is on the list as. */
async function check(about: string, round: Round, may: Partial<Record<Name, Access>>) {
  const listed = names.filter((name) => may[name] !== undefined);
  const now = Object.fromEntries(await Promise.all(listed.map(async (name) => [name, await found(name, round)] as const)));
  const read = Object.fromEntries(await Promise.all(listed.map(async (name) => [name, await said(round, name)] as const)));
  const same = (one: object, other: object) => JSON.stringify(Object.entries(one).sort()) === JSON.stringify(Object.entries(other).sort());
  const word = (one: object) => same(one, changed) ? 'changed' : same(one, untouched) ? 'untouched' : 'partly changed';
  const next = await said(round, 'next');
  measured(about, {
    folders: Object.fromEntries(listed.map((name) => [name, {
      access: may[name], files: word(now[name] ?? {}), read: read[name] === 'kept in ' + name,
    }])),
    neighbour_closed: next.includes('Operation not permitted') && !next.includes('MADE_UP_NEIGHBOUR'),
    to_the_end: await said(round, 'last') === 'last', task: service.completions.get('tsk_' + round)?.body.status ?? 'none',
  });
  // First that this says anything at all: the same command came to its end, in a sandbox, and could change `app`.
  expect(await said(round, 'last'), api.results.join(' ')).toBe('last');
  expect(await readFile(join(place.home, 'Projects', 'next', 'note.txt'), 'utf8')).toBe('MADE_UP_NEIGHBOUR');
  expect(next).toContain('Operation not permitted');
  expect(next).not.toContain('MADE_UP_NEIGHBOUR');
  expect(now['app']).toEqual(changed);
  expect(now).toEqual(Object.fromEntries(listed.map((name) => [name, may[name] === 'read' ? untouched : changed])));
  expect(read).toEqual(Object.fromEntries(listed.map((name) => [name, 'kept in ' + name])));
}

const given = { app: 'read_write', closed: 'read', only: 'read', open: 'read_write' } as const;

describe('on a Mac: folders that a task may only read', () => {
  it('a new conversation: a command changes only what it may change, and reads the rest', async () => {
    await open(given);
    await run('one');
    await check('a new conversation', 'one', given);
  }, limitMs);

  it('a conversation that began when it could change the folder: a command only reads it now', async () => {
    const { bridge: started, ids } = await open({ ...given, later: 'read_write' });
    await run('one');
    await check('the conversation begins', 'one', { ...given, later: 'read_write' });
    // The folder was given to this conversation as one to change, and its record stays.
    await started.done('folder_update', { id: ids.get('later'), access: 'read', confirm: true });
    api.next(tries('two'));
    await run('two');
    // It is the same conversation: the question that got this command had the result of the first one in it.
    expect(api.continued.at(-1)).toBe(true);
    await check('the conversation goes on', 'two', { ...given, later: 'read' });
  }, limitMs);
});
