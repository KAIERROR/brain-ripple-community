// `bun link` puts a link to a project folder into the Bun global folder (~/.bun/install/global/node_modules/<name>),
// and links the project's commands into ~/.bun/bin. Commands may read both folders, so the global Bun commands run.
// A project folder reached through such a link stays closed unless it lies in a folder the task may read: what a
// command may read is decided by where a link leads, not by the folder the link sits in.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { engineEnv } from '../src/engine.ts';
import { sandboxSettings } from '../src/sandbox.ts';
import { commandMayRead } from './sandbox-reads.ts';

let dir = '';
let home = '';
let work = '';
// A project outside the task folders, linked with `bun link`.
let project = '';
// A project inside the task folder, also linked.
let taskProject = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-bun-link-'));
  home = join(dir, 'home');
  work = join(dir, 'work');
  project = join(dir, 'projects', 'linked-tool');
  taskProject = join(work, 'task-tool');
  const modules = join(home, '.bun', 'install', 'global', 'node_modules');
  for (const folder of [project, taskProject, join(modules, 'plain-tool'), join(home, '.bun', 'bin')]) {
    await mkdir(folder, { recursive: true });
  }
  await writeFile(join(project, 'notes.txt'), 'FAKE_LINKED_PROJECT');
  await writeFile(join(project, 'cli.js'), 'FAKE_LINKED_CLI');
  await writeFile(join(taskProject, 'notes.txt'), 'FAKE_TASK_PROJECT');
  await writeFile(join(modules, 'plain-tool', 'index.js'), 'FAKE_GLOBAL_PACKAGE');
  // The links `bun link` makes: the package folder points at the project, the command at the package's bin file.
  await symlink(project, join(modules, 'linked-tool'));
  await symlink(taskProject, join(modules, 'task-tool'));
  await symlink(join('..', 'install', 'global', 'node_modules', 'linked-tool', 'cli.js'), join(home, '.bun', 'bin', 'linked-tool'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const settings = (sandboxHome = home) =>
  sandboxSettings({ writable: [work], readable: [], probe: { available: true, reason: '' }, home: sandboxHome });

describe('a project linked into the Bun global folder', () => {
  it('the project a global link leads to stays closed, and the global packages stay readable', async () => {
    const linkedHome = join(dir, 'linked-bun-home');
    const global = join(home, '.bun', 'install', 'global');
    await mkdir(linkedHome);
    await symlink(join(home, '.bun'), join(linkedHome, '.bun'));
    await writeFile(join(global, '.npmrc'), '# Example npm settings\n');
    await writeFile(join(global, 'bunfig.toml'), '# Example Bun settings\n');
    const { filesystem } = await settings(linkedHome);
    const real = await realpath(project);
    // The links do lead to the project.
    expect(await realpath(join(home, '.bun', 'install', 'global', 'node_modules', 'linked-tool', 'notes.txt'))).toBe(join(real, 'notes.txt'));
    expect(await realpath(join(home, '.bun', 'bin', 'linked-tool'))).toBe(join(real, 'cli.js'));
    for (const path of [real, join(real, 'notes.txt'), join(real, 'cli.js')]) expect(commandMayRead(filesystem, path), path).toBe(false);
    const modules = await realpath(join(global, 'node_modules'));
    expect(commandMayRead(filesystem, join(modules, 'plain-tool', 'index.js'))).toBe(true);
    for (const name of ['.npmrc', 'bunfig.toml']) {
      const path = await realpath(join(linkedHome, '.bun', 'install', 'global', name));
      expect(commandMayRead(filesystem, path), path).toBe(false);
    }
  });

  it('a linked project inside the task folder stays readable', async () => {
    const { filesystem } = await settings();
    expect(commandMayRead(filesystem, join(await realpath(taskProject), 'notes.txt'))).toBe(true);
  });
});

const run = promisify(execFile);
const sandboxCanary = process.platform === 'darwin' && SandboxManager.isSupportedPlatform() && process.env['BR_SANDBOX_CANARY'] === '1';
describe.runIf(sandboxCanary)('on this Mac: the real sandbox and a project linked into the Bun global folder', () => {
  it('a sandboxed command reads the global packages but not a linked project outside the task folders', async () => {
    // The real path of the temporary folder. A path a command may not reach is tried by its real path and as written.
    const real = await realpath(dir);
    const both = (path: string) => [join(real, relative(dir, path)), path];
    const global = join(home, '.bun', 'install', 'global', 'node_modules');
    // The same links as above, leading to the real paths.
    await symlink(join(real, relative(dir, project)), join(global, 'linked-real'));
    await symlink(join(real, relative(dir, taskProject)), join(global, 'task-real'));
    await symlink(join('..', 'install', 'global', 'node_modules', 'linked-real', 'cli.js'), join(home, '.bun', 'bin', 'linked-real'));
    try {
      const { filesystem } = await settings();
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: filesystem?.denyRead ?? [], allowRead: filesystem?.allowRead ?? [],
          allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] },
      });
      const packages = join(real, relative(dir, global));
      const closed = [join(project, 'notes.txt'), ...['linked-tool', 'linked-real'].flatMap((name) =>
        [join(global, name, 'notes.txt'), join(home, '.bun', 'bin', name)])];
      const command = [`cat '${join(packages, 'plain-tool', 'index.js')}'`, `cat '${join(packages, 'task-real', 'notes.txt')}'`,
        ...closed.flatMap(both).map((path) => `cat '${path}'`),
        ...[join(global, 'linked-tool'), join(global, 'linked-real')].flatMap(both).map((path) => `ls '${path}/' && echo LISTED_LINKED_PROJECT`),
        'echo done'].join('; ');
      const wrapped = await SandboxManager.wrapWithSandbox(command);
      const result = await run('/bin/bash', ['-c', wrapped], { env: engineEnv() }).catch((error: unknown) => error as { stdout: string });
      for (const seen of ['FAKE_GLOBAL_PACKAGE', 'FAKE_TASK_PROJECT', 'done']) expect(result.stdout, seen).toContain(seen);
      for (const unseen of ['FAKE_LINKED_PROJECT', 'FAKE_LINKED_CLI', 'LISTED_LINKED_PROJECT']) {
        expect(result.stdout, unseen).not.toContain(unseen);
      }
    } finally {
      await SandboxManager.reset();
    }
  }, 60_000);
});
