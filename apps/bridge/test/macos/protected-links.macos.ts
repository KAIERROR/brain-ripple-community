// Links with protected names in the real macOS sandbox: what a command can still change. Every command runs twice, each
// time on new folders: without the list of links, where it works, and with it. Made-up files in temporary folders.
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StoredFolder } from '../../src/folders.ts';
import { sessionStore, unlimited } from '../../src/local-scope.ts';
import { checkLinks } from '../../src/protected-links.ts';
import type { LinkCheck } from '../../src/protected-links.ts';
import { entry, fill } from '../linked-folders.ts';
import { task, tools } from '../task-folder-runs.ts';
import { inSandbox } from './in-sandbox.ts';

let dir = '';
beforeEach(async () => {
  expect(process.platform).toBe('darwin');
  expect(SandboxManager.isSupportedPlatform()).toBe(true);
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-macos-links-')));
});
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const runIn = (base: string, list: readonly StoredFolder[], links?: LinkCheck) => ({
  model: '', cwd: join(base, 'cwd'), task: task(), tools: tools(), links,
  local: { key: 'k', conversationId: 'msg_1', sessions: sessionStore(join(base, 's.json')), limits: unlimited, projectsRoot: join(base, 'p'),
    folders: { list, agent: 'staff' as const } },
});

type Items = Parameters<typeof fill>[1][];
/** The names of the steps that work, without the list of links and with it. The steps run in this order, in `a`. */
async function working(folders: { a: Items; b?: Items; readOnly?: boolean }, steps: Record<string, string>, name = 'a') {
  const out: string[][] = [];
  for (const checked of [false, true]) {
    const base = join(dir, checked ? 'with' : 'without');
    const [a, b] = [join(base, name), join(base, 'b')];
    for (const folder of [join(base, 'cwd'), a, b]) await mkdir(folder, { recursive: true });
    await fill(a, ...folders.a);
    await fill(b, ...folders.b ?? []);
    const list = [entry(a, folders.readOnly ? 'read' : 'read_write'), entry(b)];
    const links = checked ? await checkLinks({ cwd: join(base, 'cwd'), folders: { list, agent: 'staff' } }) : undefined;
    expect(links?.refusal).toBeUndefined();
    const command = Object.entries(steps).map(([step, each]) => `( cd '${a}' && ${each} ) 2>/dev/null && echo 'worked: ${step}'`);
    const stdout = await inSandbox(runIn(base, list, links), [...command, 'echo done'].join('; '));
    expect(stdout).toContain('done');
    out.push(stdout.split('\n').filter(line => line.startsWith('worked: ')).map(line => line.slice('worked: '.length)));
  }
  return { without: out[0], with: out[1] };
}

