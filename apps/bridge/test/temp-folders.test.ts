import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type * as Fs from 'node:fs/promises';
import { chmod, lstat, lutimes, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** What /bin/ps or lsof does not answer, what ps says for the start of every process when asked in UTC, what lsof lists, and
 *  whether no running program is seen: one of another Bridge on this computer may work in a folder of the same name. */
const ps = vi.hoisted(() => ({ refused: '', start: '', folders: '', none: false }));
/** With `refuses`, the first folder to be deleted cannot be, whoever runs the test. `deleting` is called before each
 *  deletion. */
const disk = vi.hoisted(() => ({ refuses: false, stuck: '', deleting: (): void => undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const remove: typeof real.rm = (path, options) => {
    disk.deleting();
    if (disk.refuses && !disk.stuck) disk.stuck = String(path);
    return path === disk.stuck ? Promise.reject(new Error('refused')) : real.rm(path, options);
  };
  const readlink = ((path: string) => ps.none ? Promise.resolve('') : real.readlink(path)) as typeof real.readlink;
  // In the order of the names, so that a test knows which folder comes first.
  const list = real.readdir as unknown as (...args: unknown[]) => Promise<string[]>;
  const readdir = ((...args: unknown[]) => list(...args).then(names => names.sort())) as unknown as typeof real.readdir;
  return { ...real, rm: remove, readlink, readdir };
});
vi.mock('../src/exec.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Exec>();
  const execPath = ((file: string, ...rest: unknown[]) => {
    const [args, options] = rest as [string[], { env?: { TZ?: string } }?];
    if (['/bin/ps', '/usr/sbin/lsof'].includes(file) && args.includes(ps.refused)) return Promise.reject(new Error('no answer'));
    if (file === '/bin/ps' && args.includes('lstart=') && options?.env?.TZ === 'UTC' && ps.start) return Promise.resolve({ stdout: ps.start, stderr: '' });
    if (ps.none && (args.includes('args=') || args.includes('cwd'))) return Promise.resolve({ stdout: '', stderr: '' });
    if (file === '/usr/sbin/lsof' && ps.folders) return Promise.resolve({ stdout: ps.folders, stderr: '' });
    return (real.execPath as (...args: unknown[]) => unknown)(file, ...rest);
  }) as unknown as typeof real.execPath;
  return { ...real, execPath };
});

import { executeWithEngines } from '../src/engine.ts';
import type { LocalEngine } from '../src/engine.ts';
import type * as Exec from '../src/exec.ts';
import { pairingMark } from '../src/folders.ts';
import { syncKnowledgeOnce } from '../src/kb-sync.ts';
import { staffPlanExecution } from '../src/staff-plan.ts';
import { keepTempFoldersSwept, makeTempFolder, sweepTempFolders } from '../src/temp-folders.ts';

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
/** The process number is above the limits of macOS (99999) and Linux (4194304), so no process has it. */
const gone = '99999999-1700000000';
/** A start that ps can give for every process, and the same in seconds. */
const otherStart = 'Tue Jan 15 00:00:00 2030';
const otherStartSeconds = Date.UTC(2030, 0, 15) / 1000;
const platform = process.platform;
/** Ends most names of this run: a program of another run would keep a folder of the same name. */
const end = randomBytes(3).toString('hex');
let dir = '';
/** Stands in for the system's temporary folder, a new one for each test: no test here sweeps the real one. */
let root = '';
/** Outside `root`; what links point to. */
let outside = '';
/** The repository that the stand-in for `gh` clones, where it notes its target, and the file that makes it fail. */
let vault = '';
let clones = '';
let refuse = '';
let pathWithGh = '';

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-temp-folders-')));
  vault = join(dir, 'vault');
  clones = join(dir, 'clones');
  refuse = join(dir, 'refuse');
  const bin = join(dir, 'bin');
  await mkdir(vault);
  await mkdir(bin);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@brain-ripple.test', ...args],
    { cwd: vault, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(vault, 'a.md'), '# a\n\nfake');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  // Called as `gh repo clone <url> <folder> -- --no-checkout`.
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho "$4" > '${clones}'\n[ ! -e '${refuse}' ] || exit 1\n`
    + `exec git clone -q --no-checkout '${vault}' "$4"\n`);
  await chmod(join(bin, 'gh'), 0o755);
  pathWithGh = bin + ':' + (process.env['PATH'] ?? '');
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  root = await mkdtemp(join(dir, 'root-'));
  outside = await mkdtemp(join(dir, 'outside-'));
  await writeFile(join(outside, 'kept.md'), 'kept');
  await rm(clones, { force: true });
  await rm(refuse, { force: true });
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('PATH', pathWithGh);
});
afterEach(() => {
  ps.refused = '';
  ps.start = '';
  ps.folders = '';
  ps.none = false;
  Object.defineProperty(process, 'platform', { value: platform });
  disk.refuses = false;
  disk.stuck = '';
  disk.deleting = () => undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const exists = (path: string) => lstat(path).then(() => true, () => false);
/** Sweeps `root` as if `ms` had passed. */
const sweepAfter = (ms: number) => sweepTempFolders(root, undefined, Date.now() + ms);
async function age(path: string, ms: number) {
  const at = new Date(Date.now() - ms);
  await utimes(path, at, at);
}
/** A folder with one file in it, last changed `ms` ago. */
async function folder(name: string, ms: number) {
  const path = join(root, name);
  await mkdir(path);
  await writeFile(join(path, 'note.md'), 'x');
  await age(path, ms);
  return path;
}

/** Makes the sweep ask lsof, as it does on a Mac. lsof then lists `path` as the folder that a program works in. */
function onMac(path: string) {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  ps.folders = 'p1\nfcwd\nn' + path + '\n';
}

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, 'exit');
  child.kill('SIGKILL');
  await ended;
}

/** Another process that makes one folder as a Bridge does, never deletes it, and stays up until it is killed: it reads no
 *  input and writes nothing more. */
async function otherBridge() {
  const module = JSON.stringify(new URL('../src/temp-folders.ts', import.meta.url).href);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e',
    `import { makeTempFolder } from ${module}; console.log(await makeTempFolder('vault')); setInterval(() => {}, 1000);`],
  { env: { PATH: process.env['PATH'] ?? '', TMPDIR: root }, stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(child.stdout, 'data') as [Buffer];
  return { path: line.toString().trim(), kill: () => kill(child), running: () => child.exitCode === null && child.signalCode === null };
}

describe('sweeping temporary folders', () => {
  it('the folder named after another Bridge stays while that Bridge runs, however old it is', async () => {
    const other = await otherBridge();
    try {
      await writeFile(join(other.path, 'note.md'), 'x');
      await sweepAfter(30 * dayMs);
      expect(other.running()).toBe(true);
      // The file too: the folder is the same one, not another that the process made since.
      expect(await exists(join(other.path, 'note.md'))).toBe(true);
    } finally {
      await other.kill();
    }
  });

  it('the folder of a Bridge that was killed goes', async () => {
    const other = await otherBridge();
    await other.kill();
    expect(await exists(other.path)).toBe(true);
    await sweepAfter(30 * dayMs);
    expect(await exists(other.path)).toBe(false);
  });

  it('a folder goes when its process number now belongs to a process with another start', async () => {
    const path = await folder('brain-ripple-vault-' + String(process.pid) + '-1700000000-' + end, 0);
    await sweepAfter(2 * hourMs);
    expect(await exists(path)).toBe(false);
  });

  it('a folder stays when its process started up to two seconds before or after the start in its name', async () => {
    const names = [-3, -2, 2, 3].map(off =>
      'brain-ripple-vault-' + String(process.pid) + '-' + String(otherStartSeconds + off) + '-' + end);
    for (const name of names) await folder(name, 30 * dayMs);
    ps.start = otherStart;
    await sweepTempFolders(root);
    expect(await readdir(root)).toEqual(names.slice(1, 3));
  });

  it('a folder stays when the start of its process cannot be read', async () => {
    const path = await folder('brain-ripple-vault-' + String(process.pid) + '-1700000000-' + end, 0);
    ps.refused = 'lstart=';
    await sweepAfter(30 * dayMs);
    expect(await exists(path)).toBe(true);
    ps.refused = '';
    ps.start = 'no date';
    await sweepAfter(30 * dayMs);
    expect(await exists(path)).toBe(true);
    ps.start = '';
    await sweepAfter(30 * dayMs);
    expect(await exists(path)).toBe(false);
  });

  it('a folder stays when the number in its name cannot be checked', async () => {
    const path = await folder('brain-ripple-vault-99999999999999-1700000000-' + end, 30 * dayMs);
    const other = await folder('brain-ripple-vault-' + gone + '-' + end, 30 * dayMs);
    await sweepTempFolders(root);
    expect([await exists(path), await exists(other)]).toEqual([true, false]);
  });

  it('the leftover folder of a task goes', async () => {
    const path = await folder('brain-ripple-task-' + gone + '-' + end, 0);
    await sweepAfter(2 * hourMs);
    expect(await exists(path)).toBe(false);
  });

  it('the leftover folder of a staff plan goes', async () => {
    const path = await folder('brain-ripple-staff-' + gone + '-' + end, 0);
    await sweepAfter(2 * hourMs);
    expect(await exists(path)).toBe(false);
  });

  it('a folder whose top level changed within the last hour stays although its Bridge is gone', async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 0);
    // Last read long ago: only the last change counts.
    await utimes(path, new Date(Date.now() - 30 * dayMs), new Date());
    const changed = (await lstat(path)).mtimeMs;
    await sweepTempFolders(root, undefined, changed + hourMs - 1000);
    expect(await exists(path)).toBe(true);
    await sweepTempFolders(root, undefined, changed + hourMs + 1000);
    expect(await exists(path)).toBe(false);
  });

  it('a folder stays while the command line of a running program holds its name', async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 30 * dayMs);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', join(path, 'vault')], { stdio: 'ignore' });
    try {
      await once(child, 'spawn');
      await sweepTempFolders(root);
      expect(await exists(path)).toBe(true);
    } finally {
      await kill(child);
    }
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
  });

  // Without a process in its name too: its age alone does not say that no program works in it.
  it('a folder stays while a running program is seen to work in it', async () => {
    for (const name of ['brain-ripple-task-' + gone + '-' + end, 'brain-ripple-task-' + end]) {
      const path = await folder(name, 30 * dayMs);
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { cwd: path, stdio: 'ignore' });
      try {
        await once(child, 'spawn');
        await sweepTempFolders(root);
        expect(await exists(path)).toBe(true);
      } finally {
        await kill(child);
      }
      await sweepTempFolders(root);
      expect(await exists(path)).toBe(false);
    }
  });

  it('a folder stays when the running programs cannot be listed', async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 30 * dayMs);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    ps.refused = 'args=';
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(true);
    ps.refused = '';
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
  });

  it('on a Mac a folder stays while lsof lists it, and when lsof does not answer', async () => {
    const path = await folder('brain-ripple-task-' + gone + '-' + end, 30 * dayMs);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onMac(path);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(true);
    onMac(outside);
    ps.refused = 'cwd';
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(true);
    ps.refused = '';
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
  });

  it('a folder without a process in its name stays for seven days', async () => {
    for (const kind of ['vault', 'task', 'staff']) {
      const path = await folder('brain-ripple-' + kind + '-' + end, 0);
      const changed = (await lstat(path)).mtimeMs;
      await sweepTempFolders(root, undefined, changed + 7 * dayMs - 1000);
      expect(await exists(path)).toBe(true);
      await sweepTempFolders(root, undefined, changed + 7 * dayMs + 1000);
      expect(await exists(path)).toBe(false);
    }
  });

  it('the folders of conversations stay, however old they are', async () => {
    const path = await folder('brain-ripple-conversations', 0);
    const other = await folder('brain-ripple-task-' + end, 0);
    ps.none = true;
    await sweepAfter(30 * dayMs);
    expect([await exists(join(path, 'note.md')), await exists(other)]).toEqual([true, false]);
  });

  it('folders with any other name stay', async () => {
    const names = ['brain-ripple-vault-' + gone + '-' + end + '.bak', 'my-brain-ripple-vault-' + gone + '-' + end, 'brain-ripple-vault-notes',
      'brain-ripple-vault', 'brain-ripple-other-' + end, 'brain-ripple-other-' + gone + '-' + end, 'vault-' + gone + '-' + end, 'my-project'];
    for (const name of [...names, 'brain-ripple-vault-' + gone + '-' + end]) await folder(name, 30 * dayMs);
    ps.none = true;
    await sweepTempFolders(root);
    expect((await readdir(root)).sort()).toEqual([...names].sort());
  });

  it('a file with the name of such a folder stays', async () => {
    const path = join(root, 'brain-ripple-vault-' + gone + '-' + end);
    await writeFile(path, 'x');
    await age(path, 30 * dayMs);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(true);
    // A folder of that name and age, owned by the same user, goes: nothing but the file kept it.
    await rm(path);
    await folder(basename(path), 30 * dayMs);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
  });

  it('a link with the name of such a folder stays, and so does what it points to', async () => {
    const path = join(root, 'brain-ripple-vault-' + gone + '-' + end);
    await symlink(outside, path);
    const at = new Date(Date.now() - 30 * dayMs);
    await lutimes(path, at, at);
    await age(outside, 30 * dayMs);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(true);
    expect(await readFile(join(outside, 'kept.md'), 'utf8')).toBe('kept');
    // A folder of that name and age, owned by the same user, goes: nothing but the link kept it.
    await rm(path);
    await folder(basename(path), 30 * dayMs);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
  });

  it('what a link inside a deleted folder points to stays', async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 0);
    await symlink(outside, join(path, 'link'));
    await symlink(join(outside, 'kept.md'), join(path, 'link.md'));
    await age(path, 2 * hourMs);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
    expect(await readFile(join(outside, 'kept.md'), 'utf8')).toBe('kept');
  });

  it("another user's folder stays", async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 30 * dayMs);
    await sweepTempFolders(root, (process.getuid?.() ?? 0) + 1);
    expect(await exists(path)).toBe(true);
    await sweepTempFolders(root);
    expect(await exists(path)).toBe(false);
  });

  it('a temporary folder that cannot be listed is no error', async () => {
    await expect(sweepTempFolders(join(root, 'missing'))).resolves.toBeUndefined();
  });

  it('what stays does not keep the leftover folders after it', async () => {
    const own = await makeTempFolder('vault', root);
    await age(own, 30 * dayMs);
    ps.start = otherStart;
    await folder('brain-ripple-conversations', 30 * dayMs);
    const file = join(root, 'brain-ripple-staff-' + gone + '-' + end);
    await writeFile(file, 'x');
    await age(file, 30 * dayMs);
    await folder('brain-ripple-staff-' + end, 0);
    onMac(await folder('brain-ripple-task-' + gone + '-' + end, 30 * dayMs));
    await folder('brain-ripple-vault-' + String(process.pid) + '-' + String(otherStartSeconds) + '-' + end, 30 * dayMs);
    const leftover = await folder('brain-ripple-vault-' + gone + '-' + end, 30 * dayMs);
    const names = await readdir(root);
    expect(names).toHaveLength(7);
    expect(names.at(-1)).toBe(basename(leftover));
    await sweepTempFolders(root);
    expect(await readdir(root)).toEqual(names.slice(0, -1));
  });

  it('a sweep that is told to stop checks no further folder', async () => {
    for (const name of ['aaaaaa', 'bbbbbb', 'cccccc']) await folder('brain-ripple-vault-' + gone + '-' + name, 2 * hourMs);
    const names = await readdir(root);
    const stopping = new AbortController();
    disk.deleting = () => { stopping.abort(); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await sweepTempFolders(root, undefined, undefined, stopping.signal);
    expect(await readdir(root)).toEqual(names.slice(1));
    expect(warn).not.toHaveBeenCalled();
    // Without the signal the same folders go.
    await sweepTempFolders(root);
    expect(await readdir(root)).toEqual([]);
  });

  it('sweeps again every hour', async () => {
    const first = await folder('brain-ripple-vault-' + gone + '-first1', 2 * hourMs);
    vi.useFakeTimers({ toFake: ['setInterval'] });
    keepTempFoldersSwept(new AbortController().signal);
    await vi.waitFor(async () => { expect(await exists(first)).toBe(false); }, 5000);
    for (const name of ['later1', 'later2']) {
      // No earlier sweep can take this one: it is made after they listed the folders.
      const later = await folder('brain-ripple-vault-' + gone + '-' + name, 2 * hourMs);
      vi.advanceTimersByTime(hourMs);
      await vi.waitFor(async () => { expect(await exists(later)).toBe(false); }, 5000);
    }
  });
});

it('a leftover that cannot be deleted does not keep the others, and the log says only how many are left', async () => {
  for (const name of ['aaaaaa', 'bbbbbb', 'cccccc']) await folder('brain-ripple-vault-' + gone + '-' + name, 2 * hourMs);
  disk.refuses = true;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await expect(sweepTempFolders(root)).resolves.toBeUndefined();
  expect(await readdir(root)).toEqual([basename(disk.stuck)]);
  expect(warn.mock.calls).toEqual([['[bridge] temporary folders not deleted: 1']]);
});

/** A service that always has the same knowledge sync to do. */
function service() {
  const completed: { status: string }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: URL, init: { body: string }) => {
    if (url.pathname.endsWith('/claim')) {
      return Promise.resolve(Response.json({ job: {
        run_id: 'kbr_temp', source_id: 'kbs_temp', repo: 'o/r', branch: 'main', base_commit: null } }));
    }
    if (url.pathname.endsWith('/changes')) return Promise.resolve(Response.json({ applied: 1 }));
    completed.push(JSON.parse(init.body) as { status: string });
    return Promise.resolve(new Response(null, { status: 204 }));
  }));
  return { completed };
}
const syncRound = (fixture?: string) =>
  syncKnowledgeOnce('http://127.0.0.1:9', 'token', AbortSignal.timeout(20_000), fixture, new Set(['o/r']));
const ownName = (kind: string) => new RegExp('^brain-ripple-' + kind + '-' + String(process.pid) + '-[0-9]+-[A-Za-z0-9]{6}$');

const task: Parameters<LocalEngine['run']>[0]['task'] = {
  task_id: 'tsk_1', agent: { name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
  prompt: '整理', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'],
};
const tools = (): Parameters<LocalEngine['run']>[0]['tools'] => ({
  signal: new AbortController().signal,
  emit: () => Promise.resolve({ results: [] }),
  requestAction: () => Promise.resolve(true),
});
/** An engine that only says in which folder it runs. */
function engineIn(ran: (cwd: string) => void): LocalEngine {
  return {
    id: 'claude', detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['sonnet'] }),
    run: (input) => { ran(input.cwd); return Promise.resolve({ text: 'ok', model: 'sonnet' }); },
  };
}

describe('making temporary folders', () => {
  /** Where the last clone went, below `root`. */
  const cloned = async () => relative(root, (await readFile(clones, 'utf8')).trim()).split(sep);

  it('a knowledge sync clones into a folder named after this process and deletes it', async () => {
    const { completed } = service();
    expect(await syncRound()).toBe(true);
    expect(completed).toMatchObject([{ status: 'succeeded' }]);
    const [name, inner] = await cloned();
    expect(name).toMatch(ownName('vault'));
    expect(inner).toBe('vault');
    expect(await readdir(root)).toEqual([]);
  });

  it('a knowledge sync that fails deletes its folder too', async () => {
    const { completed } = service();
    await writeFile(refuse, '');
    await expect(syncRound()).rejects.toThrow('Knowledge sync did not finish');
    expect(completed).toMatchObject([{ status: 'failed' }]);
    expect(await cloned()).toHaveLength(2);
    expect(await readdir(root)).toEqual([]);
  });

  it('a knowledge sync from a given folder makes none and leaves the given one', async () => {
    const { completed } = service();
    // Without a folder to write to, making one would fail the round.
    vi.stubEnv('TMPDIR', join(root, 'missing'));
    expect(await syncRound(vault)).toBe(true);
    expect(completed).toMatchObject([{ status: 'succeeded' }]);
    expect(await exists(join(vault, 'a.md'))).toBe(true);
  });

  it('a task runs in a folder named after this process, deleted afterwards', async () => {
    let cwd = '';
    const run = executeWithEngines([engineIn((path) => { cwd = path; })]);
    expect(await run(task, tools())).toMatchObject({ status: 'succeeded' });
    expect(relative(root, cwd)).toMatch(ownName('task'));
    expect(await readdir(root)).toEqual([]);
  });

  it('a local task runs in a folder kept for conversations, which stays', async () => {
    let cwd = '';
    const run = executeWithEngines([engineIn((path) => { cwd = path; })], new Map(), {
      scopeOf: () => ({ key: 'k', conversationId: 'c', agent: 'personal' }), pairing: pairingMark('fake_pairing_token'),
      roots: { dataRoot: join(outside, 'data'), projectsRoot: join(outside, 'projects') },
    });
    expect(await run(task, tools())).toMatchObject({ status: 'succeeded' });
    expect(relative(root, cwd).split(sep)).toEqual(['brain-ripple-conversations', expect.any(String)]);
    await age(cwd, 400 * dayMs);
    await age(join(root, 'brain-ripple-conversations'), 400 * dayMs);
    const other = await folder('brain-ripple-task-' + end, 30 * dayMs);
    ps.none = true;
    await sweepTempFolders(root);
    expect([await exists(cwd), await exists(other)]).toEqual([true, false]);
  });

  it('a staff plan runs in a folder named after this process, deleted afterwards', async () => {
    let cwd = '';
    const plan = staffPlanExecution([engineIn(() => undefined)], {
      run: (input) => { cwd = input.cwd; return Promise.resolve({ text: '{}', model: 'sonnet', tokens: 1 }); },
    });
    expect(await plan(task, tools())).toMatchObject({ status: 'succeeded' });
    expect(relative(root, cwd)).toMatch(ownName('staff'));
    expect(await readdir(root)).toEqual([]);
  });

  it('a folder is made without a process in its name when the start of this one cannot be read', async () => {
    ps.refused = 'lstart=';
    vi.resetModules(); // the start is kept once it is read
    const fresh = await import('../src/temp-folders.ts');
    await expect(fresh.makeTempFolder('vault', root)).resolves.toMatch(/\/brain-ripple-vault-[A-Za-z0-9]{6}$/);
  });

  it("the folder named after this process stays, also when ps gives another start later", async () => {
    const own = await makeTempFolder('vault', root);
    await age(own, 30 * dayMs);
    const other = await folder('brain-ripple-vault-' + gone + '-' + end, 30 * dayMs);
    ps.start = otherStart;
    await sweepTempFolders(root);
    expect(await exists(own)).toBe(true);
    expect(await exists(other)).toBe(false);
  });
});

describe('the Bridge program', () => {
  /** What a Bridge prints when the service refuses its token as below. The exit code alone would not say why it ended. */
  const offline = 'Brain Bridge 已離線';

  /** Runs the real CLI with `root` as its temporary folder until it ends, against a service that refuses its token or, with
   *  `silent`, never answers. `onFirst`: a statement to run just before the first folder of a knowledge sync is deleted. */
  async function runCli({ extra = [], onFirst, silent = false }: { extra?: string[]; onFirst?: string; silent?: boolean } = {}) {
    const preload = join(outside, 'preload.mjs');
    if (onFirst) await writeFile(preload, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { rm } = fs;
let first;
fs.rm = async (path, options) => {
  if (String(path).includes('brain-ripple-vault-')) first ??= path;
  if (path === first) { ${onFirst} }
  return rm(path, options);
};
syncBuiltinESMExports();
`);
    const server = createServer((request, response) => {
      request.resume();
      if (silent) return;
      response.writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'x', retryable: false } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', ...(onFirst ? ['--import', preload] : []),
      join(import.meta.dirname, '..', 'src', 'cli.ts'),
      '--api', origin, '--web', origin, '--token-stdin', '--fake-engines', '', ...extra],
    { env: { PATH: process.env['PATH'] ?? '', HOME: outside, TMPDIR: root }, stdio: ['pipe', 'ignore', 'pipe'] });
    let log = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => { log += text; });
    child.stdin.on('error', () => undefined);
    child.stdin.end('t'.repeat(40) + '\n');
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
    const [code] = await once(child, 'close') as [number | null];
    clearTimeout(timer);
    await new Promise(resolve => server.close(resolve));
    return { code, log };
  }

  it('sweeps when it starts, and the hourly timer does not keep it running', async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 2 * hourMs);
    const { code, log } = await runCli();
    expect(await exists(path)).toBe(false);
    expect(log).toContain(offline);
    expect(code).toBe(1);
  }, 40_000);

  it('a leftover that cannot be deleted does not stop it', async () => {
    for (const name of ['aaaaaa', 'bbbbbb']) await folder('brain-ripple-vault-' + gone + '-' + name, 2 * hourMs);
    const { code, log } = await runCli({ onFirst: "throw new Error('refused');" });
    expect(log).toContain('[bridge] temporary folders not deleted: 1');
    expect(log).toContain(offline);
    expect(code).toBe(1);
    expect((await readdir(root)).filter(name => name.startsWith('brain-ripple-vault-'))).toHaveLength(1);
  }, 40_000);

  it('a signal to stop ends its sweep before the next folder', async () => {
    for (const name of ['aaaaaa', 'bbbbbb']) await folder('brain-ripple-vault-' + gone + '-' + name, 2 * hourMs);
    // The service never answers, so no refusal ends this Bridge. The handler of the signal runs within emit.
    const { code } = await runCli({ onFirst: "process.emit('SIGTERM');", silent: true });
    expect((await readdir(root)).filter(name => name.startsWith('brain-ripple-vault-'))).toHaveLength(1);
    expect(code).toBe(0);
  }, 40_000);

  it('does not sweep with --kb-fixture', async () => {
    const path = await folder('brain-ripple-vault-' + gone + '-' + end, 2 * hourMs);
    const { code, log } = await runCli({ extra: ['--kb-fixture', outside] });
    // It ran to its end, past the place where a Bridge without this option sweeps.
    expect(log).toContain(offline);
    expect(code).toBe(1);
    expect(await exists(path)).toBe(true);
  }, 40_000);
});
