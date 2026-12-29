// Which programs run when a server starts: the one in the settings, and the one that reads it when it is a script. The
// system takes that one from the first line, `#!/usr/bin/env node`, and it can be a script again.
import { basename, delimiter, isAbsolute } from 'node:path';

import type { Used } from './launch-projects.ts';
import { CannotWalk, folderAt, headBytes, inAny, walk, type Disk, type WritableFolder } from './path-walk.ts';

const mostInterpreters = 4;

/** The folders of a PATH that a server may get. Left out is what the agent or everybody can write, and what does not
 *  answer: the first program with the right name runs, whoever put it there. */
export async function safePath(path: string, folders: readonly WritableFolder[], disk: Disk): Promise<string[]> {
  const safe: string[] = [];
  for (const folder of path.split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    try {
      const walked = await walk(folder, inAny(folders), disk);
      if (walked.end === 'stopped' || walked.end === 'found' && (walked.stats.mode & 0o002n) !== 0n) continue;
      safe.push(folder);
    } catch (problem) {
      if (!(problem instanceof CannotWalk)) throw problem;
    }
  }
  return safe;
}

/** The path of a program as the settings or the PATH give it, before any link is followed. Null when there is none. */
export async function findProgram(name: string, path: readonly string[], disk: Disk): Promise<string | null> {
  if (name.includes('/') && !isAbsolute(name)) return null;
  for (const candidate of isAbsolute(name) ? [name] : path.map(folder => folder + '/' + name)) {
    const walked = await walk(candidate, () => false, disk);
    if (walked.end === 'found' && walked.stats.isFile() && await disk.mayRun(walked.path)) return candidate;
  }
  return null;
}

/** What stands after `#!`, or null for a program that is not a script. */
async function interpreterLine(file: string, disk: Disk) {
  let start: string;
  try {
    start = await disk.head(file);
  } catch (problem) {
    throw new CannotWalk('a program cannot be read', { cause: problem });
  }
  if (!start.startsWith('#!')) return null;
  const end = start.indexOf('\n');
  if (end === -1 && Buffer.byteLength(start) >= headBytes) throw new CannotWalk('the first line of a script is too long');
  const [, program = '', rest = ''] = /^[ \t]*([^ \t]*)[ \t]*(.*)$/s.exec(start.slice(2, end === -1 ? undefined : end)) ?? [];
  return { program, rest };
}

/** The program that `env` looks for. Only `env X`, `env -S X` and `NAME=value` before X are read. Anything else could
 *  change which program it is. */
function programOfEnv(rest: string) {
  for (const word of rest.replace(/^-S[ \t]*/, '').split(/[ \t]+/)) {
    if (/^-|^PATH=|['"\\]/.test(word)) break;
    if (word !== '' && !word.includes('=')) return word;
  }
  throw new CannotWalk('the first line of a script cannot be read');
}

/** `writable` is the folder the agent can write that has the program, or an interpreter of it. */
export type Programs = { writable: WritableFolder; interpreter: boolean } | { writable: null; programs: Used[]; args: string[] };

/** Every program that runs to start the one at `path`, and what the scripts among them pass on. When one of them is in a
 *  folder the agent can write, gives that folder: the program is not opened. Throws CannotWalk when it is not clear what runs. */
export async function programsOf(path: string, search: readonly string[], folders: readonly WritableFolder[], disk: Disk): Promise<Programs> {
  const programs: Used[] = [];
  const args: string[] = [];
  /** Adds a program. Gives its real path, or the folder when it is where the agent can write. */
  const use = async (program: string) => {
    const walked = await walk(program, inAny(folders), disk);
    if (walked.end === 'stopped') return folderAt(folders, walked.place);
    if (walked.end === 'missing' || !walked.stats.isFile()) throw new CannotWalk('there is no such program');
    programs.push({ path: program, real: walked.path, folder: false });
    return walked.path;
  };

  let used = await use(path);
  for (let level = 0; typeof used === 'string'; level++) {
    const line = await interpreterLine(used, disk);
    if (line === null) return { writable: null, programs, args };
    if (level === mostInterpreters) throw new CannotWalk('too many scripts that start each other');
    args.push(line.rest);
    used = await use(line.program);
    if (typeof used === 'string' && [line.program, used].some(name => /^g?env$/.test(basename(name)))) {
      if (await interpreterLine(used, disk)) throw new CannotWalk('env is a script');
      const found = await findProgram(programOfEnv(line.rest), search, disk);
      if (found === null) throw new CannotWalk('there is no such program');
      used = await use(found);
    }
  }
  return { writable: used, interpreter: programs.length > 0 };
}
