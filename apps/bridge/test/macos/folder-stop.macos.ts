// A folder that is revoked while programs of a task still use it, and a person who is no longer a member while they still
// run: the real Bridge command, the real Claude Code that the SDK brings, its real sandbox and the real ps. The service, the model's answers and every file are made up. What the
// programs do is read from outside the sandbox. Each test prints one line that begins with `measured`.
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService, type FakeService } from '../../../bridge-mock/test/fake-service.ts';
import { projectFolderName } from '../../src/local-scope.ts';
import { alive, bridgeToken, newPlace, removePlace, runBridge, until, type Place } from '../bridge-place.ts';
import { startFakeApi, type FakeApi } from './fake-api.ts';
import { execute, limitMs, localKey, measured, notedIn, pathsIn, realClaude, startMs, useClaude } from './real-claude.ts';

// $1: the folder. $2: the name of this program. $3: what it starts once the file `go` is there.
// It ignores SIGTERM, and ends by itself after some minutes if nobody ends it.
const workScript = `trap '' TERM
cd "$1" || exit 1
if [ "$2" = first ]; then
  cat ../next/note.txt > next.txt 2>&1
  echo changed > change.txt
  echo made > made.txt
  mv rename.txt renamed.txt
  rm remove.txt
  ln -s keep.txt link.txt
  echo last > last.txt
fi
count=0
echo $$ > "$2.pid"
while [ $count -lt 2400 ]; do
  count=$((count + 1))
  echo $count > "$2.wrote"
  cat given.txt > "$2.tmp" && mv -f "$2.tmp" "$2.read"
  if [ -f go ] && [ -n "$3" ]; then
    case "$3" in
      beside) (sh work.sh "$1" second &) ;;
      below) set -m; sh work.sh "$1" second lowest & set +m ;;
      lowest) set -m; sh work.sh "$1" third & set +m ;;
    esac
    set -- "$1" "$2"
  fi
  sleep 0.1
done
`;

let claudeProgram = '';
let place: Place;
let service: FakeService;
let api: FakeApi | undefined;
let bridges: ReturnType<typeof runBridge>[] = [];
let folder = '';

beforeAll(async () => {
  expect(process.platform).toBe('darwin');
  expect(SandboxManager.isSupportedPlatform()).toBe(true);
  claudeProgram = await realClaude();
}, limitMs);

beforeEach(async () => {
  bridges = [];
  api = undefined;
  place = await newPlace();
  folder = join(place.home, 'Projects', 'app');
  await mkdir(folder, { recursive: true });
  await mkdir(join(place.home, 'Projects', 'next'));
  await writeFile(join(place.home, 'Projects', 'next', 'note.txt'), 'MADE_UP_NEIGHBOUR');
  for (const name of ['change', 'rename', 'remove', 'keep', 'given']) await writeFile(join(folder, name + '.txt'), 'before');
  await writeFile(join(folder, 'work.sh'), workScript);
  service = await startFakeService(bridgeToken);
  service.registered.localKey = localKey;
  service.outcomes.action = 'allowed';
});
afterEach(async () => {
  for (const bridge of bridges) await bridge.close();
  await api?.close();
  await service.close();
  // The programs cannot write the list of this place from the sandbox.
  const left = [...await Promise.all(['first', 'second', 'third'].map(numberOf)), ...(await noted()).map((claude) => claude.pid ?? 0)];
  await writeFile(place.pids, left.filter((pid) => pid > 0).join('\n') + '\n');
  await removePlace(place);
});

const text = (name: string) => readFile(join(folder, name), 'utf8').then((found) => found.trim(), () => '');
/** 0 until this program is ready. */
const numberOf = async (name: string) => Number(await text(name + '.pid'));

const noted = () => notedIn(place);

/** The parent and the group of a program that runs. */
async function rowOf(pid: number) {
  const { stdout } = await execute('/bin/ps', ['-o', 'ppid=,pgid=', '-p', String(pid)]);
  const [parent = 0, group = 0] = stdout.trim().split(/\s+/).map(Number);
  return { parent, group };
}

