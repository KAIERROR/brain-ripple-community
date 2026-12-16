// the Bridge's only door to child_process. A program is found once and then
// run by its absolute real path, never by name: the first match on PATH is whatever an earlier PATH entry holds.
// eslint.config.js lets no other Bridge file import child_process (scripts/eslint-rules.mjs), so a name in a default
// parameter or a promisified alias cannot get around it.
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';

export async function locateExecutable(bin: string, path = process.env['PATH'] ?? '') {
  const candidates = isAbsolute(bin) ? [bin]
    : bin.includes('/') ? [] : path.split(delimiter).filter((dir) => isAbsolute(dir)).map((dir) => join(dir, bin));
  for (const candidate of candidates) {
    try {
      if (!isAbsolute(bin) && ((await stat(join(candidate, '..'))).mode & 0o002) !== 0) continue;
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

/** A finder for `bin`: its absolute real path, looked up on the first call that finds it and kept from then on. */
export function finder(bin: string, locate: (bin: string) => Promise<string | null> = locateExecutable) {
  let found: string | null = null;
  return async () => {
    found ??= await locate(bin);
    // ENOENT, as spawning a missing program reports it, so callers say "not installed" as before.
    if (!found) throw Object.assign(new Error(bin + ' not found on PATH'), { code: 'ENOENT' });
    return found;
  };
}

const launchers = new Set(['env', 'sh', 'bash', 'zsh', 'dash', 'fish']);
function checked(file: string, options: unknown) {
  if (!isAbsolute(file)) throw new Error('Run programs by an absolute path (finder in exec.ts), not by name: ' + file);
  if (launchers.has(basename(file))) throw new Error('Do not run a program through ' + basename(file) + ': run it by its own path');
  if (typeof options === 'object' && options && 'shell' in options && options.shell) throw new Error('shell is not allowed');
}

export const cliDetectTimeoutMs = 4000;

const execFileAsync = promisify(execFile);
/** promisify(execFile), for an absolute path only. */
export const execPath = ((file: string, ...rest: unknown[]) => {
  checked(file, rest.find((part) => typeof part === 'object' && !Array.isArray(part)));
  return (execFileAsync as (...args: unknown[]) => unknown)(file, ...rest);
}) as typeof execFileAsync;

/** child_process.spawn, for an absolute path only. */
export const spawnPath = ((file: string, ...rest: unknown[]) => {
  checked(file, rest.find((part) => typeof part === 'object' && !Array.isArray(part)));
  return (spawn as (...args: unknown[]) => unknown)(file, ...rest);
}) as typeof spawn;

export type PipedChild = ChildProcessByStdio<Writable, Readable, null>;
/**
 * spawnPath for a program that is talked to over stdin and stdout; stderr is dropped. It leads its own process group
 * (pid = group), so its children can be ended with it. argv0: a Python venv and version managers look at the name they
 * were started by, and `file` is the real path behind it.
 */
export const spawnPiped = (file: string, args: readonly string[], options: { argv0?: string | undefined; cwd: string; env: Record<string, string> }): PipedChild =>
  spawnPath(file, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
