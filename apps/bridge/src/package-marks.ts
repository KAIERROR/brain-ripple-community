// npm, uv and pnpm start programs from four places in the home folder, and two files there say where they get them. What
// the agent could once write there stays after the folder is taken back, so each of the six keeps a mark. A new file in
// the place of the old one proves nothing: an editor saves that way. The mark goes only when the Bridge itself sees that
// the place is empty, after the last moment in which the agent could write there.
import { mkdirSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { diskInTime } from './disk-slots.ts';
import type { FolderNumbers, FolderRow } from './folder-notes.ts';
import { packageCaches, packageSettings, type User } from './launch-check.ts';
import { sameName } from './launch-paths.ts';
import { locate } from './launch-projects.ts';
import { CannotWalk, inAny, readOnce, realDisk, walk, type Disk, type WritableFolder } from './path-walk.ts';
import { readSmall, saveSmall } from './small-files.ts';

/** In the home folder. */
export const packagePlaces: readonly string[] = [...packageCaches, ...packageSettings];
const marksFile = z.object({
  kind: z.literal('packages'),
  /** The ids of the folders that were looked at. One that is missing here is looked at before the next start. */
  folders: z.string().array(),
  marked: z.string().array(),
  /** Where a place was when the Bridge saw nothing there, and the folders that the agent could write until then. */
  emptied: z.object({ place: z.string(), path: z.string(), folders: z.string().array() }).array(),
});
type Marks = Pick<z.output<typeof marksFile>, 'folders' | 'marked' | 'emptied'>;
type Given = FolderRow & { numbers?: FolderNumbers };

const lookMs = 2000;

// Nothing can ever be behind a path that starts with this, so such a folder is only known by its numbers.
const nowhere = '/dev/null';
/** The folder as a person knows it, from what wasWritable() gave. */
export const shownPath = (path: string) => (path.startsWith(nowhere + '/') ? path.slice(nowhere.length) : path);

/** The path is the folder, or in it. */
const covers = (folder: string, path: string) =>
  sameName(path) === sameName(folder) || sameName(path).startsWith(folder === '/' ? '/' : sameName(folder) + '/');
function orUnseen(problem: unknown): null {
  if (problem instanceof CannotWalk) return null;
  throw problem;
}
/** By the path, and by the numbers: a folder that got another name is still found. */
const waysTo = (rows: readonly Given[]): WritableFolder[] =>
  rows.flatMap(({ path, numbers }) => [{ path }, ...(numbers ? [{ path, ...numbers }] : [])]);

/** `dir`: where the notes of the folders are. */
export function packageMarks({ dir, user, disk = realDisk }: { dir: string; user: User; disk?: Disk }) {
  const file = join(dir, 'packages.json');
  const inTime = () => {
    const until = AbortSignal.timeout(lookMs);
    return readOnce(diskInTime(() => until, disk));
  };

  /** A damaged file marks everything. Throws when it cannot be read. */
  function read(): Marks {
    const text = readSmall(file);
    if (text === null) return { folders: [], marked: [], emptied: [] };
    try {
      return marksFile.parse(JSON.parse(text));
    } catch {
      return { folders: [], marked: [...packagePlaces], emptied: [] };
    }
  }
  /** Read, changed and saved without a pause. */
  function change(next: (marks: Marks) => Marks) {
    const { folders, marked, emptied } = next(read());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    saveSmall(file, JSON.stringify({ kind: 'packages', folders: [...new Set(folders)], marked: [...new Set(marked)], emptied }) + '\n');
  }
  const add = (ids: readonly string[], places: readonly string[]) => {
    change(({ folders, marked, emptied }) => ({ folders: [...folders, ...ids], marked: [...marked, ...places],
      // The same folder can be given again.
      emptied: emptied.map(one => ({ ...one, folders: one.folders.filter(id => !ids.includes(id)) })) }));
  };
  const homesOf = async () => [...new Set([user.dir, await realpath(user.dir).catch(() => user.dir)])];

  /** The places that lead through one of the folders, or have one in them. `unseen`: those that cannot be looked at. */
  async function reached(folders: readonly WritableFolder[]): Promise<{ places: string[]; unseen: string[] }> {
    if (folders.length === 0) return { places: [], unseen: [] };
    const own = inTime();
    const located = await locate(folders, own);
    // The agent can make such a folder again, and the place in it.
    const absent = (await Promise.all(folders.map(async ({ path }) => {
      const walked = await walk(path, () => false, own).catch(orUnseen);
      return walked === null ? [path] : walked.end === 'missing' ? [walked.path] : [];
    }))).flat();
    const hits = await Promise.all(packagePlaces.map(async place => {
      const walked = await walk(user.dir + '/' + place, inAny(folders), own).catch(orUnseen);
      if (walked === null) return null;
      if (walked.end === 'stopped') return true;
      if (walked.end === 'missing') return absent.some(path => covers(path, walked.path) || covers(walked.path, path));
      const there = { path: walked.path, dev: walked.stats.dev, ino: walked.stats.ino };
      return located.some(({ above }) => inAny(above)(there));
    }));
    return { places: packagePlaces.filter((_, index) => hits[index]), unseen: packagePlaces.filter((_, index) => hits[index] === null) };
  }

  /** Those of the places that are there, and that a link leads to a folder that the agent could write once, or to one
   *  that has it in it. Without a link the path proves nothing, as in wasWritable(): only the marks say it. Nor does what
   *  was made anew where the Bridge had seen nothing. Throws when one cannot be looked at. */
  async function linked(places: readonly string[], once: readonly Given[]): Promise<string[]> {
    if (once.length === 0) return [];
    const own = inTime();
    const folders = once.map(({ id, path, numbers }) => ({ id, folder: { path, ...numbers } }));
    const located = await locate(folders.map(({ folder }) => folder), own);
    const homes = await homesOf();
    const isLinked = await Promise.all(places.map(async place => {
      const onTheWay = (path: string) => homes.some(home => covers(path, join(home, place)));
      const ids = new Set<string>();
      const walked = await walk(user.dir + '/' + place, at => {
        for (const { id, folder } of folders) {
          // One that was moved to be on the way is found by its numbers.
          if (onTheWay(at.path) ? !onTheWay(folder.path) && inAny([folder])(at) : inAny([folder])(at) || covers(folder.path, at.path)) ids.add(id);
        }
        return false;
      }, own);
      if (walked.end !== 'found') return false;
      const there = { path: walked.path, dev: walked.stats.dev, ino: walked.stats.ino };
      if (!onTheWay(there.path)) {
        for (const [index, { id }] of folders.entries()) if (inAny(located[index]?.above ?? [])(there)) ids.add(id);
      }
      const anew = read().emptied.find(one => one.place === place && sameName(one.path) === sameName(there.path));
      return [...ids].some(id => !anew?.folders.includes(id));
    }));
    return places.filter((_, index) => isLinked[index]);
  }

  /** Where the place would be, when nothing is there, not even a link. Null: there is something. What cannot be read, or is
   *  behind a link that leads nowhere, may still be there. */
  async function goneFrom(place: string): Promise<string | null> {
    const own = inTime();
    let at = user.dir;
    try {
      await own.lstat(at);
      for (const name of place.split('/')) {
        at += '/' + name;
        const stats = await own.lstat(at).catch((problem: unknown) => {
          if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw problem;
        });
        if (stats === null) return await walk(user.dir + '/' + place, () => false, own).then(walked => walked.end === 'missing' ? walked.path : null);
        if (stats.isSymbolicLink() && (await walk(at, () => false, own)).end !== 'found') return null;
      }
    } catch {
      return null;
    }
    return null;
  }

  return {
    /** These folders for `before` of checkLaunch. In a package place the path proves nothing: a person who deletes the
     *  place and has it made again gets the same path, and until then the mark counts. A folder moved from there does. */
    async wasWritable(rows: readonly Given[]): Promise<WritableFolder[]> {
      const places = (await homesOf()).flatMap(home => packagePlaces.map(place => sameName(join(home, place))));
      return waysTo(rows).flatMap(folder => {
        const name = sameName(folder.path);
        if (!places.some(place => name === place || name.startsWith(place + '/'))) return [folder];
        return folder.dev === undefined ? [] : [{ ...folder, path: nowhere + folder.path }];
      });
    },
    /** Before a folder is given to write. The result writes the marks down, and throws when that fails. */
    async beforeGiving(folder: { path: string; numbers: FolderNumbers }): Promise<(id: string) => void> {
      const { places, unseen } = await reached(waysTo([{ id: '', ...folder }]));
      return id => { add([id], [...places, ...unseen]); };
    },
    /** The places that still have a mark. `ever`: every folder that the agent could write, now or before. `now`: what it
     *  or a run that goes on can write now, without what every sandbox may write. `noneGiven`: no folder was given since
     *  `now` was read. Throws when a place cannot be looked at, or a mark not written. */
    async left(ever: readonly Given[], now: readonly WritableFolder[], noneGiven: () => boolean): Promise<string[]> {
      const { folders } = read();
      const missing = ever.filter(({ id }) => !folders.includes(id));
      if (missing.length > 0) {
        const { places, unseen } = await reached(waysTo(missing));
        add(missing.map(({ id }) => id), [...places, ...unseen]);
      }
      const marked = () => {
        const saved = read().marked;
        return packagePlaces.filter(place => saved.includes(place));
      };
      const unmarked = () => {
        const saved = marked();
        return packagePlaces.filter(place => !saved.includes(place));
      };
      // A person can make a link to such a folder at any time, also long after it was given.
      const still = await reached(now);
      const found = [...still.places, ...await linked(unmarked(), ever)].filter(place => unmarked().includes(place));
      if (found.length > 0) add([], found);
      if (still.unseen.some(place => unmarked().includes(place))) throw new CannotWalk('a package place cannot be looked at');
      for (const place of marked()) {
        const path = still.places.includes(place) ? null : await goneFrom(place);
        if (path === null || !noneGiven()) continue;
        change(({ folders: known, marked: saved, emptied }) => ({ folders: known, marked: saved.filter(one => one !== place),
          emptied: [...emptied.filter(one => one.place !== place), { place, path, folders: known }] }));
      }
      return marked();
    },
  };
}

