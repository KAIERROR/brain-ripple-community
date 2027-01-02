// Which files git keeps its own data in. File tools leave them alone; a commit is made with a command.
import { lstat, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';

import { plainName } from './protected-names.ts';

const there = (path: string) => lstat(path).then(() => true, () => false);
/** What cannot be looked at counts as there: only a sure "no" is one. */
const mayBeThere = (path: string) => lstat(path).then(() => true,
  (problem: unknown) => !['ENOENT', 'ENOTDIR'].includes((problem as NodeJS.ErrnoException).code ?? ''));

/** A folder that git takes for a repository's data: `HEAD`, with `objects` and `refs` beside it or a `commondir` that
 *  says where those are. Submodules, work trees and `--separate-git-dir` keep theirs in a folder of any name. */
async function isRepository(has: (name: string) => Promise<boolean>) {
  if (!await has('HEAD')) return false;
  return await has('commondir') || (await has('objects') && await has('refs'));
}
export const holdsRepository = (folder: string) => isRepository(name => there(join(folder, name)));

/** Folders of git's own in a repository's data. No work tree is looked for in one. */
const gitFolders = new Set(['hooks', 'info', 'objects', 'refs', 'logs', 'modules', 'worktrees', 'branches', 'lfs', 'rebase-merge',
  'rebase-apply', 'sequencer', 'remotes', 'reftable', 'rr-cache']);

const named = (path: string) => plainName(path).split(sep).includes('.git');

/** The parts of a repository's data that file tools were let write, or ask to write now, and how often. Each counts as
 *  there, so nothing puts the last part in, also not writes at the same time or of two runs. */
const given = new Map<string, number>();
/** What a file at `real` would add to a repository's data, in any of the folders above it. */
function partsIn(real: string) {
  const parts: string[] = [];
  for (let at = plainName(real); at !== dirname(at); at = dirname(at)) {
    if (['head', 'commondir', 'objects', 'refs'].includes(basename(at))) parts.push(at);
  }
  return parts;
}

/** Whether `real` lies in, or is, a folder that holds a repository's data once `real` is there. Looked for up to the top
 *  of the disk. A work tree inside such a folder is not git's data, but the folders around that one are looked at too. */
async function inRepository(real: string) {
  let workTree = false; // one was seen between `place` and `real`
  let below = ''; // the name in `place` that leads to `real`
  for (let place = real; ; place = dirname(place)) {
    const has = async (name: string) => given.has(plainName(join(place, name))) || await mayBeThere(join(place, name));
    if (await isRepository(has) && (!workTree || gitFolders.has(below))) return true;
    if (place === dirname(place)) return false;
    workTree ||= await there(join(place, '.git'));
    below = plainName(basename(place));
  }
}

/** True when a file is git's own data: it is, or lies in, something named `.git` (in any spelling), or it lies in a folder
 *  that holds a repository's data, or would with this file. `written` is the path as the call gives it, `real` where that
 *  leads. Asked before a file tool writes there. */
export async function inGitData(written: string, real: string) {
  if ([written, real].some(named)) return true;
  const parts = partsIn(real);
  for (const part of parts) given.set(part, (given.get(part) ?? 0) + 1);
  const refused = await inRepository(real);
  if (refused) {
    for (const part of parts) {
      const others = (given.get(part) ?? 1) - 1;
      if (others) given.set(part, others);
      else given.delete(part);
    }
  }
  return refused;
}

/** True when the folder `real` is git's own data, or lies in it. */
export const isGitFolder = async (real: string) => named(real) || await inRepository(real);

/** The longest file of git's that is read here. */
const gitTextMax = 1_000_000;
/** What a small file of git's says, or null when there is none. Fails when it cannot be read as one. */
export async function gitText(path: string) {
  try {
    const found = await stat(path);
    if (!found.isFile() || found.size > gitTextMax) throw new Error('not a small file');
    return await readFile(path, 'utf8');
  } catch (problem) {
    if (['ENOENT', 'ENOTDIR'].includes((problem as NodeJS.ErrnoException).code ?? '')) return null;
    throw problem;
  }
}

/** `text` without the line ends after it. Walked back by hand: a pattern anchored at the end retries from every line end,
 *  slow on a long run of them. */
export function withoutLineEnd(text: string) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  return text.slice(0, end);
}

/** The path in a `.git` file (`gitdir: path`), or null when git would not take the file for one. */
export const gitdirOf = (text: string) => text.startsWith('gitdir: ') ? withoutLineEnd(text.slice('gitdir: '.length)) || null : null;

/** The names of the submodules in a `.gitmodules` or `config` file, also of one that is not cloned yet. */
export const submoduleNames = (text: string) => [...new Set(text.split('\n').filter(line => !/^\s*[#;]/.test(line)).flatMap(line =>
  [...line.matchAll(/\[\s*submodule(?:\s+"((?:[^"\\]|\\.)*)"\s*|\.([\w.-]+))\]/gi)]
    .map(([, quoted, dotted]) => quoted?.replace(/\\(.)/g, '$1') ?? dotted ?? '')))];
