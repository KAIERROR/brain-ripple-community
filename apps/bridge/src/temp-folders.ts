// Temporary folders for one knowledge sync, task or staff plan. The code that asks for one calls rm on it at the end;
// sweepTempFolders deletes what is left behind, for example by a killed Bridge, when its checks allow it.
import { lstat, mkdtemp, readdir, readlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execPath } from './exec.ts';

const kinds = ['vault', 'task', 'staff'] as const;
const hourMs = 60 * 60 * 1000;
/** A folder stays when something was added to or removed from its top level less than this time before the check. */
const quietMs = hourMs;
/** The same when the name holds no process: nothing says whether its Bridge still runs. */
const unnamedQuietMs = 7 * 24 * hourMs;
/** brain-ripple-<kind>-<process id>-<its start, in seconds>-<six characters of mkdtemp>, or without the middle two. */
const ownName = new RegExp('^brain-ripple-(?:' + kinds.join('|') + ')-(?:([1-9][0-9]*)-([0-9]+)-)?[A-Za-z0-9]{6}$');

/** When a process started, in seconds since 1970; null when ps does not say. */
async function startOf(pid: number) {
  try {
    const { stdout } = await execPath('/bin/ps', ['-o', 'lstart=', '-p', String(pid)],
      { env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 10_000 });
    const at = Date.parse(stdout.trim() + ' UTC');
    return Number.isNaN(at) ? null : at / 1000;
  } catch {
    return null;
  }
}

let started: number | null = null;
/** Makes a folder whose name says which process uses it, unless the start of this process cannot be read. */
export async function makeTempFolder(kind: (typeof kinds)[number], root = tmpdir()) {
  started ??= await startOf(process.pid);
  const owner = started === null ? '' : String(process.pid) + '-' + String(started) + '-';
  return mkdtemp(join(root, 'brain-ripple-' + kind + '-' + owner));
}

/** Whether a process with this number and this start, give or take two seconds, may still run. */
async function mayRun(pid: number, start: number) {
  try {
    process.kill(pid, 0);
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code === 'ESRCH') return false;
  }
  // The number may belong to another process by now, with another start.
  const now = await startOf(pid);
  return now === null || Math.abs(now - start) <= 2;
}

const listing = { env: { LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 };
/** The folders that running programs work in, as far as this user may see them. */
async function workingFolders() {
  if (process.platform !== 'linux') return (await execPath('/usr/sbin/lsof', ['-w', '-d', 'cwd', '-Fn'], listing)).stdout;
  const processes = (await readdir('/proc')).filter(entry => /^[0-9]+$/.test(entry));
  return (await Promise.all(processes.map(pid => readlink('/proc/' + pid + '/cwd').catch(() => '')))).join('\n');
}

/** Whether a running program is seen to have the folder `name` in its command line, as a clone does, or to work in
 *  it, as an engine does. It may outlive the Bridge that started it. Rejects when ps, lsof or /proc gives no list. */
async function hasProgram(name: string) {
  const { stdout } = await execPath('/bin/ps', ['-A', '-ww', '-o', 'args='], listing);
  return stdout.includes(name) || (await workingFolders()).includes(name);
}

/** Deletes the leftover folders in `root` that pass every check. Never rejects: what it could not check or delete, a
 *  later call tries again. Once `signal` is aborted it checks no further folder. */
export async function sweepTempFolders(root = tmpdir(), uid = process.getuid?.(), now = Date.now(), signal?: AbortSignal) {
  let left = 0;
  for (const name of await readdir(root).catch(() => [])) {
    if (signal?.aborted) break;
    const match = ownName.exec(name);
    if (!match) continue;
    const [, pid, start] = match;
    const path = join(root, name);
    try {
      // lstat, not stat: a link is not a folder here, whatever it points to.
      const found = await lstat(path);
      if (!found.isDirectory() || found.uid !== uid) continue;
      if (now - found.mtimeMs < (pid ? quietMs : unnamedQuietMs)) continue;
      // This process's own, by its number and its start: it stays without asking ps.
      if (Number(pid) === process.pid && Number(start) === started) continue;
      if (pid && await mayRun(Number(pid), Number(start))) continue;
      if (await hasProgram(name)) continue;
      await rm(path, { recursive: true, force: true });
    } catch {
      left += 1;
    }
  }
  if (left > 0) console.warn('[bridge] temporary folders not deleted: ' + String(left));
}

/** Sweeps now and every hour; once `signal` is aborted it starts on no folder. The timer does not keep the process up. */
export function keepTempFoldersSwept(signal: AbortSignal) {
  const sweep = () => { void sweepTempFolders(undefined, undefined, undefined, signal); };
  sweep();
  setInterval(sweep, hourMs).unref();
}

