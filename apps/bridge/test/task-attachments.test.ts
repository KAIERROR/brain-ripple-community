import type * as Fs from 'node:fs/promises';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/** With a `path`, a link to `target` takes that name as soon as the path is deleted, once; `placed` then says so. */
const link = vi.hoisted(() => ({ path: '', target: '', placed: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const remove: typeof real.rm = async (path, options) => {
    await real.rm(path, options);
    if (path !== link.path) return;
    link.path = '';
    await real.symlink(link.target, path);
    link.placed = true;
  };
  return { ...real, rm: remove };
});

import { executeWithEngines } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import { pairingMark } from '../src/folders.ts';
import { scopePaths } from '../src/local-scope.ts';

type Input = Parameters<LocalEngine['run']>[0];
const task: Input['task'] = {
  task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'],
  attachments: [{ id: 'att_pdf', name: '報價.pdf', mime_type: 'application/pdf', size: 8 }],
};
const content = '%PDF-new';
const tools = (): Input['tools'] => ({
  signal: new AbortController().signal,
  emit: () => Promise.resolve({ results: [] }),
  requestAction: () => Promise.resolve(true),
  attachment: () => Promise.resolve(new TextEncoder().encode(content)),
});

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'bridge-task-attachments-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(() => { Object.assign(link, { path: '', placed: false }); });

/** The working folder of one local key, a file in another folder, and a run that notes what the engine finds under the
 *  attachment's name: the run deletes the attachment at the end. */
async function conversation(key: string) {
  const roots = { dataRoot: join(dir, key, 'data'), workRoot: join(dir, key, 'work'), projectsRoot: join(dir, key, 'projects') };
  const cwd = scopePaths({ key }, roots).cwd;
  await mkdir(cwd, { recursive: true });
  const saved = join(cwd, 'att_pdf.pdf');
  const elsewhere = join(dir, key, 'elsewhere.pdf');
  await writeFile(elsewhere, 'as it was');
  const found: { file: boolean; text: string }[] = [];
  const engine: LocalEngine = {
    id: 'claude',
    detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['sonnet'] }),
    run: async ({ model }) => {
      found.push({ file: (await lstat(saved)).isFile(), text: await readFile(saved, 'utf8') });
      return { text: '好', model };
    },
  };
  const run = executeWithEngines([engine], new Map(), { scopeOf: () => ({ key, conversationId: 'msg_1', agent: 'staff' }),
    pairing: pairingMark('fake_pairing_token'), roots });
  return { saved, elsewhere, found, run: () => run(task, tools()) };
}

describe('saving the attachments of a task', () => {
  it('an attachment replaces a link of the same name, and the file the link points to stays as it was', async () => {
    const { saved, elsewhere, found, run } = await conversation('linked');
    await symlink(elsewhere, saved);
    expect(await run()).toMatchObject({ status: 'succeeded' });
    expect(found).toEqual([{ file: true, text: content }]);
    expect(await readFile(elsewhere, 'utf8')).toBe('as it was');
  });

  it('an attachment replaces an older file of the same name', async () => {
    const { saved, found, run } = await conversation('older');
    await writeFile(saved, 'an older file, longer than the attachment');
    expect(await run()).toMatchObject({ status: 'succeeded' });
    expect(found).toEqual([{ file: true, text: content }]);
  });

  it('the task fails when a link takes the name before the attachment is written, and the file it points to stays as it was', async () => {
    const { saved, elsewhere, found, run } = await conversation('taken');
    Object.assign(link, { path: saved, target: elsewhere });
    const outcome = await run();
    expect(link.placed).toBe(true);
    expect(await readFile(elsewhere, 'utf8')).toBe('as it was');
    expect(outcome).toMatchObject({ status: 'failed', error_kind: 'other' });
    expect(found).toEqual([]);
  });

  it('the engine does not start when a folder has the name of an attachment, and the file in the folder stays as it was', async () => {
    const { saved, found, run } = await conversation('folder');
    await mkdir(saved);
    await writeFile(join(saved, 'notes.md'), 'as it was');
    const [ended] = await Promise.allSettled([run()]);
    expect(await readFile(join(saved, 'notes.md'), 'utf8').catch(() => 'gone')).toBe('as it was');
    expect(ended).toMatchObject({ status: 'fulfilled', value: { status: 'failed', error_kind: 'other' } });
    expect(found).toEqual([]);
  });
});
