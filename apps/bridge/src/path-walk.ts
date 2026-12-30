// Follows a path one name at a time, as the system does, and shows every place it goes through. realpath() gives only
// the end: when /safe/a is a link to /writable/b and that one to /safe/c, both ends look safe, and who can change
// /writable decides what runs.
import { constants } from 'node:fs';
import { access, lstat, open, readlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { sameName } from './launch-paths.ts';

export interface PlaceStats { dev: bigint; ino: bigint; mode: bigint; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }
/** The reads a check does, each for one place. */
export interface Disk {
  lstat(path: string): Promise<PlaceStats>;
  readlink(path: string): Promise<string>;
  /** The first headBytes of a file, as text. */
  head(path: string): Promise<string>;
  /** May this user run it? */
  mayRun(path: string): Promise<boolean>;
}
export const headBytes = 1024;

/** Does not wait for the other end of a pipe, and follows no link: the caller gives the real path. */
async function head(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new CannotWalk('not a file');
    const { buffer, bytesRead } = await file.read(Buffer.alloc(headBytes), 0, headBytes, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}
export const realDisk: Disk = {
  lstat: path => lstat(path, { bigint: true }),
  readlink: path => readlink(path),
  head,
  mayRun: path => access(path, constants.X_OK).then(() => true, () => false),
};

/** The same disk, with each place looked at once however many walks go through it. */
export function readOnce(disk: Disk): Disk {
  const places = new Map<string, Promise<PlaceStats>>();
  const links = new Map<string, Promise<string>>();
  const kept = <T>(known: Map<string, Promise<T>>, path: string, read: () => Promise<T>) => {
    const answer = known.get(path) ?? read().catch((problem: unknown) => {
      // There was no answer in time. The next one may wait again, with a limit of its own.
      if (problem instanceof CannotWalk) known.delete(path);
      throw problem;
    });
    known.set(path, answer);
    return answer;
  };
  return {
    lstat: path => kept(places, path, () => disk.lstat(path)),
    readlink: path => kept(links, path, () => disk.readlink(path)),
    head: path => disk.head(path),
    mayRun: path => disk.mayRun(path),
  };
}

/** A folder, link or file on the way. No link is left in `path` before its last name. */
export interface Place { path: string; dev: bigint; ino: bigint }
export type Walked =
  | { end: 'found'; path: string; stats: PlaceStats }
  /** There is nothing at the path. `nearest` is the last place that does exist. `path`: where it would be, as far as the
   *  links are there. */
  | { end: 'missing'; nearest: string; path: string }
  | { end: 'stopped'; place: Place };

/** The walk did not get to an end: a place that cannot be read, or links that go round in a circle. */
export class CannotWalk extends Error {}

// More links than any system follows in one path (macOS 32, Linux 40).
const mostLinks = 40;
const codeOf = (problem: unknown) => (problem as NodeJS.ErrnoException).code ?? '';

/** Walks from / to `path`. `stop` sees each place before the walk goes on from it; when it says true, nothing behind that
 *  place is read. `..` goes up from where a link leads, as in the system. A program that tidies the text of a path first
 *  goes up from the link itself: the caller has to walk that path too. */
export async function walk(path: string, stop: (place: Place) => boolean, disk: Disk = realDisk): Promise<Walked> {
  if (!isAbsolute(path)) throw new CannotWalk('not an absolute path');
  const look = async (at: string) => {
    try {
      return await disk.lstat(at);
    } catch (problem) {
      if (['ENOENT', 'ENAMETOOLONG'].includes(codeOf(problem))) return null;
      throw new CannotWalk('a place on the way cannot be read', { cause: problem });
    }
  };
  const root = await look('/');
  if (root === null) throw new CannotWalk('no root folder');
  const rootPlace = { path: '/', dev: root.dev, ino: root.ino };
  if (stop(rootPlace)) return { end: 'stopped', place: rootPlace };

  const names = path.split('/').reverse();
  let links = 0;
  let here = '/';
  let stats = root;
  for (let name = names.pop(); name !== undefined; name = names.pop()) {
    if (name === '' || name === '.') continue;
    const next = join(here, name);
    const missing = { end: 'missing' as const, nearest: here, path: join(next, ...names.toReversed()) };
    if (!stats.isDirectory()) return missing;
    const found = await look(next);
    if (found === null) return missing;
    const place = { path: next, dev: found.dev, ino: found.ino };
    if (stop(place)) return { end: 'stopped', place };
    if (!found.isSymbolicLink()) {
      here = next;
      stats = found;
      continue;
    }
    if (++links > mostLinks) throw new CannotWalk('too many links');
    let target: string;
    try {
      target = await disk.readlink(next);
    } catch (problem) {
      throw new CannotWalk('a link on the way cannot be read', { cause: problem });
    }
    names.push(...target.split('/').reverse());
    if (isAbsolute(target)) {
      here = '/';
      stats = root;
    }
  }
  return { end: 'found', path: here, stats };
}

/** A folder the agent can write. `path` is its real path. The numbers are missing when nobody wrote them down. */
export interface WritableFolder { path: string; dev?: bigint | undefined; ino?: bigint | undefined }

const isAt = (place: Place) => (folder: WritableFolder) =>
  folder.dev === place.dev && folder.ino === place.ino || sameName(folder.path) === sameName(place.path);
/** For walk(): stops in the first of these folders. By number, for a folder with more than one name, and by name, for one
 *  that was made anew. A walk goes through every folder above a place, so the folder itself is enough. */
export const inAny = (folders: readonly WritableFolder[]) => (place: Place) => folders.some(isAt(place));
/** The one of these folders in which a walk with inAny() stopped. */
export const folderAt = (folders: readonly WritableFolder[], place: Place): WritableFolder => folders.find(isAt(place)) ?? place;
