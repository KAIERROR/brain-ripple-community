// Commands read only the task's folders, the folders the agent may read, and the system's; everything else is closed,
// whatever is on the computer. Protected files stay read-only in any folder below a writable one. Paths are listed
// here, not taken from sandbox.ts, so dropping one from the code turns this red.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commandGitEnv } from '../src/claude.ts';
import { engineEnv } from '../src/engine.ts';
import { inProtectedMetadata } from '../src/folders.ts';
import { sandboxSettings, withRealPaths } from '../src/sandbox.ts';
import { commandMayRead } from './sandbox-reads.ts';

let dir = '';
let home = '';
let work = '';
let shared = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-read-allowlist-'));
  home = join(dir, 'home');
  work = join(dir, 'work');
  shared = join(dir, 'shared');
  for (const folder of [home, work, shared, join(dir, 'other')]) await mkdir(folder, { recursive: true });
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const settings = (extra: { readable?: string[]; writable?: string[] } = {}) =>
  sandboxSettings({ writable: extra.writable ?? [work], readable: extra.readable ?? [shared], probe: { available: true, reason: '' }, home });

// Places a person may keep anything, none of them on any list.
const elsewhere = () => [join(home, 'Documents', 'plan.md'), join(home, 'Desktop', 'a.txt'), join(home, '.config', 'some-tool', 'token'),
  join(home, '.some-cli', 'auth.json'), join(home, 'Library', 'Application Support', 'Some App', 'data.db'), join(dir, 'other', 'x'),
  join(home, '.cargo', 'credentials.toml'), join(home, '.rustup-old', 'x'), '/Users/Shared/x', '/Volumes/Backup/x', '/home/someone/x',
  '/private/var/folders/xy/T/other-app/x', '/root/x', '/mnt/x', '/opt/homebrew/var/postgresql/base/1', '/usr/local/var/redis/dump.rdb'];

describe('what commands may read', () => {
  it('commands read only the task folders, the folders they may read, and the system paths', async () => {
    const { filesystem } = await settings();
    for (const path of [join(work, 'a.md'), join(shared, 'b.md'), '/usr/bin/env', '/bin/sh', '/etc/hosts',
      '/System/Library/x', '/private/etc/zshrc', '/tmp/claude/x', '/lib/x', '/opt/homebrew/bin/node', join(home, '.cargo', 'bin', 'cargo'),
      join(home, '.local', 'bin', 'x'), join(home, '.nvm', 'versions', 'x')]) {
      expect(commandMayRead(filesystem, path), path).toBe(true);
    }
    for (const path of elsewhere()) expect(commandMayRead(filesystem, path), path).toBe(false);
  });

  it('a credential location stays closed inside an opened folder, and a folder inside one is not opened', async () => {
    const inside = join(home, '.ssh', 'keys');
    const { filesystem } = await settings({ writable: [home], readable: [inside] });
    expect(commandMayRead(filesystem, join(home, 'notes.md'))).toBe(true);
    for (const path of [join(home, '.ssh', 'id_ed25519'), join(inside, 'a'), join(home, '.zsh_history')]) {
      expect(commandMayRead(filesystem, path), path).toBe(false);
    }
    const only = await settings({ writable: [work], readable: [inside] });
    expect(only.filesystem?.allowRead ?? []).not.toContain(inside);
    expect(commandMayRead(only.filesystem, join(inside, 'a'))).toBe(false);
  });

  it('global package manager settings stay closed inside the opened system and toolchain folders', async () => {
    const { filesystem } = await settings();
    const node = join(home, '.nvm', 'versions', 'node', 'v20.11.0');
    for (const path of ['/etc/npmrc', '/private/etc/npmrc', '/usr/local/etc/npmrc', '/opt/homebrew/etc/npmrc', '/opt/homebrew/etc/yarnrc',
      '/usr/local/etc/gemrc', '/etc/pip.conf', '/etc/xdg/pip/pip.conf', join(node, 'etc', 'npmrc'),
      join(home, '.volta', 'tools', 'image', 'node', '20.11.0', 'etc', 'npmrc')]) {
      expect(commandMayRead(filesystem, path), path).toBe(false);
    }
    for (const path of ['/etc/hosts', '/usr/local/etc/openssl/cert.pem', '/opt/homebrew/etc/bash_completion.d/x', join(node, 'bin', 'node'),
      join(node, 'lib', 'node_modules', 'npm', 'index.js'), join(node, 'etc', 'other.conf')]) {
      expect(commandMayRead(filesystem, path), path).toBe(true);
    }
  });

  it('the nvm global settings stay closed when the home folder is reached through a link', async () => {
    const node = join(home, '.nvm', 'versions', 'node', 'v20.11.0');
    await mkdir(join(node, 'etc'), { recursive: true });
    const link = join(dir, 'home-link');
    await symlink(home, link);
    const { filesystem } = await sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home: link });
    const real = await realpath(node);
    expect(commandMayRead(filesystem, join(real, 'bin', 'node'))).toBe(true);
    expect(commandMayRead(filesystem, join(real, 'etc', 'npmrc'))).toBe(false);
  });

  it('only the programs and libraries of nvm, the npm global folder and Bun are opened in the home folder', async () => {
    const { filesystem } = await settings();
    for (const path of [join(home, '.nvm', 'versions', 'node', 'v20.11.0', 'bin', 'node'), join(home, '.npm-global', 'bin', 'tsc'),
      join(home, '.npm-global', 'lib', 'node_modules', 'x', 'index.js'), join(home, '.bun', 'bin', 'bun')]) {
      expect(commandMayRead(filesystem, path), path).toBe(true);
    }
    for (const path of [join(home, '.nvm', 'alias', 'default'), join(home, '.nvm', '.cache', 'x'), join(home, '.npm-global', 'etc', 'npmrc'),
      join(home, '.bun', 'install', 'cache', 'x'), join(home, '.npm', '_cacache', 'x')]) {
      expect(commandMayRead(filesystem, path), path).toBe(false);
    }
  });

  it('commands run the global Bun commands, which link into the Bun global folder', async () => {
    const { filesystem } = await settings();
    const global = join(home, '.bun', 'install', 'global');
    for (const path of [join(home, '.bun', 'bin', 'some-tool'), join(global, 'node_modules', 'some-tool', 'bin', 'cli.js'), join(global, 'package.json')]) {
      expect(commandMayRead(filesystem, path), path).toBe(true);
    }
    expect(commandMayRead(filesystem, join(home, '.bun', 'install', 'cache', 'x'))).toBe(false);
  });
});

