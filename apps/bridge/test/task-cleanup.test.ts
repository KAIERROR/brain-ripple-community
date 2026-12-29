import type * as Fs from 'node:fs/promises';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** The one path that cannot be deleted, and how often that was tried. A refusal by file mode would not hold for root. */
const disk = vi.hoisted(() => ({ refused: '', tried: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const remove: typeof real.rm = (path, options) => {
    if (path !== disk.refused) return real.rm(path, options);
    disk.tried += 1;
    return Promise.reject(new Error('refused: ' + disk.refused));
  };
  return { ...real, rm: remove };
});

import { EngineFailure, executeWithEngines } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import { pairingMark } from '../src/folders.ts';
import { scopePaths } from '../src/local-scope.ts';

type Input = Parameters<LocalEngine['run']>[0];
const task: Input['task'] = {
  task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'],
  attachments: [
    { id: 'att_one', name: '報價.pdf', mime_type: 'application/pdf', size: 8 },
    { id: 'att_two', name: '合約.pdf', mime_type: 'application/pdf', size: 8 },
  ],
};
const tools = (signal: AbortSignal): Input['tools'] => ({
  signal,
  emit: () => Promise.resolve({ results: [] }),
  requestAction: () => Promise.resolve(true),
  attachment: () => Promise.resolve(new TextEncoder().encode('%PDF-new')),
});
const engine = (run: LocalEngine['run']): LocalEngine => ({
  id: 'claude', detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['sonnet'] }), run,
});
const kind = (path: string) => lstat(path).then(found => found.isDirectory() ? 'folder' : 'file', () => 'gone');

let dir = '';
let logged: unknown[][] = [];
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'bridge-task-cleanup-')); });
beforeEach(() => {
  logged = [];
  vi.spyOn(console, 'warn').mockImplementation((...line: unknown[]) => { logged.push(line); });
});
afterEach(() => {
  Object.assign(disk, { refused: '', tried: 0 });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** Runs a local task with two attachments. The ones in `folders` are folders by the time the engine ends, as
 *  `end` says. Gives the paths of both, and how the run ended. The order has no Codex: skipping it is logged. */
async function conversation(key: string, folders: readonly ('one' | 'two')[], end: () => string, signal = new AbortController().signal) {
  const roots = { dataRoot: join(dir, key, 'data'), workRoot: join(dir, key, 'work'), projectsRoot: join(dir, key, 'projects') };
  const { cwd } = scopePaths({ key }, roots);
  const one = join(cwd, 'att_one.pdf');
  const two = join(cwd, 'att_two.pdf');
  const found: string[] = [];
  const run = executeWithEngines([engine(async ({ model }) => {
    found.push(await kind(one), await kind(two));
    for (const name of folders) {
      const path = name === 'one' ? one : two;
      await rm(path);
      await mkdir(path);
      await writeFile(join(path, 'notes.md'), 'as it was');
    }
    return { text: end(), model };
  })], new Map([['agt_mine', ['claude'] as const]]), { scopeOf: () => ({ key, conversationId: 'msg_1', agent: 'staff' }),
    pairing: pairingMark('fake_pairing_token'), roots });
  const [ended] = await Promise.allSettled([run(task, tools(signal))]);
  expect(found).toEqual(['file', 'file']);
  return { one, two, ended };
}

describe('deleting the attachments of a local task at the end of a try', () => {
  it('a folder and the files in it are not deleted with the attachments', async () => {
    const { one } = await conversation('folder', ['one'], () => '好');
    expect(await kind(one)).toBe('folder');
    expect(await readFile(join(one, 'notes.md'), 'utf8')).toBe('as it was');
  });

  it('a task that is done returns its text when an attachment cannot be deleted', async () => {
    const { one, ended } = await conversation('done', ['one'], () => '好');
    expect(await kind(one)).toBe('folder');
    expect(ended).toMatchObject({ status: 'fulfilled', value: { status: 'succeeded', text: '好' } });
  });

  it('a task blocked with a reason for the user returns that reason when an attachment cannot be deleted', async () => {
    const { one, ended } = await conversation('failed', ['one'], () => {
      throw new EngineFailure('blocked', 'stopped', undefined, undefined, '不能寫入。');
    });
    expect(await kind(one)).toBe('folder');
    expect(ended).toMatchObject({ status: 'fulfilled', value: { status: 'failed', error_kind: 'blocked', text: '不能寫入。' } });
  });

  it('a task that is stopped ends with the reason of the stop when an attachment cannot be deleted', async () => {
    const stop = new AbortController();
    const { one, ended } = await conversation('stopped', ['one'], () => {
      stop.abort(new Error('stopped by the user'));
      return '好';
    }, stop.signal);
    expect(await kind(one)).toBe('folder');
    expect(ended).toEqual({ status: 'rejected', reason: new Error('stopped by the user') });
  });

  it('the second attachment is deleted when the first one cannot be', async () => {
    const { one, two } = await conversation('second', ['one'], () => '好');
    expect(await kind(one)).toBe('folder');
    expect(await kind(two)).toBe('gone');
  });

  it('the line about what was not deleted has only the task and how many', async () => {
    const { one, two } = await conversation('counted', ['one', 'two'], () => '好');
    expect([await kind(one), await kind(two)]).toEqual(['folder', 'folder']);
    expect(logged).toEqual([['[bridge] tsk_1: files or folders not deleted: 2']]);
  });

  it('no line about what was not deleted is written when both attachments are deleted', async () => {
    const { one, two } = await conversation('clean', [], () => '好');
    expect([await kind(one), await kind(two)]).toEqual(['gone', 'gone']);
    expect(logged).toEqual([]);
  });
});

it('a task that is done, neither local nor a staff plan, returns its text when its temporary folder cannot be deleted', async () => {
  vi.stubEnv('TMPDIR', dir);
  const run = executeWithEngines([engine(({ cwd, model }) => {
    disk.refused = cwd;
    return Promise.resolve({ text: '好', model });
  })]);
  const [ended] = await Promise.allSettled([run(task, tools(new AbortController().signal))]);
  expect(disk.tried).toBe(1);
  expect(await kind(disk.refused)).toBe('folder');
  expect(ended).toMatchObject({ status: 'fulfilled', value: { status: 'succeeded', text: '好' } });
  expect(logged).toEqual([['[bridge] tsk_1: files or folders not deleted: 1']]);
});