describe('on a Mac: the real sandbox and links with protected names', () => {
  it('a place that a protected name leads to: a command cannot change it, and changes what lies next to it', async () => {
    const steps = {
      'the place': 'echo new > config/claude/x',
      'the place in another case': 'echo new > Config/Claude/x',
      'a new file in it': 'echo new > config/claude/y',
      'the place of the link at the top': 'echo new > config/top/x',
      'a file behind a link below .git/hooks': 'echo new > scripts/pre-commit',
      'the folder around the place': 'mv config/claude config/old',
    };
    const free = { 'next to it': 'echo new > config/other', 'an ordinary link': 'echo new > docs/x' };
    // The link says Config/Claude; the disk says config/claude.
    const a: Items = ['config/claude/x', 'config/top/x', 'scripts/pre-commit', 'documents/', ['sub/.claude', '../Config/Claude'], ['.claude', 'config/top'],
      ['sub/.git/hooks/pre-commit', '../../../scripts/pre-commit'], ['docs', 'documents']];
    expect(await working({ a }, { ...steps, ...free })).toEqual({ without: [...Object.keys(steps), ...Object.keys(free)], with: Object.keys(free) });
    await rm(dir, { recursive: true });
    // The link is in a read only folder; the place is not.
    expect(await working({ a: [['.claude', '../b/shared']], b: ['shared/x'], readOnly: true },
      { 'the place': 'echo new > ../b/shared/x', 'next to it': 'echo new > ../b/other' }))
      .toEqual({ without: ['the place', 'next to it'], with: ['next to it'] });
  });

  it('the folder of a link with a protected name cannot be moved, and the folder next to it can', async () => {
    const steps = { 'the folder of a link': 'mv sub p/sub', 'the folder of a link below .git/hooks': 'mv app p/app', 'the folder next to it': 'mv next p/next' };
    expect(await working({ a: ['p/', 'next/x', 'config/claude/', 'scripts/pre-commit', ['sub/.claude', '../config/claude'],
      ['app/.git/hooks/pre-commit', '../../../scripts/pre-commit']] }, steps))
      .toEqual({ without: Object.keys(steps), with: ['the folder next to it'] });
  });

  it.each([
    ['a second link', ['config/claude/', ['link2', 'config/claude'], ['.claude', 'link2']], { 'the second link': 'rm link2 && mkdir link2' }],
    ['a link in the middle of the way', ['config/claude/', ['cfg', 'config'], ['.claude', 'cfg/claude']], { 'the link in the middle': 'rm cfg && mkdir cfg' }],
    ['into a folder and out of it again', ['pkg/', 'config/claude/', 'other/deep/', 'other/config/claude/', ['.claude', 'pkg/../config/claude']],
      { 'the folder on the way': 'mv pkg old && ln -s other/deep pkg' }],
    ['.git itself is a link', ['sub/gitdata/hooks/', 'prepared/hooks/', ['sub/.git', 'gitdata']], { 'the link': 'rm sub/.git && mv prepared sub/.git' }],
    ['nothing there yet', ['config/', ['.claude', 'config/none']], { 'the missing place': 'mkdir config/none', 'in another case': 'mkdir -p config/NONE' }],
    ['nothing there yet, nor the folder around it', [['.claude', 'none/deep/claude']], { 'the missing place': 'mkdir -p none/deep/claude' }],
    ['a pattern in the place', ['con[f]ig/claude/', ['.claude', 'con[f]ig/claude']], { 'the place': "echo new > 'con[f]ig/claude/x'" }],
  ] as const)('%s: a command changes nothing in the folder', async (_, a, own) => {
    const steps = { 'another file': 'echo new > other.txt', ...own };
    const next = { 'the folder next to it': 'echo new > ../b/other.txt' };
    expect(await working({ a: [...a] }, { ...steps, ...next })).toEqual({ without: [...Object.keys(steps), ...Object.keys(next)], with: Object.keys(next) });
  });

  it('a place in another folder: a command changes nothing in either of them', async () => {
    const steps = { 'another file': 'echo new > ../b/other.txt', 'the place': 'mkdir -p ../b/none/claude' };
    expect(await working({ a: [['.claude', '../b/none/claude']], readOnly: true }, steps)).toEqual({ without: Object.keys(steps), with: [] });
    await rm(dir, { recursive: true });
    const more = { 'another file': 'echo new > ../b/other.txt', 'the place': 'echo new > ../b/claude/x' };
    expect(await working({ a: [['link2', '../b/claude'], ['.claude', 'link2']], b: ['claude/'], readOnly: true }, more))
      .toEqual({ without: Object.keys(more), with: [] });
  });

  it('the other spelling of a place in another folder: no run', async () => {
    const [cwd, a, b] = [join(dir, 'cwd'), join(dir, 'a'), join(dir, 'b')];
    for (const folder of [cwd, a]) await mkdir(folder);
    await fill(b, 'config/x');
    const spelled = join('/System/Volumes/Data', b, 'config');
    // The same place, and the system does not say so.
    expect((await lstat(spelled)).ino).toBe((await lstat(join(b, 'config'))).ino);
    expect(await realpath(spelled)).toBe(spelled);
    await fill(a, ['.claude', spelled]);
    expect((await checkLinks({ cwd, folders: { list: [entry(a, 'read'), entry(b)], agent: 'staff' } })).refusal)
      .toBe('跑本機工作的 Mac 上，`a/.claude` 是捷徑，沒辦法確認它指到哪裡，所以本機工作沒有開始。拿掉這個捷徑，再交辦一次。');
  });

  it('a folder kept in the other spelling is read only', async () => {
    const [cwd, a] = [join(dir, 'cwd'), join(dir, 'a')];
    for (const folder of [cwd, a]) await mkdir(folder);
    const spelled = join('/System/Volumes/Data', a);
    expect(await realpath(spelled)).toBe(spelled);
    expect((await checkLinks({ cwd, folders: { list: [entry(spelled)], agent: 'staff' } })).closed).toEqual([spelled]);
  });

  it('a folder with a pattern in its name and no link: a command changes its files', async () => {
    const steps = { 'a file': 'echo new > src/x' };
    expect(await working({ a: ['.git/hooks/', '.git/config', 'src/x'] }, steps, '[WIP] app')).toEqual({ without: ['a file'], with: ['a file'] });
  });

  it('a command cannot move, replace or remove its own task folder', async () => {
    const attempts = (folder: string) => [`mv '${folder}' '${folder}-moved'`, `rm -rf '${folder}' && mkdir '${folder}'`,
      `rm -rf '${folder}' && ln -s '${dir}/elsewhere' '${folder}'`];
    for (const [index, attempt] of attempts('').entries()) {
      const [mine, twin] = [join(dir, String(index), 'cwd'), join(dir, String(index), 'twin')];
      for (const folder of [mine, twin, join(dir, 'elsewhere')]) await mkdir(folder, { recursive: true });
      await fill(mine, 'x');
      const same = async (folder: string, before: { ino: number }) => {
        const now = await lstat(folder).catch(() => null);
        return now?.isDirectory() === true && now.ino === before.ino;
      };
      const [before, twinBefore] = [await lstat(mine), await lstat(twin)];
      // The same command works on the folder next to it when no sandbox is on.
      await promisify(execFile)('/bin/bash', ['-c', attempts(twin)[index] ?? '']);
      expect(await same(twin, twinBefore), attempt).toBe(false);
      const stdout = await inSandbox(runIn(join(dir, String(index)), []), `( ${attempts(mine)[index] ?? ''} ); echo done`);
      expect(stdout).toContain('done');
      expect(await same(mine, before), attempt).toBe(true);
    }
  });
});
