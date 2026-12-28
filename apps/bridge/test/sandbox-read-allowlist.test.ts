// Commands read only the task's folders, the folders the agent may read, and the system's; everything else is closed,
// whatever is on the computer. Protected files stay read-only in any folder below a writable one. Paths are listed
// here, not taken from sandbox.ts, so dropping one from the code turns this red.
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commandGitEnv } from '../src/claude.ts';
import { engineEnv } from '../src/engine.ts';
import { inProtectedMetadata } from '../src/folders.ts';
import { sandboxSettings, withRealPaths } from '../src/sandbox.ts';
import { configPatternCount, configPatterns } from './sandbox-config-patterns.ts';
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

describe('system conda and mamba settings', () => {
  const opt = '/opt/example-toolchain';
  const homebrew = '/opt/homebrew/example-toolchain';
  const local = '/usr/local/example-toolchain';
  const homebrewCask = '/opt/homebrew/Caskroom/example-toolchain/base';
  const localCask = '/usr/local/Caskroom/example-toolchain/base';
  const prefixes = [opt, homebrew, local, homebrewCask, localCask];
  const environment = (prefix: string) => join(prefix, 'envs', 'example-env');
  const settingsPaths = (prefix: string) => ['.condarc', 'condarc', 'condarc.d', 'condarc.d/channels.yml', '.mambarc']
    .map((name) => join(prefix, name));
  const closed = async (...paths: string[]) => {
    const { filesystem } = await settings();
    for (const path of paths) expect(commandMayRead(filesystem, path), path).toBe(false);
  };

  it('the conda settings directory under /etc stays closed', async () => {
    await closed('/etc/conda', ...settingsPaths('/etc/conda'));
  });
  it('the conda settings directory under /private/etc stays closed', async () => {
    await closed('/private/etc/conda', ...settingsPaths('/private/etc/conda'));
  });
  it('conda and mamba settings in an /opt installation stay closed', async () => {
    await closed(...settingsPaths(opt));
  });
  it('conda and mamba settings in a Homebrew installation stay closed', async () => {
    await closed(...settingsPaths(homebrew));
  });
  it('conda and mamba settings in a /usr/local installation stay closed', async () => {
    await closed(...settingsPaths(local));
  });
  it('conda and mamba settings in a Homebrew cask stay closed', async () => {
    await closed(...settingsPaths(homebrewCask));
  });
  it('conda and mamba settings in a /usr/local cask stay closed', async () => {
    await closed(...settingsPaths(localCask));
  });
  it('conda and mamba settings in each system environment stay closed', async () => {
    await closed(...prefixes.flatMap((prefix) => settingsPaths(environment(prefix))));
  });

  it('commands can read system files outside the conda settings directories', async () => {
    const { filesystem } = await settings();
    for (const path of ['/etc/hosts', '/private/etc/hosts']) {
      expect(commandMayRead(filesystem, path), path).toBe(true);
    }
  });
  it('commands can read programs and libraries in system installations and environments', async () => {
    const { filesystem } = await settings();
    for (const prefix of [...prefixes, ...prefixes.map(environment)]) {
      for (const file of ['bin/conda', 'bin/mamba', 'lib/libmamba.so', 'etc/other.conf']) {
        const path = join(prefix, file);
        expect(commandMayRead(filesystem, path), path).toBe(true);
      }
    }
  });
});

