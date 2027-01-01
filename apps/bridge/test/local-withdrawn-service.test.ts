// The person may no longer work on this computer, or the service rejects the pairing, while local tasks run: the real
// command, a service, the real SDK, a fake Claude Code, the real ps, and the lines that the App reads. What only the
// Bridge itself can show is in local-withdrawn.test.ts.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startFakeService, type FakeService } from '../../bridge-mock/test/fake-service.ts';
import { withdrawnText } from '../src/local-rights.ts';
import { newUseId } from '../src/use-files.ts';
import {
  alive, bridgeToken, claudeOf, claudeThat, newPlace, pidsOf, program, removePlace, runBridge, until, type FakeClaude, type Place,
} from './bridge-place.ts';

const localKey = 'lk_' + '1'.repeat(32);
const limitMs = 90_000;
const heartbeat = '/api/bridge/heartbeat';
const claim = '/api/bridge/claim';
const command = "await tool('Bash', { command: 'make' });";
/** A program in a group of its own: it stays when Claude Code ends. */
const background = "childOf('ignore', { detached: true });";

interface Status { running?: number; unfinished?: boolean; pairing_rejected?: boolean }

let place: Place;
let service: FakeService;
let bridge: ReturnType<typeof runBridge> | undefined;

beforeEach(async () => {
  place = await newPlace();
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

/** A fake Claude Code that answers as soon as the test lets its task. */
const waits = (): FakeClaude => ({
  turn: `const look = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(join(place.dir, 'go-'))} + task)) return;
    clearInterval(look);
    result('好');
  }, 50);`,
});
const letGo = (name: string) => writeFile(join(place.dir, 'go-' + name), '');
/** Answers by itself, and leaves a program behind. */
const leaves = command + background + "setTimeout(() => { result('好'); }, 500);";

/** The Bridge, and what it has told the App so far. */
async function start(claude: FakeClaude, said: Status[] = []) {
  await program(place, 'claude', claudeThat(place, claude));
  const started = runBridge(place, service.url, ['--desktop-status']);
  bridge = started;
  let rest = '';
  started.child.stdout.on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('BRIDGE_STATUS ')) said.push(JSON.parse(line.slice('BRIDGE_STATUS '.length)) as Status);
  });
  return { ...started, said };
}

