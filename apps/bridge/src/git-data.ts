// Which files git keeps its own data in. File tools leave them alone; a commit is made with a command.
import { lstat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import { plainName } from './protected-names.ts';

const there = (path: string) => lstat(path).then(() => true, () => false);

/** A folder that git takes for a repository's data: `HEAD`, with `objects` and `refs` beside it or a `commondir` that
 *  says where those are. Submodules, work trees and `--separate-git-dir` keep theirs in a folder of any name. */
async function holdsRepository(folder: string) {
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

