// A folder that is revoked or narrowed while tasks use it: the real command, the real SDK, a fake Claude Code, the real ps.
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService, type FakeService } from '../../bridge-mock/test/fake-service.ts';
import { projectFolderName, scopePaths, sessionStore } from '../src/local-scope.ts';
import {
  alive, bridgeToken, claudeAnswers, claudeOf, claudeThat, newPlace, pidsOf, program, removePlace, runBridge, until,
  type FakeClaude, type Place,
} from './bridge-place.ts';

const localKey = 'lk_' + '1'.repeat(32);
const limitMs = 90_000;
/** A fake Claude Code that works and never answers. It ends this long after its input does, also when SIGTERM comes. */
const busy = (endMs: number): FakeClaude => ({
  start: "process.on('SIGTERM', () => undefined);", turn: '', end: `setTimeout(() => process.exit(0), ${String(endMs)});`,
});
const command = "await tool('Bash', { command: 'make' });";
/** A program in a group of its own: it stays when Claude Code ends. */
const background = "childOf('ignore', { detached: true });";

let place: Place;
let service: FakeService;
let bridge: ReturnType<typeof runBridge> | undefined;
let folder = '';

beforeEach(async () => {
  place = await newPlace();
  folder = join(place.home, 'Projects', 'app');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'notes.md'), 'x');
  service = await startFakeService(bridgeToken);
  service.registered.localKey = localKey;
  service.outcomes.action = 'allowed';
});
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  await service.close();
  await removePlace(place);
});

const roots = () => ({
  dataRoot: join(place.home, '.brain-ripple'), workRoot: join(place.temp, 'brain-ripple-conversations'), projectsRoot: join(place.home, '.claude', 'projects'),
});
const there = (path: string) => stat(path).then(() => true, () => false);

/** The Bridge with this Claude Code, once it knows whose folders these are, and `folder` on their list. */
async function start(claude: FakeClaude | string, given: Record<string, unknown> = {}) {
  await program(place, 'claude', typeof claude === 'string' ? claude : claudeThat(place, claude));
  const started = runBridge(place, service.url, ['--desktop-status']);
  bridge = started;
  await until('the first heartbeat', async () => (await started.ask('folders_list')).ok);
  const { id } = await started.done('folder_add', { path: folder, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal', ...given }) as { id: string };
  return { ...started, id };
}

/** A task on this computer, with the person's folders. The fake Claude Code knows it by its name. */
function work(name: string, agent: 'staff' | 'personal' = 'staff') {
  service.push({ task_id: 'tsk_' + name, prompt: 'work-' + name, action_level: 'A3', local: true, local_key: localKey, local_agent: agent, conversation_id: 'msg_' + name });
}
const finished = (name: string) => until('the report of ' + name, () => service.completions.has('tsk_' + name));
const statusOf = (name: string) => service.completions.get('tsk_' + name)?.body.status;
/** The numbers the fake programs wrote so far, in that order: one each time a program got ready. Those that ended are in it too. */
async function running(count: number) {
  await until(String(count) + ' programs', async () => (await pidsOf(place)).length >= count);
  return pidsOf(place);
}

describe('a folder that a running task uses', () => {
  it('is revoked only with confirm, and the answer comes when its Claude Code has ended', async () => {
    const { ask, id } = await start(busy(3500));
    work('one');
    const claude = await claudeOf(place, 'one');
    expect(await ask('folder_revoke', { id })).toMatchObject({ ok: false, error: 'in_use' });
    expect(alive(claude)).toBe(true);
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true, output: { revoked: 1, stopped_task_ids: ['tsk_one'] } });
    expect(alive(claude)).toBe(false);
  }, limitMs);

  it('other commands are answered while a revoke waits for that end', async () => {
    const { ask, done, id } = await start(busy(3500));
    work('one');
    const claude = await claudeOf(place, 'one');
    const revoked = ask('folder_revoke', { id, confirm: true });
    expect(await done('folders_list')).toMatchObject({ items: [], stopping: [{ id, change: 'revoked' }] });
    expect(alive(claude)).toBe(true);
    expect(await revoked).toMatchObject({ ok: true });
  }, limitMs);

  it('made read only: a task that may write there ends, one that may only read goes on', async () => {
    const { ask, done, id } = await start(busy(300), { access: 'read' });
    work('reads');
    const reads = await claudeOf(place, 'reads');
    await done('folder_update', { id, access: 'read_write' });
    work('writes');
    const writes = await claudeOf(place, 'writes');
    expect(await ask('folder_update', { id, access: 'read' })).toMatchObject({ ok: false, error: 'in_use' });
    expect(await ask('folder_update', { id, access: 'read', confirm: true })).toMatchObject({ ok: true, output: { access: 'read' } });
    expect(alive(writes)).toBe(false);
    expect(alive(reads)).toBe(true);
  }, limitMs);

  it('made staff only: the task of a personal Agent ends, the one of the staff Agent goes on', async () => {
    const { ask, id } = await start(busy(300), { access: 'read' });
    work('personal', 'personal');
    const personal = await claudeOf(place, 'personal');
    work('staff');
    const staff = await claudeOf(place, 'staff');
    expect(await ask('folder_update', { id, agents: 'staff' })).toMatchObject({ ok: false, error: 'in_use' });
    expect(await ask('folder_update', { id, agents: 'staff', confirm: true })).toMatchObject({ ok: true, output: { agents: 'staff' } });
    expect(alive(personal)).toBe(false);
    expect(alive(staff)).toBe(true);
  }, limitMs);

  it('a Claude Code that was started again after a stored session was gone ends too', async () => {
    const paths = scopePaths({ key: localKey }, roots());
    await mkdir(paths.cwd, { recursive: true });
    const transcripts = join(roots().projectsRoot, projectFolderName(await realpath(paths.cwd)));
    await mkdir(transcripts, { recursive: true });
    await writeFile(join(transcripts, 'ses_pruned.jsonl'), '{}');
    await sessionStore(paths.sessions).set('msg_one', 'ses_pruned');
    const { ask, id } = await start({ ...busy(3500), start: `process.on('SIGTERM', () => undefined);
      if (args.join(' ').includes('ses_pruned')) process.stderr.write('No conversation found with session ID: ses_pruned\\n', () => process.exit(1));` });
    work('one');
    const [first = 0, second = 0] = await running(2);
    await until('its first message', async () => await claudeOf(place, 'one') === second);
    expect(alive(first)).toBe(false);
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true });
    expect(alive(second)).toBe(false);
  }, limitMs);
});