describe('protected files below a writable folder', () => {
  const names = ['.git/hooks', '.git/config', '.claude', '.codex', '.mcp.json', '.vscode', '.husky', '.envrc', '.git/info', '.gitmodules'];

  it('commands cannot write protected files in a folder below a writable one', async () => {
    const denyWrite = (await settings()).filesystem?.denyWrite ?? [];
    for (const root of await withRealPaths([work])) {
      for (const name of names) expect(denyWrite, name).toContain(join(root, '**', name));
    }
  });

  it('inProtectedMetadata counts protected files in folders below, in any case', () => {
    for (const name of names) {
      for (const path of [join(work, 'app', name), join(work, 'a', 'b', name.toUpperCase(), 'x')]) {
        expect(inProtectedMetadata(work, path), path).toBe(true);
      }
    }
    for (const path of ['app/.vscode-notes.md', 'app/.git/information', 'app/.gitmodules.bak', 'git/hooks/x', 'app/vscode/x']) {
      expect(inProtectedMetadata(work, join(work, path)), path).toBe(false);
    }
  });
});

const run = promisify(execFile);
const sandboxCanary = process.platform === 'darwin' && SandboxManager.isSupportedPlatform() && process.env['BR_SANDBOX_CANARY'] === '1';
describe.runIf(sandboxCanary)('on this Mac: the real sandbox reads only what it may', () => {
  it('a sandboxed command reads the task folders, runs system tools, git, node and python, and reads nothing else', async () => {
    await writeFile(join(work, 'notes.txt'), 'FAKE_WORK');
    await writeFile(join(shared, 'notes.txt'), 'FAKE_SHARED');
    await mkdir(join(home, 'Documents'), { recursive: true });
    await writeFile(join(home, 'Documents', 'plan.md'), 'FAKE_HOME');
    await writeFile(join(dir, 'other', 'x'), 'FAKE_OTHER');
    // A repository made outside the sandbox: commands may not write a .git/config, so they cannot make one.
    const repo = join(work, 'repo');
    await run('/usr/bin/git', ['init', '-q', repo]);
    await run('/usr/bin/git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'first']);
    try {
      // The Node running this test, wherever this machine keeps it: in a run, its toolchain folder is opened instead.
      const { filesystem } = await settings({ readable: [shared, dirname(dirname(process.execPath))] });
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
        filesystem: { denyRead: filesystem?.denyRead ?? [], allowRead: filesystem?.allowRead ?? [],
          allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] },
      });
      const command = [`cat '${join(work, 'notes.txt')}'`, `cat '${join(shared, 'notes.txt')}'`,
        `cat '${join(home, 'Documents', 'plan.md')}'`, `cat '${join(dir, 'other', 'x')}'`, `ls '${home}' && echo LISTED_HOME`,
        '/usr/bin/env true && echo RAN_ENV', 'ls /usr/bin > /dev/null && echo LISTED_SYSTEM', `/bin/sh -c 'echo RAN_SH'`,
        'date > /dev/null && echo RAN_DATE', `echo ok > '${join(work, 'out.txt')}' && echo WROTE_WORK`,
        `git -C '${repo}' status > /dev/null && git -C '${repo}' log --oneline > /dev/null && echo RAN_GIT`,
        `'${process.execPath}' -v > /dev/null && echo RAN_NODE`, '/usr/bin/python3 -c 1 && echo RAN_PYTHON', 'echo done'].join('; ');
      const wrapped = await SandboxManager.wrapWithSandbox(command);
      const env = { ...engineEnv(), ...await commandGitEnv(() => Promise.resolve('')) };
      const result = await run('/bin/bash', ['-c', wrapped], { env }).catch((error: unknown) => error as { stdout: string });
      for (const seen of ['FAKE_WORK', 'FAKE_SHARED', 'RAN_ENV', 'LISTED_SYSTEM', 'RAN_SH', 'RAN_DATE', 'WROTE_WORK', 'RAN_GIT', 'RAN_NODE',
        'RAN_PYTHON', 'done']) {
        expect(result.stdout, seen).toContain(seen);
      }
      for (const unseen of ['FAKE_HOME', 'FAKE_OTHER', 'LISTED_HOME']) expect(result.stdout, unseen).not.toContain(unseen);
    } finally {
      await SandboxManager.reset();
    }
  }, 60_000);
});