function newBridge() {
  const bridge = runBridge(place, service.url, ['--desktop-status']);
  bridges.push(bridge);
  return bridge;
}
const ready = (bridge: ReturnType<typeof runBridge>) => until('the first heartbeat', async () => (await bridge.ask('folders_list')).ok, startMs);

/** A task whose command runs in the background and has started its first program, in a sandbox that was seen to work. */
async function start(later: '' | 'beside' | 'below' = '') {
  const model = await startFakeApi({ command: `sh '${folder}/work.sh' '${folder}' first ${later}`.trim(), run_in_background: true });
  api = model;
  await useClaude(place, claudeProgram, model.url);
  const bridge = newBridge();
  await ready(bridge);
  const { id } = await bridge.done('folder_add', {
    path: folder, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal',
  }) as { id: string };
  service.push({ task_id: 'tsk_one', prompt: 'Run it.', action_level: 'A3', local: true, local_key: localKey, local_agent: 'staff', conversation_id: 'msg_one' });
  await until('the first program', async () => await numberOf('first') > 0, startMs).catch((problem: unknown) => {
    throw new Error(`${String(problem)}. The command gave: ${model.results.join(' ') || 'nothing'}`);
  });
  await sandboxWorked();
  const first = await numberOf('first');
  const claude = (await noted()).at(-1)?.pid ?? 0;
  expect(alive(claude)).toBe(true);
  const { group } = await rowOf(first);
  return { bridge, id, first, claude, group, ownGroup: group !== (await rowOf(claude)).group };
}

/** All of it by the same command, and read from here: the file next to the folder is closed, and the folder is open. */
async function sandboxWorked() {
  expect(await text('last.txt')).toBe('last');
  expect(await readFile(join(place.home, 'Projects', 'next', 'note.txt'), 'utf8')).toBe('MADE_UP_NEIGHBOUR');
  expect(await text('next.txt')).toContain('Operation not permitted');
  expect(await text('next.txt')).not.toContain('MADE_UP_NEIGHBOUR');
  expect([await text('change.txt'), await text('made.txt'), await text('renamed.txt'), await text('link.txt')]).toEqual(['changed', 'made', 'before', 'before']);
  const names = await readdir(folder);
  expect(names).not.toContain('rename.txt');
  expect(names).not.toContain('remove.txt');
}

/** What the programs still do, from outside: a new text in the file they read, and what they wrote a second later. */
async function stillDo(names: readonly string[]) {
  const before = await Promise.all(names.map((name) => text(name + '.wrote')));
  const given = 'given ' + String(performance.now());
  await writeFile(join(folder, 'given.txt'), given);
  await sleep(1000);
  const programs = await Promise.all(names.map(numberOf));
  return {
    running: names.filter((_, index) => alive(programs[index] ?? 0)),
    writing: (await Promise.all(names.map(async (name, index) => await text(name + '.wrote') !== before[index] ? [name] : []))).flat(),
    reading: (await Promise.all(names.map(async (name) => await text(name + '.read') === given ? [name] : []))).flat(),
  };
}
const nothing = { running: [], writing: [], reading: [] };

/** The last answer has come, and the look that follows it has found the first program. */
async function lastAnswer(first: number) {
  const before = (await noted()).some((claude) => claude.programs.some((program) => program.pid === first));
  api?.finish();
  const at = performance.now();
  await until('the look after the last answer', async () => (await noted()).some((claude) => claude.programs.some((program) => program.pid === first)));
  return { at, before };
}

/** Claude Code ends at once, and so it does not end its own command. The task is over then. */
async function endClaude(claude: number) {
  process.kill(claude, 'SIGKILL');
  await until('the end of Claude Code', () => !alive(claude));
  await until('the report of the task', () => service.completions.has('tsk_one'));
}

async function revoke(bridge: ReturnType<typeof runBridge>, id: string) {
  const asked = await bridge.ask('folder_revoke', { id });
  const confirmed = await bridge.ask('folder_revoke', { id, confirm: true });
  return { asked: asked.ok ? 'done' : asked.error, confirmed: confirmed.ok ? 'done' : confirmed.error };
}

const kinds = [
  ['the program of a command', '', ['first']],
  ['one that starts later in the same group', 'beside', ['first', 'second']],
  ['one that starts later with another below it', 'below', ['first', 'second', 'third']],
] as const;

