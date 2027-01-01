// The files that a command changes or deletes in the authorized folders, kept like those that Write and Edit change
// (keepOldVersion in folders.ts). Nobody knows beforehand what a command will touch, so where the disk and the limits
// allow it, a task has a copy of each folder it may write to: its base. Before and after each command the folder is
// compared with its base. What is not the same any more goes from the base to the kept versions first, and only then is
// the base brought up to date.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { inside, isSyncedCloud, versionStamp } from './folders.ts';
import { firstNotFolder, foldersToCheck } from './local-scope.ts';
import {
  compareCopies, copyAll, copyDisk, differs, folderIn, inBatches, LeadsAway, list, move, parentOf, placeIn, removeIn,
  type CopyDisk, type Entry, type Listing,
} from './version-disk.ts';

export const keptText = '這台電腦會先留一份授權資料夾裡被這個指令改掉或刪掉的檔案，至少 7 天（node_modules 除外）。';
export const notKeptText = '這個指令在授權資料夾裡改掉或刪掉的檔案，不會全部留下舊的。';
/** For a command that was not run because its card said that the files are kept, and they could not be. */
export const keepFailedText = 'This command was not run: the computer could not keep a copy of the files in the authorized folders first,'
  + ' as the approval card said. Nobody refused it. You may ask again; the new card will say that not everything is kept.';
export const takenBackText = 'This command was not run: a folder of this task was taken back or is read only now.';

/** A folder on the person's list, as the commands of this run get it. */
export interface KeeperFolder { id: string; path: string; writable: boolean }

export interface KeeperLimits {
  /** Files and folders, in all folders of the task together. */
  files: number;
  /** For the look before a card, and again for the first copy. */
  firstMs: number;
  /** For every later look before a command, for the copies after one, and for the last look. */
  laterMs: number;
  /** What has to be free on the disk, in bytes. */
  free: number;
}
export const keeperLimits: KeeperLimits = { files: 50_000, firstMs: 10_000, laterMs: 60_000, free: 10 * 1024 ** 3 };

export interface KeeperOptions {
  taskId: string;
  /** Where the kept versions are, and the bases. Both on the same disk, and closed for every command. */
  versions: string;
  bases: string;
  /** The folders when the task started, and the same ones as they are on the list now. */
  folders: readonly KeeperFolder[];
  now: () => Promise<readonly KeeperFolder[]>;
  /** The task was stopped. */
  signal: AbortSignal;
  disk?: CopyDisk | undefined;
  limits?: Partial<KeeperLimits> | undefined;
  synced?: ((path: string) => Promise<boolean>) | undefined;
}

/** `known`: what the base has, a folder before what is in it. The folder above each one is there too, and is a real one. */
interface Root { id: string; path: string; known: Map<string, Entry> }

/** One set of changes, in <versions>/<folder id>/<time>.json. The files are in the folder <time> next to it. */
export interface KeptManifest {
  version: 1;
  task: string;
  at: string;
  /** The commands that may have done it: none when it happened between commands. */
  commands: string[];
  /** Only one command ran in that time. */
  sure: boolean;
  /** The whole base, since the last look did not succeed: most files in it may be the same as those in the folder. */
  whole?: true;
  /** `gone`: nothing of that kind is there any more. `mode`: its rights, which a kept folder may not have. */
  entries: { path: string; kind: Entry['kind']; mode: number; gone: boolean }[];
}

const ownerFile = 'owner.json';
/** A base that is no longer needed, but not deleted yet. */
const doneEnd = '.done';
/** The bases of the tasks that run in this Bridge. */
const inUse = new Set<string>();

async function writeManifest(folder: string, stamp: string, manifest: Omit<KeptManifest, 'version' | 'at'>) {
  await writeFile(join(folder, stamp + '.json'), JSON.stringify({ version: 1, at: new Date().toISOString(), ...manifest } satisfies KeptManifest),
    { flag: 'wx', mode: 0o600 });
}

/** Makes the folder in which the kept versions of the folder `id` are, unless it is there. */
async function keptFolder(versions: string, id: string) {
  const folder = join(versions, id);
  if (await firstNotFolder(folder, [...foldersToCheck(versions), folder]) !== undefined) throw new LeadsAway();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return folder;
}