/** Like start, once the service has said that the person may work here, and with one authorized folder. */
async function ready(claude: FakeClaude) {
  const started = await start(claude);
  await until('the first heartbeat', async () => (await started.ask('folders_list')).ok);
  const path = join(place.home, 'Projects', 'app');
  await mkdir(path, { recursive: true });
  const { id } = await started.done('folder_add', { path, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal' }) as { id: string };
  return { ...started, id };
}

function work(name: string) {
  service.push({
    task_id: 'tsk_' + name, prompt: 'work-' + name, action_level: 'A3', local: true, local_key: localKey, local_agent: 'staff',
    conversation_id: 'msg_' + name,
  });
}
const report = async (name: string) => {
  await until('the report of ' + name, () => service.completions.has('tsk_' + name));
  return service.completions.get('tsk_' + name)?.body;
};
/** Whether this program ends in time: a wrong answer, and not a test that waits for ever, when it does not. */
const ends = (pid: number) => until('its end', () => !alive(pid)).then(() => true, () => false);
const answered = (path: string) => service.answers.filter(answer => answer.path === path).length;

describe('a heartbeat that says nothing about the person', () => {
  it.each<[string, number | 'drop', unknown?]>([
    ['the service is busy (503)', 503],
    ['the connection breaks', 'drop'],
    ['a page in place of the answer', 200, '<!doctype html><title>Sign in</title>'],
    ['an answer without what it has to hold', 200, {}],
    ['400', 400],
    ['403', 403],
    ['404', 404],
  ])('%s: the task goes on to its end, and the folder stays', async (_, status, body) => {
    const { done, said, id } = await ready(waits());
    work('one');
    const claude = await claudeOf(place, 'one');
    service.faultBody = body ?? null;
    service.fault = path => path === heartbeat ? status : undefined;
    const before = answered(heartbeat);
    await until('two heartbeats after that', () => answered(heartbeat) >= before + 2);
    expect(alive(claude)).toBe(true);
    expect(await done('folders_list')).toMatchObject({ items: [{ id }] });
    await letGo('one');
    expect(await report('one')).toMatchObject({ status: 'succeeded' });
    expect(said.some(line => line.pairing_rejected === true)).toBe(false);
  }, limitMs);
});

describe('a heartbeat without the key', () => {
  it('is enough once: the task is stopped and says why, although no later heartbeat is answered', async () => {
    const { said } = await ready(waits());
    work('one');
    const claude = await claudeOf(place, 'one');
    delete service.registered.localKey;
    const before = service.heartbeats.length;
    service.fault = path => path === heartbeat && service.heartbeats.length > before ? 503 : undefined;
    expect(await ends(claude)).toBe(true);
    expect(await report('one')).toMatchObject({ status: 'stopped', text: withdrawnText });
    expect(service.heartbeats).toHaveLength(before + 1);
    await expect.poll(() => said.at(-1), { timeout: 20_000 }).toEqual({ running: 0, unfinished: false });
  }, limitMs);

  it('stops the local task only: one that does not work on this computer goes on to its end', async () => {
    await ready(waits());
    service.push({ task_id: 'tsk_other', prompt: 'work-other' });
    const other = await claudeOf(place, 'other');
    work('one');
    const claude = await claudeOf(place, 'one');
    delete service.registered.localKey;
    expect(await ends(claude)).toBe(true);
    expect(await report('one')).toMatchObject({ status: 'stopped' });
    expect(alive(other)).toBe(true);
    await letGo('other');
    expect(await report('other')).toMatchObject({ status: 'succeeded' });
  }, limitMs);
});

describe('the service rejects the pairing (401)', () => {
  it.each([['a heartbeat', heartbeat], ['the wait for tasks', claim]])('%s hears it first: every local task ends, also what a finished one left', async (_, first) => {
    const { ended, said } = await ready({ turn: `if (task === 'done') { ${leaves} }`, end: 'setTimeout(() => process.exit(0), 1200);' });
    work('done');
    expect(await report('done')).toMatchObject({ status: 'succeeded' });
    await until('what it left', async () => (await pidsOf(place)).length >= 2);
    const [, left = 0] = await pidsOf(place);
    work('one');
    const claude = await claudeOf(place, 'one');
    expect([alive(left), alive(claude)]).toEqual([true, true]);
    service.fault = path => path === first ? 401 : undefined;
    expect((await ended).code).toBe(1);
    expect([alive(left), alive(claude)]).toEqual([false, false]);
    expect(said.at(-1)).toEqual({ running: 0, unfinished: false, pairing_rejected: true });
  }, limitMs);

  it('what cannot be seen to end is told, and the next Bridge says it before anything else', async () => {
    // Claude Code breaks off after a command, so nobody can tell what is left.
    const broken: FakeClaude = { turn: command + background + 'process.exit(1);' };
    const { ended, said } = await ready(broken);
    work('one');
    expect(await report('one')).toMatchObject({ status: 'failed' });
    service.fault = () => 401;
    expect((await ended).code).toBe(1);
    expect(said.at(-1)).toEqual({ running: 0, unfinished: true, pairing_rejected: true });
    const next = await start(broken);
    expect((await next.ended).code).toBe(1);
    expect(next.said.find(line => line.unfinished !== undefined)).toMatchObject({ unfinished: true });
    expect(next.said.at(-1)).toEqual({ running: 0, unfinished: true, pairing_rejected: true });
  }, limitMs);

  it('no local task ever ran here: nothing is unfinished', async () => {
    service.fault = () => 401;
    const { ended, said } = await start({});
    expect((await ended).code).toBe(1);
    expect(said.at(-1)).toEqual({ running: 0, unfinished: false, pairing_rejected: true });
  }, limitMs);
});

describe('what the App is told', () => {
  it.each([['heartbeat', heartbeat], ['wait for tasks', claim]])('whether a task may still run comes before the first %s', async (_, first) => {
    // Files of an earlier start of the computer, which have to be read and deleted first: without waiting for that, the
    // Bridge would ask the service long before.
    const old = join(place.home, '.brain-ripple', 'scopes', 'a'.repeat(32), 'running');
    await mkdir(old, { recursive: true });
    const boot = randomUUID();
    for (let index = 0; index < 3000; index += 1) await writeFile(join(old, `${boot}.${newUseId()}.json`), '{}');
    let told: boolean | undefined;
    const said: Status[] = [];
    service.fault = path => {
      if (path === first) told ??= said.some(line => line.unfinished !== undefined);
      return undefined;
    };
    await start({}, said);
    await until('the first one', () => told !== undefined);
    expect(told).toBe(true);
  }, limitMs);

  it('a Bridge that was killed, and then a service that does not answer: nobody says that the pairing was rejected', async () => {
    // The second `ready` comes after the answer to the command: what that started may still run.
    const first = await ready({ turn: command + 'ready();' });
    work('one');
    await until('its command', async () => (await pidsOf(place)).length >= 2);
    await first.close();
    service.fault = () => 503;
    const before = answered(heartbeat);
    const { said, child } = await start(waits());
    await until('two heartbeats', () => answered(heartbeat) >= before + 2);
    expect(said.find(line => line.unfinished !== undefined)).toMatchObject({ unfinished: true });
    expect(said.some(line => line.pairing_rejected !== undefined)).toBe(false);
    expect(child.exitCode).toBeNull();
  }, limitMs);

  it('that the service took the pairing, with the first heartbeat it answers and not before', async () => {
    service.fault = () => 503;
    const { said } = await start({});
    await until('two heartbeats', () => answered(heartbeat) >= 2);
    expect(said.some(line => line.pairing_rejected !== undefined)).toBe(false);
    service.fault = null;
    await expect.poll(() => said.filter(line => line.pairing_rejected !== undefined), { timeout: 20_000 })
      .toEqual([{ running: 0, unfinished: false, pairing_rejected: false }]);
  }, limitMs);
});