describe('what the commands of a stopped task started', () => {
  it('a program in a group of its own ends too, although Claude Code ended first', async () => {
    const { ask, id } = await start({ turn: command + background, end: 'setTimeout(() => process.exit(0), 1000);' });
    work('one');
    const [, child = 0] = await running(2);
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true });
    expect(alive(child)).toBe(false);
  }, limitMs);

  it('a program in the group of the Bridge ends alone: the Bridge and another task go on', async () => {
    const { ask, done, id } = await start({ turn: "if (task === 'one') childOf('ignore');", end: 'setTimeout(() => process.exit(0), 1000);' });
    // Not on this computer's folders.
    service.push({ task_id: 'tsk_other', prompt: 'work-other' });
    const other = await claudeOf(place, 'other');
    work('one');
    const child = (await running(3)).at(-1) ?? 0;
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true });
    expect(alive(child)).toBe(false);
    expect(alive(other)).toBe(true);
    expect(await done('folders_list')).toEqual({ items: [] });
  }, limitMs);

  it('one that starts after the task was told to stop ends too', async () => {
    const { ask, id } = await start({ turn: command + 'ready();', end: `setTimeout(() => { ${background} setTimeout(() => process.exit(0), 1000); }, 600);` });
    work('one');
    // The second `ready` comes after the answer to the command.
    await running(2);
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true });
    const child = (await running(3)).at(-1) ?? 0;
    expect(alive(child)).toBe(false);
  }, limitMs);
});

