// A run gets the real path of its task folder. On macOS, Claude Code gets the real path of /tmp for runs with commands.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { claudeOptions } from '../src/claude.ts';
import { executeWithEngines } from '../src/engine.ts';
import { scopePaths } from '../src/local-scope.ts';
import { engineDoing, pairing, rootsIn, scopeOf, task, tools } from './task-folder-runs.ts';

let dir = '';
// `link` leads to `real`.
let real = '';
let link = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-real-folder-'));
  await mkdir(join(dir, 'real'));
  await symlink(join(dir, 'real'), join(dir, 'link'));
  real = await realpath(join(dir, 'real'));
  link = join(dir, 'link');
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('the task folder of a run', () => {
  it('a local run gets the real path of its working folder, with the attachments in it', async () => {
    const seen: string[] = [];
    const roots = rootsIn(link);
    const written = scopePaths({ key: 'tnt_a:usr_1' }, roots).cwd;
    const run = executeWithEngines([engineDoing(async ({ cwd }) => {
      seen.push(cwd, await readFile(join(cwd, 'att_pdf.pdf'), 'utf8'));
    })], new Map(), { scopeOf: scopeOf('tnt_a:usr_1'), roots, pairing });
    expect(await run(task(), tools())).toMatchObject({ status: 'succeeded' });
    expect(seen).toEqual([join(real, 'work', basename(written)), 'FAKE_ATTACHMENT']);
    // The folder stays for the next turn, and the attachment does not.
    expect(await readdir(written)).toEqual([]);
  });

  it('any other run gets the real path of its throwaway folder, which is gone afterwards', async () => {
    vi.stubEnv('TMPDIR', link);
    expect(tmpdir()).toBe(link);
    const seen: string[] = [];
    const run = executeWithEngines([engineDoing(async ({ cwd }) => {
      seen.push(cwd, await readFile(join(cwd, 'att_pdf.pdf'), 'utf8'));
    })], new Map(), { scopeOf: () => undefined, roots: rootsIn(link), pairing });
    expect(await run(task(), tools())).toMatchObject({ status: 'succeeded' });
    expect(dirname(seen[0] ?? '')).toBe(real);
    expect(basename(seen[0] ?? '')).toMatch(/^brain-ripple-task-/);
    expect(seen[1]).toBe('FAKE_ATTACHMENT');
    await expect(stat(seen[0] ?? '')).rejects.toThrow();
  });
});

describe('the temporary folder of the commands', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  afterEach(() => { if (platform) Object.defineProperty(process, 'platform', platform); });
  const tempFor = async (system: NodeJS.Platform, level: 'A1' | 'A3') => {
    Object.defineProperty(process, 'platform', { ...platform, value: system });
    const options = await claudeOptions({ model: '', cwd: real, task: task({ action_level: level }), tools: tools(),
      sandbox: { available: true, reason: '' } }, new AbortController());
    return options.env?.['CLAUDE_CODE_TMPDIR'];
  };

  it('on macOS Claude Code gets the real path of /tmp for a run with commands, and no setting anywhere else', async () => {
    expect(await tempFor('darwin', 'A3')).toBe('/private/tmp');
    expect(await tempFor('darwin', 'A1')).toBeUndefined();
    expect(await tempFor('linux', 'A3')).toBeUndefined();
  });
});
