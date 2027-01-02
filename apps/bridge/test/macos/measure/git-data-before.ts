// Which files git keeps its own data in. File tools leave them alone; a commit is made with a command.
import { lstat, readFile, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import { plainName } from '../../../src/protected-names.ts';

const there = (path: string) => lstat(path).then(() => true, () => false);

/** A folder that git takes for a repository's data: `HEAD`, with `objects` and `refs` beside it or a `commondir` that
 *  says where those are. Submodules, work trees and `--separate-git-dir` keep theirs in a folder of any name. */
export async function holdsRepository(folder: string) {
  if (!await there(join(folder, 'HEAD'))) return false;
  return await there(join(folder, 'commondir')) || (await there(join(folder, 'objects')) && await there(join(folder, 'refs')));
}

/** True when a file is git's own data: it is, or lies in, something named `.git` (in any spelling), or it lies in a folder
 *  that holds a repository's data. `written` is the path as the call gives it, `real` where that leads, inside `root`.
 *  A work tree inside such a folder is not git's data. */
export async function inGitData(root: string, written: string, real: string) {
  if ([written, real].some(path => plainName(path).split(sep).includes('.git'))) return true;
  for (let place = real; ; place = dirname(place)) {
    if (await holdsRepository(place)) return true;
    if (place === root || place === dirname(place) || await there(join(place, '.git'))) return false;
  }
}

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
