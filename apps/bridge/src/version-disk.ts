// What command-versions.ts does on the disk: it lists a folder, copies files without using more space, and removes what
// it kept. A command may change the same folder meanwhile, and what a path led to a moment ago may be somewhere else by
// now. So the folders in it are read by their numbers, and cp can read only there, in the copy and in the system. A path in
// the copy or the kept versions is checked first: nothing goes on below what is not a real folder.
import type { BigIntStats } from 'node:fs';
import { lstat, readdir, readlink, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';

import { execPath, spawnPath } from './exec.ts';
import { foldersToCheck } from './local-scope.ts';

type Numbers = Pick<BigIntStats, 'dev' | 'ino'>;

export interface CopyDisk {
  /** A path that leads to the file with these numbers, also when `path` leads elsewhere by now. */
  place: (at: Numbers, path: string) => string;
  /** Whether a copy of `folder` in `bases` uses no space of its own. */
  shares: (folder: string, bases: string) => Promise<boolean>;
  /** The bytes that are free where `path` is. */
  free: (path: string) => Promise<number>;
  /** Copies `names` of the folder `from` into the folder `to`, a link as a link. Says nothing about what is missing.
   *  Settles only when nothing is copied any more, also when `signal` stops it. `only`: it reads files only in `root`, in
   *  `base` and in the folders of the system, and writes only in `base`, wherever a link in them leads. */
  copy: (from: string, names: readonly string[], to: string, signal: AbortSignal, only: { root: string; base: string }) => Promise<void>;
  /** False: the contents may not be on this disk (a cloud service keeps them). */
  whole: (found: BigIntStats) => boolean;
  /** Takes the lock of the Finder off a file, or off a folder and all that is in it, and there the rules too that do not
   *  let a folder be deleted. */
  unlock: (path: string, tree: boolean) => Promise<void>;
}

/** The type that statfs gives for APFS. Any other number: nothing is promised. */
const apfs = 26;
/** Every other disk is in /Volumes. Not even looked at: one that went away may not answer. */
const otherDisk = /^\/volumes\//i;

/**
 * What the programs of a copy may do. cp goes by paths inside the folder that it copies, and one of them may be a link by
 * the time it gets there. The system itself is open for reading, or no program starts.
 */
const copyRules = `(version 1)
(allow default)
(deny network*)
(deny file-write* (subpath "/"))
(deny file-read-data file-read-xattr (subpath "/"))
(allow file-read-data file-read-xattr (literal "/") (subpath "/bin") (subpath "/usr") (subpath "/System") (subpath "/private/var/db")
  (subpath (param "ROOT")) (subpath (param "BASE")))
(allow file-write* (subpath (param "BASE")))`;

/** Takes the rules off the folders in `at`: those of the Mac for some folders do not let anybody delete them. */
const withoutRules = (at: readonly string[]) => ['/usr/bin/find', ...at, '-type', 'd', '-acl', '-exec', '/bin/chmod', '-h', '-N', '{}', '+'];

export const macDisk: CopyDisk = {
  place: ({ dev, ino }) => '/.vol/' + String(dev) + '/' + String(ino),
  shares: async (folder, bases) => {
    if (otherDisk.test(folder)) return false;
    const [of, to, { type }] = await Promise.all([stat(folder), stat(bases), statfs(folder)]);
    return of.dev === to.dev && type === apfs;
  },
  free: async (path) => {
    const { bavail, bsize } = await statfs(path);
    return bavail * bsize;
  },
  copy: async (from, names, to, signal, { root, base }) => {
    const rules = ['-p', copyRules, '-D', 'ROOT=' + root, '-D', 'BASE=' + await realpath(base)];
    const run = (program: readonly string[], cwd: string) => new Promise<void>((resolve) => {
      if (signal.aborted) { resolve(); return; }
      const child = spawnPath('/usr/bin/sandbox-exec', [...rules, ...program], { cwd, env: {}, stdio: 'ignore' });
      const stop = () => { child.kill('SIGKILL'); };
      const done = () => { signal.removeEventListener('abort', stop); resolve(); };
      signal.addEventListener('abort', stop, { once: true });
      child.once('close', done);
      child.once('error', () => { if (child.pid === undefined) done(); });
    });
    const own = names.map(name => './' + name);
    // -c: the copy shares its space with the file. -P: never what a link leads to. -p: the time and the rights too.
    await run(['/bin/cp', '-cRPp', ...own, to + '/'], from);
    await run(withoutRules(own), to);
  },
  whole: ({ blocks, size }) => blocks > 0n || size === 0n,
  unlock: async (path, tree) => {
    await execPath('/usr/bin/chflags', [...(tree ? ['-R'] : ['-h']), 'nouchg,nouappnd', path], { env: {}, timeout: 60_000 });
    const [find = '', ...rest] = withoutRules([path]);
    if (tree) await execPath(find, rest, { env: {}, timeout: 60_000 });
  },
};

/** On any other system there is none, and the card never says that anything is kept. */
export const copyDisk = process.platform === 'darwin' ? macDisk : undefined;

export interface Entry extends Numbers {
  kind: 'file' | 'folder' | 'link';
  size: bigint;
  mtime: bigint;
  ctime: bigint;
  mode: number;
  /** Where a link leads. */
  target?: string;
}

export interface Listing {
  /** By path inside the folder. A folder comes before what is in it. */
  entries: Map<string, Entry>;
  /** The folder itself; undefined when there is none any more. */
  top: Numbers | undefined;
  /** Folders that cannot be copied in one go, because something in them is left out or they would be read only. */
  mixed: Set<string>;
  /** What could not be looked at, so nobody knows whether it changed. */
  unread: string[];
  /** Something in the folder cannot be kept. */
  partial: boolean;
}

export class TooMany extends Error {}

export const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const codeOf = (problem: unknown) => (problem as NodeJS.ErrnoException).code ?? '';
const isGone = (problem: unknown) => ['ENOENT', 'ENOTDIR'].includes(codeOf(problem));
const isLocked = (problem: unknown) => ['EPERM', 'EACCES'].includes(codeOf(problem));

export async function inBatches<T>(all: readonly T[], size: number, work: (each: T) => Promise<unknown>) {
  for (let at = 0; at < all.length; at += size) await Promise.all(all.slice(at, at + size).map(work));
}

/** A path that would not fit once the folders of the kept files come before it. */
const longestPath = 750;

function entryOf(found: BigIntStats): Entry | undefined {
  const kind = found.isFile() ? 'file' : found.isDirectory() ? 'folder' : found.isSymbolicLink() ? 'link' : undefined;
  return kind && { kind, dev: found.dev, ino: found.ino, size: found.size, mtime: found.mtimeNs, ctime: found.ctimeNs,
    mode: Number(found.mode) & 0o7777 };
}

const isStill = (path: string, { dev, ino }: Numbers) =>
  lstat(path, { bigint: true }).then(found => found.dev === dev && found.ino === ino, () => false);

/**
 * Everything in `root` except node_modules, sockets and the like, and the folders in `closed`. Throws TooMany for more
 * than `most`, and when `signal` ends.
 */
export async function list(root: string, closed: ReadonlySet<string>, disk: CopyDisk, signal: AbortSignal, most = Infinity): Promise<Listing> {
  const listing: Listing = { entries: new Map(), top: undefined, mixed: new Set(), unread: [], partial: false };
  const top = await lstat(root, { bigint: true }).catch((problem: unknown) => {
    if (isGone(problem)) return undefined;
    throw problem;
  });
  if (!top?.isDirectory()) return listing;
  listing.top = { dev: top.dev, ino: top.ino };
  const mix = (path: string) => { listing.mixed.add(path); };

  const look = async (path: string, at: Numbers) => {
    const real = disk.place(at, join(root, path));
    let names: string[];
    try {
      names = await readdir(real);
    } catch (problem) {
      // Still there, but its number leads nowhere: it is not empty, it could not be read.
      if (!isGone(problem) || await isStill(join(root, path), at)) listing.unread.push(path);
      return [];
    }
    return await Promise.all(names.map(async (name): Promise<[string, Entry] | undefined> => {
      const own = path === '' ? name : path + '/' + name;
      try {
        const found = await lstat(join(real, name), { bigint: true });
        const entry = entryOf(found);
        if (!entry || (entry.kind === 'folder' && (name === 'node_modules' || closed.has(join(root, own))))) {
          mix(path);
          return undefined;
        }
        if (found.dev !== top.dev || Buffer.byteLength(own) > longestPath
          || (entry.kind === 'file' && (!disk.whole(found) || (entry.mode & 0o444) === 0))) {
          listing.partial = true;
          mix(path);
          return undefined;
        }
        if (entry.kind === 'link') entry.target = await readlink(join(real, name));
        if (entry.kind === 'folder' && (entry.mode & 0o700) !== 0o700) mix(own);
        return [own, entry];
      } catch (problem) {
        if (!isGone(problem)) listing.unread.push(own);
        return undefined;
      }
    }));
  };

  for (let level: [string, Numbers][] = [['', top]]; level.length > 0;) {
    const next: [string, Numbers][] = [];
    for (let at = 0; at < level.length; at += 16) {
      signal.throwIfAborted();
      for (const each of (await Promise.all(level.slice(at, at + 16).map(([path, numbers]) => look(path, numbers)))).flat()) {
        if (!each) continue;
        listing.entries.set(...each);
        if (each[1].kind === 'folder') next.push(each);
      }
      if (listing.entries.size > most) throw new TooMany();
    }
    level = next;
  }
  for (const path of [...listing.mixed, ...listing.unread]) for (let up = path; up !== ''; up = parentOf(up)) mix(up);
  return listing;
}

/** Whether `now` may hold something else than `before`. A folder counts for itself, not for what is in it. */
export function differs(before: Entry, now: Entry) {
  if (before.kind !== now.kind) return true;
  if (before.kind === 'folder') return before.mode !== now.mode;
  if (before.kind === 'link') return before.target !== now.target;
  // The number and the time of the last change of any kind: a command can put the other two back.
  return before.size !== now.size || before.mtime !== now.mtime || before.ino !== now.ino || before.ctime !== now.ctime;
}

/** Something in a base is not the folder that it should be, so a path through it may lead out of the base. */
export class LeadsAway extends Error {}

/**
 * The path of the folder `path` in the folder `top`, for whatever goes on in there. Throws when one of the folders on
 * the way (foldersToCheck) or `path` is not a real folder: through a link it would be the files of somebody else.
 */
export async function folderIn(top: string, path: string) {
  const above: string[] = [];
  for (let up = path; up !== ''; up = parentOf(up)) above.unshift(up);
  for (const each of [...foldersToCheck(top), ...above.map(under => join(top, under))]) {
    if (!(await lstat(each)).isDirectory()) throw new LeadsAway();
  }
  return join(top, path);
}

/** The path of `path` in the folder `top`, for whatever moves or deletes it. It may be a link, and nothing above it. */
export async function placeIn(top: string, path: string) {
  await folderIn(top, parentOf(path));
  return join(top, path);
}

/** Whether the copy at `path` is what was listed. It may not be: the file, or a folder above it, changed meanwhile. */
async function isCopyOf(path: string, entry: Entry) {
  try {
    const found = await lstat(path, { bigint: true });
    if (entry.kind === 'folder') return found.isDirectory();
    if (entry.kind === 'link') return found.isSymbolicLink() && await readlink(path) === entry.target;
    return found.isFile() && found.size === entry.size && found.mtimeNs === entry.mtime;
  } catch {
    return false;
  }
}

/**
 * Compares what was copied to the folder `at` in `top` with what was listed, once the copy has ended: a folder in `copied`
 * comes before what is in it. In a folder that is not right nothing is looked at, and all of it counts as wrong. `outermost`: the wrong ones
 * that are in a right folder.
 */
export async function compareCopies(top: string, at: string, copied: readonly [string, Entry][]) {
  const folder = await folderIn(top, at);
  const wrong = new Set<string>();
  const outermost: string[] = [];
  const levels: [string, Entry][][] = [];
  for (const each of copied) (levels[each[0].split('/').length] ??= []).push(each);
  // Some are not there: all that is new may be in a folder that was copied before.
  for (const level of levels.filter(Boolean)) {
    await inBatches(level, 64, async ([path, entry]) => {
      if (wrong.has(parentOf(path))) wrong.add(path);
      else if (!await isCopyOf(join(folder, path), entry)) {
        wrong.add(path);
        outermost.push(path);
      }
    });
  }
  return { wrong, outermost };
}

/** Letters of names in one call of cp; the system takes about ten times as many. */
const mostLetters = 100_000;

/** Copies `paths` of the folder `root` to the same places in `to`, the folder `at` in `top`. A folder in `paths` is copied
 *  with all that is in it. */
export async function copyAll(root: string, listing: Listing, paths: readonly string[], to: { top: string; at: string }, disk: CopyDisk,
  signal: AbortSignal) {
  const calls: { folder: string; names: string[]; letters: number }[] = [];
  const latest = new Map<string, (typeof calls)[number]>();
  for (const path of paths) {
    const [folder, name] = [parentOf(path), nameOf(path)];
    const letters = Buffer.byteLength(name) + 3;
    let call = latest.get(folder);
    if (!call || call.letters + letters > mostLetters) {
      call = { folder, names: [], letters: 0 };
      latest.set(folder, call);
      calls.push(call);
    }
    call.names.push(name);
    call.letters += letters;
  }
  let failed: unknown;
  const work = async () => {
    for (let call = calls.pop(); call; call = calls.pop()) {
      const at = call.folder === '' ? listing.top : listing.entries.get(call.folder);
      try {
        const into = await folderIn(to.top, call.folder === '' ? to.at : to.at + '/' + call.folder);
        if (at) await disk.copy(disk.place(at, join(root, call.folder)), call.names, into, signal, { root, base: join(to.top, to.at) });
      } catch (problem) { failed ??= problem; }
      if (signal.aborted || failed !== undefined) return;
    }
  };
  // Every one has ended after this, also when another failed: what is copied is compared and deleted next.
  await Promise.all([work(), work(), work(), work()]);
  signal.throwIfAborted();
  if (failed !== undefined) throw failed as Error;
}

/** rename, also for a locked file. `tree`: a folder, so that nothing in it stays locked either. */
export async function move(from: string, to: string, tree: boolean, disk: CopyDisk) {
  if (tree) await disk.unlock(from, true).catch(() => undefined);
  try {
    await rename(from, to);
  } catch (problem) {
    if (!isLocked(problem)) throw problem;
    await disk.unlock(from, tree);
    await rename(from, to);
  }
}

/** rm, also for what is locked. */
export async function removeAll(path: string, disk = copyDisk) {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (problem) {
    if (!disk || !isLocked(problem)) throw problem;
    await disk.unlock(path, true);
    await rm(path, { recursive: true, force: true });
  }
}

/** The same for `path` in the folder `top`. */
export async function removeIn(top: string, path: string, disk = copyDisk) { await removeAll(await placeIn(top, path), disk); }