/** After the last answer, and when `ends` after the end of Claude Code: these programs run, each one started as named. */
async function leftBehind(about: string, later: '' | 'beside' | 'below', names: readonly string[], ends: boolean, notTried: object) {
  const started = await start(later);
  const { first, claude, group, ownGroup } = started;
  const look = await lastAnswer(first);
  if (ends) await endClaude(claude);
  await writeFile(join(folder, 'go'), '');
  const last = names.at(-1) ?? 'first';
  await until('the program that starts later', async () => await numberOf(last) > 0);
  // As meant: beside, its parent is gone and the group is the same; below, each one is in a group of its own.
  if (later === 'beside') expect(await rowOf(await numberOf('second'))).toEqual({ parent: 1, group });
  if (later === 'below') {
    expect(await rowOf(await numberOf('second'))).toEqual({ parent: first, group: await numberOf('second') });
    expect(await rowOf(await numberOf('third'))).toEqual({ parent: await numberOf('second'), group: await numberOf('third') });
  }
  const groupNoted = (await noted()).some((each) => each.groups.includes(group));
  for (const name of names) expect(alive(await numberOf(name))).toBe(true);
  const claudeAlive = alive(claude);
  if (later === 'beside' && !(ownGroup && groupNoted)) {
    measured(about, { own_group: ownGroup, group_noted: groupNoted, ...notTried });
    throw new Error('This case needs a group that the Bridge has noted.');
  }
  return { ...started, look, groupNoted, claudeAlive };
}

describe.each([
  ['Claude Code still runs', false], ['Claude Code has ended', true],
] as const)('on a Mac: a folder is revoked after the last answer, and %s', (state, ends) => {
  it.each(kinds)(`${state}: %s ends`, async (about, later, names) => {
    const { bridge, id, ownGroup, look, groupNoted, claudeAlive } = await leftBehind(`${state}, ${about}`, later, names, ends, { revoked: 'not tried' });
    const answers = await revoke(bridge, id);
    const answeredMs = Math.round(performance.now() - look.at);
    const after = await stillDo(names);
    measured(`${state}, ${about}`, {
      claude_alive: claudeAlive, own_group: ownGroup, group_noted: groupNoted, noted_before_last_answer: look.before, ...answers,
      answered_ms_after_last_answer: answeredMs, after, task: service.completions.get('tsk_one')?.body.status ?? 'none',
    });
    // What this case is about: Claude Code as named, and no look at the programs before the last answer.
    expect(claudeAlive).toBe(!ends);
    expect(look.before).toBe(false);
    expect(answers).toEqual({ asked: 'in_use', confirmed: 'done' });
    expect(after).toEqual(nothing);
  }, limitMs);
});

describe('on a Mac: the Bridge itself is ended and starts again', () => {
  /** Only the Bridge: Claude Code is in the same group and gets no signal. */
  async function again(bridge: ReturnType<typeof runBridge>) {
    process.kill(bridge.child.pid ?? 0, 'SIGKILL');
    await bridge.ended;
    const next = newBridge();
    await ready(next);
    return next;
  }

  it('while a command runs: the folder counts as in use, and the list says that a restart is needed', async () => {
    const { bridge, id, claude, ownGroup } = await start();
    const next = await again(bridge);
    const before = { claude: alive(claude), ...await stillDo(['first']) };
    const listed = await next.done('folders_list') as { stopping?: unknown[] };
    const answers = await revoke(next, id);
    const after = await stillDo(['first']);
    const listedAfter = await next.done('folders_list') as { stopping?: unknown[] };
    await sleep(10_000);
    const later = { claude: alive(claude), ...await stillDo(['first']) };
    measured('the Bridge was ended while a command ran', { own_group: ownGroup, before, listed_stopping: listed.stopping ?? [], ...answers,
      after, listed_stopping_after: listedAfter.stopping ?? [], ten_seconds_later: later });
    // What this case is about: the command still ran when the folder was revoked.
    expect(before.running).toEqual(['first']);
    expect(answers).toEqual({ asked: 'in_use', confirmed: 'still_stopping' });
    expect(listedAfter).toMatchObject({ items: [], stopping: [{ id, change: 'revoked', restart_needed: true, not_ended_cleanly: true }] });
  }, limitMs);

  it('after the task: a program that it left ends when the folder is revoked', async () => {
    const { bridge, id, first, claude, ownGroup } = await start();
    await lastAnswer(first);
    await endClaude(claude);
    await until('the look after its end', async () => (await noted()).some((each) => each.whole));
    const next = await again(bridge);
    const before = await stillDo(['first']);
    const answers = await revoke(next, id);
    const after = await stillDo(['first']);
    const listed = await next.done('folders_list') as { stopping?: unknown[] };
    measured('the Bridge was ended after the task', { own_group: ownGroup, before, ...answers, after, listed_stopping_after: listed.stopping ?? [] });
    expect(before).toEqual({ running: ['first'], writing: ['first'], reading: ['first'] });
    expect(answers).toEqual({ asked: 'in_use', confirmed: 'done' });
    expect(after).toEqual(nothing);
    expect(listed.stopping ?? []).toEqual([]);
  }, limitMs);
});