describe('a task that ended by itself', () => {
  // The answer comes a moment after the program, and Claude Code takes more than a second to end.
  const leaves: FakeClaude = { turn: command + background + "setTimeout(() => { result('好'); }, 500);", end: 'setTimeout(() => process.exit(0), 1200);' };

  it('a program that it left behind still counts as use, and ends before the revoke is answered', async () => {
    const { ask, id } = await start(leaves);
    work('one');
    const [claude = 0, child = 0] = await running(2);
    await finished('one');
    expect(statusOf('one')).toBe('succeeded');
    await until('the end of Claude Code', () => !alive(claude));
    expect(alive(child)).toBe(true);
    expect(await ask('folder_revoke', { id })).toMatchObject({ ok: false, error: 'in_use' });
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true, output: { stopped_task_ids: ['tsk_one'] } });
    expect(alive(child)).toBe(false);
  }, limitMs);

  it('one that ended since no longer counts: the revoke asks nothing', async () => {
    const { ask, id } = await start(leaves);
    work('one');
    const [claude = 0, child = 0] = await running(2);
    await finished('one');
    await until('the end of Claude Code', () => !alive(claude));
    process.kill(child, 'SIGKILL');
    await until('the end of the program', () => !alive(child));
    expect(await ask('folder_revoke', { id })).toMatchObject({ ok: true, output: { revoked: 1, stopped_task_ids: [] } });
  }, limitMs);

  it('a program that came without any command counts as well', async () => {
    const { ask, id } = await start({ start: background, turn: "setTimeout(() => { result('好'); }, 500);" });
    work('one');
    const child = (await running(2)).at(-1) ?? 0;
    await finished('one');
    expect(await ask('folder_revoke', { id })).toMatchObject({ ok: false, error: 'in_use' });
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: true });
    expect(alive(child)).toBe(false);
  }, limitMs);

  it('Claude Code broke off after a command: nobody knows what is left, so the answer is not that all has ended', async () => {
    const { ask, done, id } = await start({ turn: command + background + 'process.exit(1);' });
    work('one');
    await finished('one');
    expect(statusOf('one')).toBe('failed');
    expect(await ask('folder_revoke', { id, confirm: true })).toMatchObject({ ok: false, error: 'still_stopping' });
    // The folder is closed all the same.
    expect(await done('folders_list')).toMatchObject({ items: [], stopping: [{ id, change: 'revoked', restart_needed: true }] });
  }, limitMs);

  it('Claude Code broke off after it only read a file: nothing can be left', async () => {
    const { ask, id } = await start({ turn: `if (await tool('Read', { file_path: ${JSON.stringify(join(folder, 'notes.md'))} }) === 'allow') process.exit(1); result('好');` });
    work('one');
    await finished('one');
    expect(statusOf('one')).toBe('failed');
    expect(await ask('folder_revoke', { id })).toMatchObject({ ok: true, output: { stopped_task_ids: [] } });
  }, limitMs);

  it('it counts as ended although its report cannot be sent', async () => {
    service.fault = path => path.endsWith('/complete') ? 500 : undefined;
    const { ask, id } = await start({});
    work('one');
    await until('a report that was refused', () => service.answers.some(({ path, status }) => path.endsWith('/complete') && status === 500));
    expect(await ask('folder_revoke', { id })).toMatchObject({ ok: true, output: { stopped_task_ids: [] } });
  }, limitMs);
});

describe('the Bridge itself ends', () => {
  /** A program that a finished task left behind. When it is asked to end, it writes down whether the person's data is still there. */
  const notes = () => {
    const data = scopePaths({ key: localKey }, roots()).root;
    const child = `process.on('SIGTERM', () => { const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(join(place.dir, 'told'))}, String(fs.existsSync(${JSON.stringify(data)}))); });
      setInterval(() => undefined, 1000); require('node:fs').appendFileSync(${JSON.stringify(place.pids)}, process.pid + '\\n');`;
    return `spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore', detached: true });`;
  };
  const leaves = (): FakeClaude => ({ turn: command + notes() + "setTimeout(() => { result('好'); }, 500);" });

  it('its owner left the workspace: what a task left behind is told to end before their data is deleted', async () => {
    const { ended } = await start(leaves());
    work('one');
    const child = (await running(2)).at(-1) ?? 0;
    await finished('one');
    service.faultBody = { error: { code: 'BRIDGE_NOT_MEMBER', message: '你已不是這個工作空間的成員。', retryable: false }, local_key: localKey };
    service.fault = () => 401;
    expect((await ended).code).toBe(3);
    expect(await readFile(join(place.dir, 'told'), 'utf8').catch(() => 'not told')).toBe('true');
    expect(alive(child)).toBe(false);
    expect(await there(scopePaths({ key: localKey }, roots()).root)).toBe(false);
  }, limitMs);

  it('the App closes: what a task left behind, and nobody asked to stop, is left alone', async () => {
    const { child: theBridge, ended } = await start(leaves());
    work('one');
    const child = (await running(2)).at(-1) ?? 0;
    await finished('one');
    theBridge.kill('SIGTERM');
    expect((await ended).code).toBe(0);
    expect(await there(join(place.dir, 'told'))).toBe(false);
    expect(alive(child)).toBe(true);
  }, limitMs);
});

it('what Claude Code wrote to stderr is neither in the output of the Bridge nor in the report', async () => {
  const { child, ended } = await start(claudeAnswers + "process.stderr.write('ONLY-FOR-THE-ERROR\\n', () => process.exit(1));");
  work('one');
  await finished('one');
  child.kill('SIGTERM');
  const { log } = await ended;
  // The run did fail because of that program.
  expect(statusOf('one')).toBe('failed');
  expect(log).toContain('tsk_one: claude failed');
  expect(log).not.toContain('ONLY-FOR-THE-ERROR');
  expect(JSON.stringify([service.completions.get('tsk_one'), service.events.get('tsk_one')])).not.toContain('ONLY-FOR-THE-ERROR');
}, limitMs);
