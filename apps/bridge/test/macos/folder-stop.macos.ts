// A folder that is revoked while programs of a task still use it: the real Bridge command, the real Claude Code that the
// SDK brings, its real sandbox and the real ps. The service, the model's answers and every file are made up. What the
// programs do is read from outside the sandbox. Each test prints one line that begins with `measured`.
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService, type FakeService } from '../../../bridge-mock/test/fake-service.ts';
import { scopePaths } from '../../src/local-scope.ts';
import type { RunningKept } from '../../src/use-files.ts';
import { alive, bridgeToken, newPlace, removePlace, runBridge, shellProgram, until, type Place } from '../bridge-place.ts';
import { startFakeApi, type FakeApi } from './fake-api.ts';

const execute = promisify(execFile);
const localKey = 'lk_' + '1'.repeat(32);
const limitMs = 240_000;
/** The first start of Claude Code on a machine takes a while. */
const startMs = 90_000;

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
let claudeVersion = '';
let place: Place;
let service: FakeService;
let api: FakeApi | undefined;
let bridges: ReturnType<typeof runBridge>[] = [];
let folder = '';

beforeAll(async () => {
  expect(process.platform).toBe('darwin');
  expect(SandboxManager.isSupportedPlatform()).toBe(true);
  // The program that comes with the SDK, in the package next to it.
  const sdk = await realpath(join(import.meta.dirname, '..', '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'));
  claudeProgram = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-darwin-${process.arch}/claude`);
  claudeVersion = (await execute(claudeProgram, ['--version'], { timeout: startMs })).stdout.trim();
  const { stdout: system } = await execute('/usr/bin/sw_vers', ['-productVersion']);
  const { stdout: protection } = await execute('/usr/bin/csrutil', ['status']);
  console.log(`measured with Claude Code ${claudeVersion}, macOS ${system.trim()} on ${process.arch}. ${protection.trim()}`);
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

/** What the Bridge has noted about each Claude Code: after a look, also the programs. */
async function noted(): Promise<RunningKept['claudes']> {
  const at = join(scopePaths({ key: localKey }, { dataRoot: join(place.home, '.brain-ripple') }).root, 'running');
  const names = (await readdir(at).catch(() => [])).filter((name) => name.endsWith('.json'));
  const files = await Promise.all(names.map((name) => readFile(join(at, name), 'utf8').catch(() => '')));
  return files.filter(Boolean).flatMap((file) => (JSON.parse(file) as RunningKept).claudes);
}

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
  // The Bridge gives Claude Code few variables, so the address comes from here. exec: its number stays the same.
  await shellProgram(place, 'claude', `if [ "$1" = auth ]; then
  echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}'
  exit 0
fi
export ANTHROPIC_BASE_URL='${model.url}' ANTHROPIC_API_KEY=made-up CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ENABLE_TOOL_SEARCH=false
exec '${claudeProgram}' "$@"`);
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
const measured = (about: string, what: object) => { console.log(`measured: ${about}: ${JSON.stringify(what)}`); };

describe.each([
  ['Claude Code still runs', false], ['Claude Code has ended', true],
] as const)('on a Mac: a folder is revoked after the last answer, and %s', (state, ends) => {
  it.each([
    ['the program of a command', '', ['first']],
    ['one that starts later in the same group', 'beside', ['first', 'second']],
    ['one that starts later with another below it', 'below', ['first', 'second', 'third']],
  ] as const)(`${state}: %s ends`, async (about, later, names) => {
    const { bridge, id, first, claude, group, ownGroup } = await start(later);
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
      measured(`${state}, ${about}`, { own_group: ownGroup, group_noted: groupNoted, revoked: 'not tried' });
      throw new Error('This case needs a group that the Bridge has noted.');
    }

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
