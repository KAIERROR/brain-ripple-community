// What the settings of a server point to. pathPieces() says what may be a path; this file looks on the disk.
import { isAbsolute, resolve } from 'node:path';

import { mentions, pathPieces, type Home } from './launch-paths.ts';
import { folderAt, inAny, readOnce, realDisk, walk, type Disk, type WritableFolder } from './path-walk.ts';

/** A part of how a server starts. `name` is the number of an argument, counted from 1, the name of
 *  a variable, or the place of a cache or settings file in the home folder. */
export interface Part { kind: 'program' | 'interpreter' | 'argument' | 'variable' | 'working_folder' | 'package_cache' | 'package_settings'; name: string }
/** An argument, what a script passes to its interpreter, or the value of a variable. The text can be a key: do not show it. */
export interface Setting extends Part { text: string }
/** A file or folder that is there. `path` is how the setting gives it, `real` is where the links on the way lead. */
export interface Target { setting: Setting; path: string; real: string; folder: boolean }
/** `writable` is the folder the agent can write that the first of the settings leads into, or null when none does. */
export type Pointed = { writable: WritableFolder; setting: Setting } | { writable: null; targets: Target[] };

// `node build/server` runs build/server.js, also when there is a folder with the name server.
const endings = ['', '.js', '.cjs', '.mjs', '.json', '.node', '.ts', '.py'];
const goesUp = /(?:^|\/)\.\.(?:\/|$)/;

/** A path as the system walks it, and as a program walks it that tidies the text first. After a link, `..` is another
 *  folder for each. */
function waysToRead(base: string, piece: string) {
  const joined = isAbsolute(piece) ? piece : base + '/' + piece;
  return goesUp.test(joined) ? [joined, resolve(joined)] : [resolve(joined)];
}

/** Everything the settings point to, from `cwd` and from each folder that one of them names: `--directory /a` with
 *  `b/run.py` is /a/b/run.py. Only one round: what is found from such a folder is not a new place to start from. Throws
 *  CannotWalk when a place cannot be read. */
export async function targetsOf(settings: readonly Setting[], cwd: string, home: Home, folders: readonly WritableFolder[], disk: Disk = realDisk): Promise<Pointed> {
  for (const setting of settings) {
    const named = folders.find(folder => mentions(setting.text, folder.path, home));
    if (named) return { writable: named, setting };
  }

  const once = readOnce(disk);
  const targets: Target[] = [];
  /** Adds what is there to the targets. When the way goes through a folder the agent can write, gives that folder. */
  const leadsIn = async (setting: Setting, base: string, piece: string) => {
    for (const way of waysToRead(base, piece)) {
      for (const path of endings.map(ending => way + ending)) {
        const walked = await walk(path, inAny(folders), once);
        if (walked.end === 'stopped') return folderAt(folders, walked.place);
        if (walked.end === 'found') targets.push({ setting, path, real: walked.path, folder: walked.stats.isDirectory() });
      }
    }
    return null;
  };

  const pieces = settings.flatMap(setting => [...pathPieces(setting.text, home)].map(piece => ({ setting, piece })));
  for (const { setting, piece } of pieces) {
    const folder = await leadsIn(setting, cwd, piece);
    if (folder) return { writable: folder, setting };
  }
  const relative = pieces.filter(({ piece }) => !isAbsolute(piece));
  for (const base of new Set(targets.filter(target => target.folder).map(target => target.path))) {
    for (const { setting, piece } of relative) {
      const folder = await leadsIn(setting, base, piece);
      if (folder) return { writable: folder, setting };
    }
  }
  return { writable: null, targets };
}