/** In place of a base there may be a link. That one goes, and nothing where it leads. Says whether it was one. */
async function removeLink(bases: string, name: string) {
  const place = await placeIn(bases, name);
  if (!(await lstat(place)).isSymbolicLink()) return false;
  await unlink(place);
  return true;
}

/** Moves a whole base, the folder `name` in `bases`, to the kept versions, and deletes what is left of it. */
async function keepWhole(bases: string, name: string, versions: string, task: string, commands: string[], disk = copyDisk) {
  if (await removeLink(bases, name)) return;
  for (const found of await readdir(await folderIn(bases, name), { withFileTypes: true })) {
    if (!found.isDirectory()) continue;
    const stamp = versionStamp();
    const tree = await folderIn(bases, name + '/' + found.name);
    if ((await readdir(tree)).length === 0) continue;
    const folder = await keptFolder(versions, found.name);
    // Deleted by the age of this folder, and it still has the one of the folder that it is a copy of.
    await utimes(tree, new Date(), new Date());
    await writeManifest(folder, stamp, { task, commands, sure: false, whole: true, entries: [] });
    const [from, to] = [await folderIn(bases, name + '/' + found.name), await placeIn(versions, found.name + '/' + stamp)];
    if (disk) await move(from, to, true, disk);
    else await rename(from, to);
  }
  await removeIn(bases, name, disk);
}