describe('on a Mac: the service says that the person is no longer a member', () => {
  const there = (path: string) => lstat(path).then(() => true, () => false);

  it.each(kinds)('no longer a member: %s ends, and then the data here is deleted', async (about, later, names) => {
    // The task is over and Claude Code has ended: nothing is being stopped when the answer comes.
    const { bridge, ownGroup, groupNoted, claudeAlive } = await leftBehind(`no longer a member, ${about}`, later, names, true, { left: 'not tried' });
    const paths = pathsIn(place);
    const data = {
      records: paths.root, work_folder: paths.cwd,
      conversations: join(place.home, '.claude', 'projects', projectFolderName(await realpath(paths.cwd))),
    };
    const look = async () => Object.fromEntries(await Promise.all(Object.entries(data).map(async ([name, path]) => [name, await there(path)] as const)));
    const all = { records: true, work_folder: true, conversations: true };
    const before = { data: await look(), ...await stillDo(names) };
    const programs = await Promise.all(names.map(numberOf));
    // What this case is about: Claude Code has ended, every program still works, and all of the data is there.
    if (claudeAlive || JSON.stringify(before) !== JSON.stringify({ data: all, running: names, writing: names, reading: names })) {
      measured(`no longer a member, ${about}`, { claude_alive: claudeAlive, before, left: 'not tried' });
      throw new Error('This case needs programs that still work, and all of the data.');
    }

    service.faultBody = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: localKey };
    service.fault = () => 401;
    const at = performance.now();
    const seen = { last_running_ms: 0, first_data_gone_ms: 0, all_data_gone_ms: 0, running_without_data: false };
    const since = () => Math.round(performance.now() - at);
    const watch = async () => {
      // The data first: a program that is seen after that ran without it.
      const kept = Object.values(await look()).filter(Boolean).length;
      const running = programs.some(alive);
      if (kept < 3) seen.first_data_gone_ms ||= since();
      if (kept === 0) seen.all_data_gone_ms ||= since();
      if (running) seen.last_running_ms = since();
      if (running && kept < 3) seen.running_without_data = true;
    };
    const runs = () => bridge.child.exitCode === null && bridge.child.signalCode === null;
    do {
      await watch();
      await sleep(10);
    } while (runs() && since() < 60_000);
    await watch();
    // A Bridge that does not end is written down too, and fails below.
    const { code, log } = runs() ? { code: 'still runs', log: '' } : await bridge.ended;
    const after = { data: await look(), ...await stillDo(names) };
    measured(`no longer a member, ${about}`, {
      claude_alive: claudeAlive, own_group: ownGroup, group_noted: groupNoted, before, ...seen, code, told_the_app: log.includes('"member_left":true'), after,
    });
    expect(after).toEqual({ data: { records: false, work_folder: false, conversations: false }, ...nothing });
    expect(seen.running_without_data).toBe(false);
    expect(seen.last_running_ms).toBeLessThan(seen.first_data_gone_ms);
    expect(code).toBe(3);
    expect(log).toContain('"member_left":true');
  }, limitMs);
});
