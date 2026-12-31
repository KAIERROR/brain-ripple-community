// A program that is itself out of the agent's reach still loads code from the folders around it. This file finds those
// folders, and says whether the agent can write to a part of them.
import { dirname } from 'node:path';

import { CannotWalk, folderAt, inAny, walk, type Disk, type Place, type WritableFolder } from './path-walk.ts';

/** A file or folder that a server uses. `path` is how the settings give it, `real` is where the links lead. */
export interface Used { path: string; real: string; folder: boolean }

const projectMarks = ['package.json', 'pyproject.toml', 'setup.py', '.venv', '.git'];
const dataName = /\.(?:db|sqlite3?|csv|tsv|txt|md|pdf|png|jpe?g|gif|webp|xlsx|docx|pptx|jsonl|parquet)$/i;
/** Folders that many programs share. They are nobody's project, and to name one is not to use all that is in it. The
 *  home folder and the temporary folder are the others. */
export const sharedFolders = ['/', '/Users', '/opt/homebrew', '/usr/local', '/Applications', '/tmp'];

const nowhere = () => false;

/** Every folder above a path, the nearest first and / last. */
function foldersAbove(path: string) {
  const above: string[] = [];
  let folder = path;
  do {
    folder = dirname(folder);
    above.push(folder);
  } while (folder !== '/');
  return above;
}

/** A folder the agent can write. `above` has that folder and each one it is in. */
export interface Located { folder: WritableFolder; above: readonly WritableFolder[] }
/** Looks where the folders are. One that does not answer must not stop the servers that have nothing to do with it: its
 *  path has no links, so the names in it say where it is. */
export const locate = (folders: readonly WritableFolder[], disk: Disk): Promise<Located[]> => Promise.all(folders.map(async folder => {
  const above: WritableFolder[] = [];
  try {
    await walk(folder.path, place => { above.push(place); return false; }, disk);
  } catch (problem) {
    if (!(problem instanceof CannotWalk)) throw problem;
    above.push(folder, ...foldersAbove(folder.path).map(path => ({ path })));
  }
  return { folder, above };
}));

/** Gives a folder the agent can write that `used` loads from, or null when there is none. For what is not in one of
 *  those folders itself: the caller has walked to it. `shared` is sharedFolders with the home folder and the temporary folder. */
export async function projectCheck(located: readonly Located[], shared: readonly string[], disk: Disk) {
  const placeOf = async (path: string): Promise<Place | null> => {
    const walked = await walk(path, nowhere, disk);
    return walked.end === 'found' ? { path: walked.path, dev: walked.stats.dev, ino: walked.stats.ino } : null;
  };

  const folders = located.map(({ folder }) => folder);
  /** The first of the folders that is in `place`, or null. */
  const writableIn = (place: Place) => located.find(({ above }) => inAny(above)(place))?.folder ?? null;

  const sharedPlaces: Place[] = [];
  for (const path of shared) {
    const place = await placeOf(path);
    if (place) sharedPlaces.push(place);
  }
  const isShared = inAny(sharedPlaces);

  /** The outermost folder above a file with a mark of a project, or else the folder of the file. The outermost, because
   *  a `dist` often has a package.json of its own. Null when the file is right in a shared folder. */
  const projectOf = async (path: string) => {
    let project: Place | null = null;
    for (const folder of foldersAbove(path)) {
      const place = await placeOf(folder);
      if (place === null) continue;
      if (isShared(place)) break;
      project ??= place;
      for (const mark of projectMarks) {
        if (await placeOf(folder + '/' + mark)) project = place;
      }
    }
    return project;
  };

  /** Node looks in the node_modules of every folder above, a shared one too. For a folder, first in its own. */
  const writableModules = async (path: string, isFolder: boolean) => {
    for (const above of isFolder ? [path, ...foldersAbove(path)] : foldersAbove(path)) {
      const modules = await walk(above + '/node_modules', inAny(folders), disk);
      if (modules.end === 'stopped') return folderAt(folders, modules.place);
      const inside = modules.end === 'found' ? writableIn({ path: modules.path, dev: modules.stats.dev, ino: modules.stats.ino }) : null;
      if (inside) return inside;
    }
    return null;
  };

  /** A document or a database, and not a program with such a name. */
  const isData = async ({ path, real }: Used) => {
    if (!dataName.test(path) || !dataName.test(real)) return false;
    const file = await walk(real, nowhere, disk);
    if (file.end !== 'found' || !file.stats.isFile() || (file.stats.mode & 0o111n) !== 0n) return false;
    try {
      return !(await disk.head(real)).startsWith('#!');
    } catch {
      return false;
    }
  };

  /** `mayBeData`: a data file is only opened, so what is next to it does not count. */
  return async (used: Used, mayBeData = false): Promise<WritableFolder | null> => {
    if (used.folder) {
      const place = await placeOf(used.real);
      const inside = place && !isShared(place) ? writableIn(place) : null;
      if (inside) return inside;
    } else {
      if (mayBeData && await isData(used)) return null;
      // Python finds its .venv by the name in the settings, Node its packages by the real one.
      for (const path of new Set([used.path, used.real])) {
        const project = await projectOf(path);
        const inside = project && writableIn(project);
        if (inside) return inside;
      }
    }
    for (const path of new Set([used.path, used.real])) {
      const modules = await writableModules(path, used.folder);
      if (modules) return modules;
    }
    return null;
  };
}