function runs(pid: unknown) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    return process.kill(pid, 0);
  } catch (problem) {
    return (problem as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
const newBaseMs = 60 * 60_000;
const never = new AbortController().signal;

/** What a Bridge that ended in the middle of a task left behind becomes kept versions. Never fails a task. */
export async function adoptLeft(bases: string, versions: string, disk = copyDisk, now = Date.now()) {
  for (const name of await folderIn(bases, '').then(path => readdir(path)).catch(() => [])) {
    if (inUse.has(join(bases, name))) continue;
    try {
      if (await removeLink(bases, name)) continue;
      if (name.endsWith(doneEnd)) {
        await removeIn(bases, name, disk);
        continue;
      }
      const base = await folderIn(bases, name);
      const owner = await readFile(join(base, ownerFile), 'utf8').then(text => JSON.parse(text) as { pid?: unknown; task?: unknown }, () => undefined);
      // Its Bridge may be about to write the file.
      if (!owner && now - (await lstat(base)).mtimeMs < newBaseMs) continue;
      // One of this Bridge that is not in use is left over too.
      if (owner && owner.pid !== process.pid && runs(owner.pid)) continue;
      await keepWhole(bases, name, versions, typeof owner?.task === 'string' ? owner.task : '', [], disk);
    } catch { /* next time */ }
  }
}

/** Keeps what the commands of one task change. One look at a time: two at once could move the same base file. */
export class CommandKeeper {
  private readonly options: KeeperOptions;
  private readonly limits: KeeperLimits;
  private readonly roots: Root[];
  private readonly closed: Set<string>;
  private base: string | undefined;
  /** Not everything is kept, or not for sure. It stays so for this task, and every later card says it. */
  private cannot = false;
  /** Commands that were let through and have not ended. */
  private readonly alive = new Set<string>();
  /** Commands that ended, and no look since then succeeded. */
  private readonly unseen = new Set<string>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(options: KeeperOptions) {
    this.options = options;
    this.limits = { ...keeperLimits, ...options.limits };
    const around = ({ path }: KeeperFolder) => options.folders.filter(other => other.path !== path && inside(other.path, path))
      .sort((a, b) => b.path.length - a.path.length).at(0);
    this.roots = options.folders.filter(folder => folder.writable && !around(folder)?.writable)
      .map(({ id, path }) => ({ id, path, known: new Map<string, Entry>() }));
    this.closed = new Set(options.folders.filter(folder => !folder.writable).map(({ path }) => path));
  }

  private turn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }

  private within(ms: number) { return AbortSignal.any([this.options.signal, AbortSignal.timeout(ms)]); }

  /** Whether the bases can hold this folder at all. One that is not there now has nothing to keep. */
  private async fits(path: string, disk: CopyDisk) {
    if (await (this.options.synced ?? isSyncedCloud)(path)) return false;
    try {
      return await disk.shares(path, await nearest(this.options.bases));
    } catch (problem) {
      return (problem as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  /** Whether there is a place with space for a base, and one for what is kept. */
  private async hasSpace(disk: CopyDisk) {
    const { bases, versions } = this.options;
    const places = [...foldersToCheck(bases), ...foldersToCheck(versions), ...this.roots.map(({ id }) => join(versions, id))];
    if (await firstNotFolder(bases, places) !== undefined) return false;
    return await disk.free(await nearest(bases)) >= this.limits.free;
  }

  /** Where the copy of this folder is in `bases`. */
  private at(root: Root) { return basename(this.base ?? '') + '/' + root.id; }

  /**
   * Before the card of a command: whether what it changes will be kept. undefined: it can write to no authorized folder.
   * `sandboxed` false: such a command can delete the kept versions as well, so nothing is promised.
   */
  async willKeep(sandboxed: boolean): Promise<boolean | undefined> {
    const { disk } = this.options;
    if (this.roots.length === 0) return undefined;
    if (!sandboxed || this.cannot || !disk) return false;
    const signal = this.within(this.limits.firstMs);
    const look = async () => {
      if (!await this.hasSpace(disk)) return false;
      let left = this.limits.files;
      for (const { path } of this.roots) {
        if (!await this.fits(path, disk)) return false;
        const { entries, partial, unread } = await list(path, this.closed, disk, signal, left);
        if (partial || unread.length > 0) return false;
        left -= entries.size;
      }
      return true;
    };
    return await Promise.race([look(), noTimeLeft(signal)]).catch(() => false);
  }

  /**
   * After the yes, right before the command runs. `promised`: its card says that the files are kept. Gives the reason
   * when the command must not run.
   */
  before(id: string, promised: boolean): Promise<string | undefined> {
    return this.turn(async () => {
      if (this.roots.length === 0) return undefined;
      if (!await this.stillGiven()) return takenBackText;
      let kept = false;
      try {
        kept = this.base ? await this.look({ signal: this.within(this.limits.laterMs) }) : await this.first();
      } catch { /* not kept */ }
      if (!kept) this.cannot = true;
      // Also when only an earlier command found that out: its card said yes too.
      if (promised && this.cannot) return keepFailedText;
      // The copy may have taken a while.
      if (!await this.stillGiven()) return takenBackText;
      this.alive.add(id);
      return undefined;
    });
  }

  private async stillGiven() {
    const now = await this.options.now();
    return this.options.folders.every(({ id, path, writable }) => !writable || now.some(each => each.id === id && each.path === path && each.writable));
  }

  /** The command was let through and then not run. */
  notRun(id: string) { this.alive.delete(id); }

  /** The command ended, well or not. `goesOn`: only its call did, and it runs on in the background. Never rejects. */
  after(id: string, goesOn = false): Promise<void> {
    return this.turn(async () => {
      if (!this.alive.has(id)) return;
      if (!goesOn) {
        this.alive.delete(id);
        this.unseen.add(id);
      }
      if (!this.base) return;
      try {
        // Nothing new from a folder that was taken back meanwhile; what the base has is still kept.
        const copies = await this.stillGiven().catch(() => false);
        // No limit for what is moved away: the card said that it is kept.
        if (!await this.look({ copies, ended: !goesOn })) this.cannot = true;
      } catch {
        this.cannot = true;
      }
    });
  }

  /**
   * The task is over, however it ended. `gone` waits for its programs and says whether they all ended. The base is deleted
   * only when everything in it was compared once more after that; otherwise all of it is kept. Never rejects.
   */
  end(gone: () => Promise<boolean>): Promise<void> {
    return this.turn(async () => {
      const { base, options: { bases, versions, taskId, disk } } = this;
      if (!base || !disk) return;
      const name = basename(base);
      const commands = [...this.unseen, ...this.alive];
      let compared = false;
      try {
        const over = await gone();
        for (const id of this.alive) this.unseen.add(id);
        this.alive.clear();
        compared = await this.look({ copies: false, ended: true, signal: AbortSignal.timeout(this.limits.laterMs) }) && over;
      } catch { /* kept as a whole */ }
      try {
        if (compared) {
          await rename(await placeIn(bases, name), join(bases, name + doneEnd));
          await removeIn(bases, name + doneEnd, disk);
        } else await keepWhole(bases, name, versions, taskId, commands, disk);
      } catch {
        console.warn('[bridge] ' + taskId + ': the copy of its folders could not be put away; the next task tries again');
      }
      inUse.delete(base);
      this.base = undefined;
      for (const { known } of this.roots) known.clear();
    });
  }

  /** The first copy of every folder that can have one. */
  private async first() {
    const { disk, bases, taskId } = this.options;
    // Tried before, and it did not work: not again before each command.
    if (!disk || this.cannot || !await this.hasSpace(disk)) return false;
    const signal = this.within(this.limits.firstMs);
    const fitting: Root[] = [];
    // A disk that went away may never answer.
    for (const root of this.roots) if (await Promise.race([this.fits(root.path, disk), noTimeLeft(signal)])) fitting.push(root);
    const all = fitting.length === this.roots.length;
    if (fitting.length === 0) return false;
    this.roots.splice(0, this.roots.length, ...fitting);
    const base = join(bases, taskId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) + '-' + randomBytes(6).toString('hex'));
    inUse.add(base);
    try {
      await mkdir(bases, { recursive: true, mode: 0o700 });
      await mkdir(base, { mode: 0o700 });
      await writeFile(join(base, ownerFile), JSON.stringify({ pid: process.pid, task: taskId }), { flag: 'wx', mode: 0o600 });
      for (const { id } of fitting) await mkdir(join(base, id), { mode: 0o700 });
      this.base = base;
      return await this.look({ signal, most: this.limits.files }) && all;
    } catch (problem) {
      this.base = undefined;
      for (const { known } of fitting) known.clear();
      await removeIn(bases, basename(base), disk).catch(() => undefined);
      inUse.delete(base);
      throw problem;
    }
  }

  /**
   * Compares every folder with its base. Says whether the base is now a copy of all there is: with `copies` false, whether
   * everything in it could be compared. `ended`: right after a command did. Throws when something could not be moved to
   * the kept versions, or not be copied; everything else is done all the same.
   */
  private async look({ copies = true, ended = false, signal, most = Infinity }: { copies?: boolean; ended?: boolean; signal?: AbortSignal; most?: number }) {
    const { disk } = this.options;
    if (!disk) return false;
    const commands = [...this.unseen, ...this.alive];
    const by = { commands, sure: ended && commands.length === 1 };
    // A file that changes while it is copied is not a copy of what was listed. It is new for the next round.
    for (let round = 0; round < 3; round += 1) {
      let whole = true;
      let count = 0;
      let failed: unknown;
      const fail = (problem: unknown) => { failed ??= problem; };
      const looked: { root: Root; now: Listing; had: Set<string> }[] = [];
      for (const root of this.roots) {
        try {
          const now = await list(root.path, this.closed, disk, signal ?? never, most - count);
          count += now.entries.size;
          if (now.unread.length > 0 || (copies && now.partial)) whole = false;
          looked.push({ root, now, had: new Set(root.known.keys()) });
          await this.moveChanged(root, now, by, disk);
        } catch (problem) { fail(problem); }
      }
      if (failed === undefined) this.unseen.clear();
      // The first copy counts only as a whole.
      if (failed !== undefined && (!copies || most !== Infinity)) throw failed as Error;
      if (!copies) return whole;
      // Too many by now: only what the base already had is kept up to date.
      const over = count > this.limits.files;
      if (over) whole = false;
      let missing = 0;
      const time = signal ?? AbortSignal.timeout(this.limits.laterMs);
      for (const { root, now, had } of looked) {
        try { missing += await this.copyNew(root, now, over ? had : undefined, disk, time); } catch (problem) { fail(problem); }
      }
      if (failed !== undefined) throw failed as Error;
      if (missing === 0) return whole;
    }
    return false;
  }

  /** What is not the same any more, or gone, goes from the base to the kept versions. What cannot be moved stays there. */
  private async moveChanged(root: Root, now: Listing, by: Pick<KeptManifest, 'commands' | 'sure'>, disk: CopyDisk) {
    const { bases, versions, taskId } = this.options;
    const unread = new Set(now.unread);
    const isUnread = (path: string) => {
      if (unread.size > 0) for (let up = path; up !== ''; up = parentOf(up)) if (unread.has(up)) return true;
      return unread.has('');
    };
    const changed: { path: string; old: Entry; found: Entry | undefined; gone: boolean }[] = [];
    for (const [path, old] of root.known) {
      const found = now.entries.get(path);
      if ((found && !differs(old, found)) || (!found && isUnread(path))) continue;
      changed.push({ path, old, found, gone: found?.kind !== old.kind });
    }
    if (changed.length === 0) return;

    const stamp = versionStamp();
    const folder = await keptFolder(versions, root.id);
    const to = root.id + '/' + stamp;
    await mkdir(join(folder, stamp), { mode: 0o700 });
    await writeManifest(folder, stamp, { task: taskId, ...by,
      entries: changed.map(({ path, old, gone }) => ({ path, kind: old.kind, mode: old.mode, gone })) });
    const made = new Set(['']);
    const moved = new Set<string>();
    const files: string[] = [];
    let failed: unknown;
    const take = async (path: string, tree: boolean) => {
      try {
        if (!made.has(parentOf(path))) {
          await mkdir(dirname(join(await folderIn(versions, to), path)), { recursive: true, mode: 0o700 });
          made.add(parentOf(path));
        }
        await move(await placeIn(bases, this.at(root) + '/' + path), await placeIn(versions, to + '/' + path), tree, disk);
        root.known.delete(path);
        return true;
      } catch (problem) {
        failed ??= problem;
        return false;
      }
    };
    for (const { path, old, found, gone } of changed) {
      if (moved.has(parentOf(path))) {
        // It went with its folder.
        root.known.delete(path);
        if (old.kind === 'folder') moved.add(path);
      } else if (old.kind !== 'folder') files.push(path);
      else if (!gone && found) root.known.set(path, found);
      else if (await take(path, true)) moved.add(path);
    }
    await inBatches(files, 32, path => take(path, false));
    if (failed !== undefined) throw failed as Error;
  }

  /** Brings the base up to date: copies what it does not have. `only`: nothing else than this. Says how much is missing. */
  private async copyNew(root: Root, now: Listing, only: ReadonlySet<string> | undefined, disk: CopyDisk, signal: AbortSignal) {
    const { bases } = this.options;
    const at = this.at(root);
    const remove = (path: string) => removeIn(bases, at + '/' + path, disk);
    const wanted = new Map<string, Entry>();
    let missing = 0;
    for (const [path, entry] of now.entries) {
      if (root.known.has(path) || (only && !only.has(path))) continue;
      const above = parentOf(path);
      // The base still has something else in place of the folder: it could not be moved.
      if (above === '' || (wanted.get(above) ?? root.known.get(above))?.kind === 'folder') wanted.set(path, entry);
      else missing += 1;
    }
    if (wanted.size === 0) return missing;
    const outermost = [...wanted.keys()].filter(path => !wanted.has(parentOf(path)));
    try {
      // What an earlier look could not delete.
      await inBatches(outermost, 64, remove);
      const whole = new Set<string>();
      const paths: string[] = [];
      for (const [path, entry] of wanted) {
        const inWhole = whole.has(parentOf(path));
        if (!inWhole && entry.kind === 'folder' && (only || now.mixed.has(path))) {
          await mkdir(await placeIn(bases, at + '/' + path), { mode: (entry.mode & 0o777) | 0o700 });
          continue;
        }
        if (entry.kind === 'folder') whole.add(path);
        if (!inWhole) paths.push(path);
      }
      await copyAll(root.path, now, paths, { top: bases, at }, disk, signal);
      const { wrong, outermost: unwanted } = await compareCopies(bases, at, [...wanted]);
      const folders = [...wanted.keys()].filter(path => wanted.get(path)?.kind === 'folder' && !wrong.has(path));
      await inBatches(folders, 64, async (path) => {
        // What came after the folder was listed: the next look finds it as new.
        for (const name of await readdir(await folderIn(bases, at + '/' + path))) {
          if (!now.entries.has(path + '/' + name)) unwanted.push(path + '/' + name);
        }
      });
      await inBatches(unwanted, 64, remove);
      for (const [path, entry] of wanted) if (!wrong.has(path)) root.known.set(path, entry);
      return missing + wrong.size;
    } catch (problem) {
      // Never what is in one of them: when it cannot be deleted, it may be a link.
      await inBatches(outermost, 64, path => remove(path).catch(() => undefined));
      throw problem;
    }
  }
}

/** The path itself, or the innermost folder around it that is there. */
async function nearest(path: string): Promise<string> {
  try {
    await stat(path);
    return path;
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw problem;
    return await nearest(dirname(path));
  }
}

const noTimeLeft = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  const over = () => { reject(new Error('no time left')); };
  if (signal.aborted) over();
  else signal.addEventListener('abort', over, { once: true });
});
