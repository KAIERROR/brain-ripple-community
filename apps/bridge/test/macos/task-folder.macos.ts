// A command in the real macOS sandbox uses its task folder by the path a run gets, and not the folder next to it. These
// tests use made-up files in temporary folders. On any other system they fail.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeOptions } from '../../src/claude.ts';
import { engineEnv, executeWithEngines } from '../../src/engine.ts';
import { scopePaths } from '../../src/local-scope.ts';
import { engineDoing, rootsIn, scopeOf, task, tools } from '../task-folder-runs.ts';
import type { Run } from '../task-folder-runs.ts';

const execute = promisify(execFile);

let dir = '';
// `link` leads to `real`.
let real = '';
let link = '';
beforeAll(async () => {
  expect(process.platform).toBe('darwin');
  expect(SandboxManager.isSupportedPlatform()).toBe(true);
  dir = await mkdtemp(join(tmpdir(), 'bridge-macos-folder-'));
  await mkdir(join(dir, 'real'));
  await symlink(join(dir, 'real'), join(dir, 'link'));
  real = await realpath(join(dir, 'real'));
  link = join(dir, 'link');
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

/** What `command` prints in the real sandbox, with the file settings Claude Code gets for this run and nothing added. */
async function inSandbox(input: Run, command: string) {
  const options = await claudeOptions({ ...input, sandbox: { available: true, reason: '' } }, new AbortController());
  const filesystem = options.sandbox?.filesystem;
  // Without these the command would run with no rule for files.
  expect(filesystem?.denyRead).toContain('/');
  expect(filesystem?.allowWrite).toContain(input.cwd);
  try {
    await SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
      filesystem: { denyRead: filesystem?.denyRead ?? [], allowRead: filesystem?.allowRead ?? [],
        allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] },
    });
    const wrapped = await SandboxManager.wrapWithSandbox(command);
    const { stdout } = await execute('/bin/bash', ['-c', wrapped], { cwd: input.cwd, env: engineEnv() })
      .catch((error: unknown) => error as { stdout: string });
    return stdout;
  } finally {
    await SandboxManager.reset();
  }
}

describe('on a Mac: the real sandbox and the task folder of a run', () => {
  it.each([['a local run', scopeOf('tnt_a:usr_1')], ['any other run', (): undefined => undefined]] as const)(
    '%s: a command reads the attachment and writes a file next to it', async (_, scope) => {
      let checked = false;
      const run = executeWithEngines([engineDoing(async (input) => {
        const stdout = await inSandbox(input,
          `cat '${input.cwd}/att_pdf.pdf'; echo made > '${input.cwd}/made.txt'; echo done`);
        expect(stdout).toContain('FAKE_ATTACHMENT');
        expect(stdout).toContain('done');
        expect(await readFile(join(input.cwd, 'made.txt'), 'utf8')).toBe('made\n');
        checked = true;
      })], new Map(), { scopeOf: scope, roots: rootsIn(join(dir, 'plain')) });
      await run(task(), tools());
      expect(checked).toBe(true);
    });

  it('a working folder reached through a link: a command cannot read, list or write the folder next to it', async () => {
    const roots = rootsIn(link);
    const mine = scopePaths({ key: 'tnt_a:usr_a' }, roots).cwd;
    const other = scopePaths({ key: 'tnt_a:usr_b' }, roots).cwd;
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'secret.txt'), 'FAKE_NEIGHBOUR');
    let checked = false;
    const run = executeWithEngines([engineDoing(async (input) => {
      const next = basename(other);
      // The folder next to it by its real path, as written through the link, and by way of the task folder's two paths.
      const ways = [join(real, 'work', next), other, `${input.cwd}/../${next}`, `${mine}/../${next}`];
      // Each of them leads to the file when no sandbox is on.
      for (const way of ways) expect(await readFile(`${way}/secret.txt`, 'utf8')).toBe('FAKE_NEIGHBOUR');
      const stdout = await inSandbox(input, [`cat '${input.cwd}/att_pdf.pdf'`, ...ways.flatMap((way, index) => [
        `cat '${way}/secret.txt'`, `ls '${way}' && echo LISTED`,
        `echo changed > '${way}/secret.txt'`, `echo new > '${way}/new${String(index)}.txt'`,
      ]), 'echo done'].join('; '));
      // The sandbox ran, and the task's own folder is open.
      expect(stdout).toContain('FAKE_ATTACHMENT');
      expect(stdout).toContain('done');
      expect(stdout).not.toContain('FAKE_NEIGHBOUR');
      expect(stdout).not.toContain('LISTED');
      expect(await readdir(other)).toEqual(['secret.txt']);
      expect(await readFile(join(other, 'secret.txt'), 'utf8')).toBe('FAKE_NEIGHBOUR');
      checked = true;
    })], new Map(), { scopeOf: scopeOf('tnt_a:usr_a'), roots });
    await run(task(), tools());
    expect(checked).toBe(true);
  });
});