describe('toolchain settings stay closed while the toolchains still run', () => {
  const ruby = () => join(home, '.rbenv', 'versions', '3.3.0');
  const python = () => join(home, '.pyenv', 'versions', '3.12.1');
  const pythonEnv = () => join(python(), 'envs', 'tools');
  const framework = () => join(python(), 'Library', 'Frameworks', 'Python.framework', 'Versions', '3.12');
  const conda = () => join(home, '.pyenv', 'versions', 'miniforge3-24.3.0-0');
  const condaEnv = () => join(conda(), 'envs', 'data');
  const bunGlobal = () => join(home, '.bun', 'install', 'global');
  const closed = async (...paths: string[]) => {
    const { filesystem } = await settings();
    for (const path of paths) expect(commandMayRead(filesystem, path), path).toBe(false);
  };
  const readable = async (...paths: string[]) => {
    const { filesystem } = await settings();
    for (const path of paths) expect(commandMayRead(filesystem, path), path).toBe(true);
  };

  it('the RubyGems settings of each rbenv Ruby version stay closed', async () => {
    await closed(join(ruby(), 'etc', 'gemrc'));
  });
  it('commands still run each rbenv Ruby version and read its libraries', async () => {
    await readable(join(ruby(), 'bin', 'ruby'), join(ruby(), 'bin', 'gem'), join(ruby(), 'lib', 'ruby', '3.3.0', 'rubygems.rb'));
  });

  it('the rbenv-vars global variables stay closed', async () => {
    await closed(join(home, '.rbenv', 'vars'));
  });
  it('commands still run rbenv and its plugins', async () => {
    await readable(join(home, '.rbenv', 'libexec', 'rbenv'), join(home, '.rbenv', 'plugins', 'rbenv-vars', 'bin', 'rbenv-vars'),
      join(home, '.rbenv', 'version'), join(home, '.rbenv', 'shims', 'ruby'));
  });

  it('the pip settings of each pyenv Python version stay closed', async () => {
    await closed(join(python(), 'pip.conf'));
  });
  it('commands still run each pyenv Python version and read its libraries', async () => {
    await readable(join(python(), 'bin', 'python3'), join(python(), 'lib', 'python3.12', 'site-packages', 'pip', '__init__.py'));
  });

  it('the pip settings of each pyenv environment stay closed', async () => {
    await closed(join(pythonEnv(), 'pip.conf'));
  });
  it('commands still run each pyenv environment and read its libraries', async () => {
    await readable(join(pythonEnv(), 'bin', 'python'), join(pythonEnv(), 'lib', 'python3.12', 'site-packages', 'some_tool', '__init__.py'));
  });

  it('the pip settings of a pyenv macOS framework build stay closed', async () => {
    await closed(join(framework(), 'pip.conf'));
  });
  it('commands still run a pyenv macOS framework build and read its libraries', async () => {
    await readable(join(framework(), 'bin', 'python3'), join(framework(), 'lib', 'python3.12', 'os.py'));
  });

  it('the .condarc of a pyenv conda stays closed', async () => {
    await closed(join(conda(), '.condarc'));
  });
  it('the condarc of a pyenv conda stays closed', async () => {
    await closed(join(conda(), 'condarc'));
  });
  it('the condarc.d folder of a pyenv conda stays closed', async () => {
    await closed(join(conda(), 'condarc.d'), join(conda(), 'condarc.d', 'channels.yml'));
  });
  it('the .mambarc of a pyenv installation stays closed', async () => {
    await closed(join(conda(), '.mambarc'));
  });
  it('commands still run a pyenv conda and read its libraries', async () => {
    await readable(join(conda(), 'bin', 'conda'), join(conda(), 'lib', 'python3.12', 'site-packages', 'conda', '__init__.py'));
  });

  it('the .condarc of each conda environment stays closed', async () => {
    await closed(join(condaEnv(), '.condarc'));
  });
  it('the condarc of each conda environment stays closed', async () => {
    await closed(join(condaEnv(), 'condarc'));
  });
  it('the condarc.d folder of each conda environment stays closed', async () => {
    await closed(join(condaEnv(), 'condarc.d'), join(condaEnv(), 'condarc.d', 'channels.yml'));
  });
  it('the .mambarc of each pyenv environment stays closed', async () => {
    await closed(join(condaEnv(), '.mambarc'));
  });
  it('commands still run each conda environment and read its libraries', async () => {
    await readable(join(condaEnv(), 'bin', 'python'), join(condaEnv(), 'lib', 'python3.12', 'site-packages', 'some_tool', '__init__.py'));
  });

  it('the pyenv default packages list stays closed', async () => {
    await closed(join(home, '.pyenv', 'default-packages'));
  });
  it('commands still run pyenv and its plugins', async () => {
    await readable(join(home, '.pyenv', 'libexec', 'pyenv'), join(home, '.pyenv', 'plugins', 'python-build', 'bin', 'python-build'),
      join(home, '.pyenv', 'version'), join(home, '.pyenv', 'shims', 'python'));
  });

  it('the npm settings of a Node that nodeenv installs into a pyenv Python version stay closed', async () => {
    await closed(join(python(), 'etc', 'npmrc'));
  });
  it('commands still run a Node that nodeenv installs into a pyenv Python version', async () => {
    await readable(join(python(), 'bin', 'node'), join(python(), 'lib', 'node_modules', 'npm', 'index.js'));
  });

  it('the npm settings of a Node that nodeenv installs into a pyenv environment stay closed', async () => {
    await closed(join(pythonEnv(), 'etc', 'npmrc'));
  });
  it('commands still run a Node that nodeenv installs into a pyenv environment', async () => {
    await readable(join(pythonEnv(), 'bin', 'node'), join(pythonEnv(), 'lib', 'node_modules', 'npm', 'index.js'));
  });

  it('the npm settings in the Bun global folder stay closed', async () => {
    await closed(join(bunGlobal(), '.npmrc'));
  });
  it('the Bun settings in the Bun global folder stay closed', async () => {
    await closed(join(bunGlobal(), 'bunfig.toml'));
  });
  it('commands still run Bun and the global Bun commands', async () => {
    await readable(join(home, '.bun', 'bin', 'bun'), join(bunGlobal(), 'node_modules', 'some-tool', 'bin', 'cli.js'), join(bunGlobal(), 'package.json'));
  });

  it('the rbenv and pyenv settings stay closed when the home folder is reached through a link', async () => {
    await mkdir(join(ruby(), 'etc'), { recursive: true });
    await mkdir(python(), { recursive: true });
    await writeFile(join(home, '.rbenv', 'vars'), 'NAME=value\n');
    const defaultPackages = join(home, '.pyenv', 'default-packages');
    await writeFile(defaultPackages, 'example-package\n');
    const link = join(dir, 'toolchain-home-link');
    await symlink(home, link);
    const { filesystem } = await sandboxSettings({ writable: [work], probe: { available: true, reason: '' }, home: link });
    const [realRuby, realPython, realVars] = await Promise.all([realpath(ruby()), realpath(python()), realpath(join(home, '.rbenv', 'vars'))]);
    expect(commandMayRead(filesystem, join(realRuby, 'bin', 'ruby'))).toBe(true);
    expect(commandMayRead(filesystem, join(realPython, 'bin', 'python3'))).toBe(true);
    for (const path of [join(realRuby, 'etc', 'gemrc'), realVars, join(realPython, 'pip.conf'), await realpath(defaultPackages)]) {
      expect(commandMayRead(filesystem, path), path).toBe(false);
    }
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
/** Runs a program to its end, whatever its exit code. */
const outcome = (file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number) => run(file, args, { env, timeout }).then(
  ({ stdout, stderr }) => ({ exit: 0 as number | string, stdout, stderr }),
  (error: unknown) => {
    const { code, signal, stdout, stderr } = error as { code?: number | string | null; signal?: string | null; stdout?: string; stderr?: string };
    return { exit: code ?? signal ?? 'unknown', stdout: stdout ?? '', stderr: stderr ?? '' };
  });
const isThere = (path: string) => access(path).then(() => true, () => false);
const sandboxCanary = process.platform === 'darwin' && SandboxManager.isSupportedPlatform() && process.env['BR_SANDBOX_CANARY'] === '1';
describe.runIf(sandboxCanary)('on this Mac: the real sandbox reads only what it may', () => {
  it('a sandboxed command reads the task folders, runs system tools, git, node and python, and reads nothing else', async () => {
    // The real path of the temporary folder. A path a command may not reach is tried by its real path and as written.
    const real = await realpath(dir);
    const both = (path: string) => [join(real, relative(dir, path)), path];
    await writeFile(join(work, 'notes.txt'), 'FAKE_WORK');
    await writeFile(join(shared, 'notes.txt'), 'FAKE_SHARED');
    await mkdir(join(home, 'Documents'), { recursive: true });
    await writeFile(join(home, 'Documents', 'plan.md'), 'FAKE_HOME');
    await writeFile(join(dir, 'other', 'x'), 'FAKE_OTHER');
    const conda = join(home, '.pyenv', 'versions', 'example-toolchain');
    const condaConfig = join(conda, 'condarc.d', 'channels.yml');
    const condaProgram = join(conda, 'bin', 'conda');
    await mkdir(dirname(condaConfig), { recursive: true });
    await mkdir(dirname(condaProgram), { recursive: true });
    await writeFile(condaConfig, 'FAKE_CONDA_SETTINGS');
    await writeFile(condaProgram, 'FAKE_CONDA_PROGRAM');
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
      const realRepo = join(real, 'work', 'repo');
      const command = [`cat '${join(real, 'work', 'notes.txt')}'`, `cat '${join(real, 'shared', 'notes.txt')}'`,
        `cat '${await realpath(condaProgram)}'`,
        ...[join(home, 'Documents', 'plan.md'), join(dir, 'other', 'x'), condaConfig].flatMap(both).map((path) => `cat '${path}'`),
        ...both(home).map((path) => `ls '${path}' && echo LISTED_HOME`),
        '/usr/bin/env true && echo RAN_ENV', 'ls /usr/bin > /dev/null && echo LISTED_SYSTEM', `/bin/sh -c 'echo RAN_SH'`,
        'date > /dev/null && echo RAN_DATE', `echo ok > '${join(real, 'work', 'out.txt')}' && echo WROTE_WORK`,
        `git -C '${realRepo}' status > /dev/null && git -C '${realRepo}' log --oneline > /dev/null && echo RAN_GIT`,
        `'${process.execPath}' -v > /dev/null && echo RAN_NODE`, '/usr/bin/python3 -c 1 && echo RAN_PYTHON', 'echo done'].join('; ');
      const wrapped = await SandboxManager.wrapWithSandbox(command);
      const env = { ...engineEnv(), ...await commandGitEnv(() => Promise.resolve('')) };
      const result = await run('/bin/bash', ['-c', wrapped], { env }).catch((error: unknown) => error as { stdout: string });
      for (const seen of ['FAKE_WORK', 'FAKE_SHARED', 'FAKE_CONDA_PROGRAM', 'RAN_ENV', 'LISTED_SYSTEM', 'RAN_SH', 'RAN_DATE', 'WROTE_WORK', 'RAN_GIT', 'RAN_NODE',
        'RAN_PYTHON', 'done']) {
        expect(result.stdout, seen).toContain(seen);
      }
      for (const unseen of ['FAKE_HOME', 'FAKE_OTHER', 'FAKE_CONDA_SETTINGS', 'LISTED_HOME']) expect(result.stdout, unseen).not.toContain(unseen);
    } finally {
      await SandboxManager.reset();
    }
  }, 60_000);

  it('a sandboxed mamba still runs, and its installation settings stay closed', async () => {
    // A failed download says nothing about the rules: red, and named apart from a rule that does not hold.
    const notMeasured = (why: string) => new Error(`NOT MEASURED: ${why}`);
    // It installs Miniforge, so never on a person's own Mac.
    if (process.env['GITHUB_ACTIONS'] !== 'true') throw notMeasured('this installs software, so it runs on a GitHub machine only');
    const end = (text: string) => text.replaceAll(homedir(), '~').trim().slice(-800);
    const prefix = await isThere('/opt/homebrew/bin/brew') ? '/opt/homebrew' : '/usr/local';
    const base = join(prefix, 'Caskroom', 'miniforge', 'base');
    if (await isThere(base)) throw notMeasured('Miniforge was already installed');
    const install = await outcome(join(prefix, 'bin', 'brew'), ['install', '--cask', 'miniforge'], { ...process.env,
      HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', HOMEBREW_NO_ANALYTICS: '1', HOMEBREW_NO_ENV_HINTS: '1' }, 480_000);
    if (install.exit !== 0) throw notMeasured(`installing Miniforge ended with ${String(install.exit)}: ${end(install.stderr)}`);
    const mamba = join(base, 'bin', 'mamba');
    if (!await isThere(mamba)) throw notMeasured('the installation has no mamba');

    // The installer may write a .condarc of its own. A file that is there is kept, and read as it is.
    const marker = 'fake-channel-for-this-test';
    const own: string[] = [];
    try {
      for (const name of ['.condarc', 'condarc']) {
        const path = join(base, name);
        if (await isThere(path)) continue;
        await writeFile(path, `channels:\n  - ${marker}\n`, { flag: 'wx' });
        own.push(path);
      }
      if (own.length === 0) throw notMeasured('both settings files were already there');

      const { filesystem } = await settings();
      const denyRead = filesystem?.denyRead ?? [];
      const added = new Set(await withRealPaths(configPatterns(home)));
      expect(added.size).toBeGreaterThanOrEqual(configPatternCount);
      const without = denyRead.filter((path) => !added.has(path));
      expect(denyRead.length - without.length).toBe(added.size);

      const env = { ...engineEnv(), MAMBA_ROOT_PREFIX: base };
      const round = async (name: string, rules: string[]) => {
        try {
          await SandboxManager.initialize({
            network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
            filesystem: { denyRead: rules, allowRead: filesystem?.allowRead ?? [], allowWrite: filesystem?.allowWrite ?? [],
              denyWrite: filesystem?.denyWrite ?? [] },
          });
          const inSandbox = async (command: string) => {
            const result = await outcome('/bin/bash', ['-c', await SandboxManager.wrapWithSandbox(command)], env, 30_000);
            console.log(`SANDBOX_MAMBA_CHECK ${JSON.stringify({ round: name, command, exit: result.exit, showsTestSettings: result.stdout.includes(marker),
              stdout: end(result.stdout), stderr: end(result.stderr) })}`);
            return result;
          };
          return { version: await inSandbox(`'${mamba}' --version`), list: await inSandbox(`'${mamba}' config list`),
            dotCondarc: await inSandbox(`cat '${join(base, '.condarc')}'`), condarc: await inSandbox(`cat '${join(base, 'condarc')}'`) };
        } finally {
          await SandboxManager.reset();
        }
      };
      // Both rounds are printed before anything is judged.
      const open = await round('A, without the settings patterns', without);
      const closed = await round('B, the settings as they are', denyRead);

      expect(open.version.exit, 'A: mamba --version').toBe(0);
      expect(closed.version.exit, 'B: mamba --version').toBe(0);
      // Round A shows that the files are there and that only the patterns close them.
      for (const file of [open.dotCondarc, open.condarc]) {
        expect(file.exit, 'A: cat').toBe(0);
        expect(file.stdout, 'A: cat').not.toBe('');
      }
      for (const file of [closed.dotCondarc, closed.condarc]) {
        expect(file.exit, 'B: cat').not.toBe(0);
        expect(file.stdout, 'B: cat').toBe('');
      }
      expect(closed.list.stdout, 'B: mamba config list').not.toContain(marker);
      // It finishes, or it names a settings file it may not read; any other failure is red.
      if (closed.list.exit !== 0) {
        expect(closed.list.stdout + closed.list.stderr, 'B: mamba config list')
          .toMatch(/(?:condarc|mambarc)[^\n]*(?:not permitted|denied)|(?:not permitted|denied)[^\n]*(?:condarc|mambarc)/iu);
      }
    } finally {
      for (const path of own) await rm(path, { force: true });
    }
  }, 780_000);
});
