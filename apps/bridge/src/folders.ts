import { createHash, randomBytes } from 'node:crypto';
import { constants, mkdirSync, realpathSync } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { authorizedFolder, folderAdd, folderLogEntry, folderLogQuery, folderUpdate } from '@brain-ripple/contracts/desktop';
import type { DesktopInput } from '@brain-ripple/contracts/desktop';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import { z } from 'zod';

import { diskInTime } from './disk-slots.ts';
import { folderNotes, notesFolder, type FolderNotes, type FolderRow } from './folder-notes.ts';
import { isGitFolder } from './git-data.ts';
import { mayGive } from './launch-lock.ts';
import { bridgeDataRoot, firstNotFolder, firstNotOwn, realOwners, foldersToCheck } from './local-scope.ts';
import type { FolderOwners, ScopeRoots } from './local-scope.ts';
import { CannotWalk, walk, type Disk } from './path-walk.ts';
import { plainName } from './protected-names.ts';
import { credentialLocations, protectedMetadata, withRealPaths } from './sandbox.ts';
import type { ServerMarks } from './server-marks.ts';
import { readSmall, saveSmall } from './small-files.ts';

export type FolderRefusal = 'home' | 'disk_root' | 'system' | 'credentials' | 'brain_ripple' | 'git_data' | 'not_folder' | 'already_added';
/** Which of the person's own agents runs the task (K-2: company agents and other people's tasks never get here). */
export type AgentKind = 'staff' | 'personal';

/** A refused call, with the contract's error code (desktopError). */
export class FolderFailure extends Error {
  readonly code: 'not_found' | 'refused' | 'in_use' | 'invalid' | 'local_not_allowed' | 'not_noted' | 'mcp_running';
  readonly refusal: FolderRefusal | undefined;
  constructor(code: FolderFailure['code'], refusal?: FolderRefusal) {
    super(refusal ? `${code}: ${refusal}` : code);
    this.code = code;
    this.refusal = refusal;
  }
}

export const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};
/** `a` is `b`, lies inside it, or holds it. */
export const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);

export async function realPathOf(target: string): Promise<string> {
  if (!isAbsolute(target)) throw new Error('not an absolute path');
  const parts = target.split(sep).filter(part => part !== '' && part !== '.');
  let current = await realpath(sep);
  for (const [index, part] of parts.entries()) {
    if (part === '..') {
      current = dirname(current); // `current` is real: this is the parent the system would take
      continue;
    }
    const next = join(current, part);
    try {
      current = await realpath(next);
    } catch (problem) {
      try {
        await lstat(next);
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing;
        const rest = parts.slice(index);
        if (rest.includes('..')) throw problem; // a missing folder has no parent to go back to
        return join(current, ...rest);
      }
      throw problem; // there, but not resolvable: a dangling symlink or a loop
    }
  }
  return current;
}

/** True when `real` is, or lies in, one of protectedMetadata at the top of `root` or in any folder below it.
 *  Names are compared with plainName, so every spelling a disk may take for a protected name counts. */
export function inProtectedMetadata(root: string, real: string) {
  const parts = plainName(relative(root, real)).split(sep);
  return protectedMetadata.some(name => {
    const names = name.split('/');
    return parts.some((_, start) => names.every((each, index) => parts[start + index] === each));
  });
}

/** `value` as the system reads it from `cwd`: never normalized as text, so `link/..` stays for realPathOf to walk. */
export const pathFrom = (cwd: string, value: string) => isAbsolute(value) ? value : cwd + sep + value;

/** Top-level folders of the system (macOS and Linux). Picking one of them, or anything inside, is refused. */
const systemRoots = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private', '/var', '/tmp',
  '/opt', '/cores', '/dev', '/proc', '/sys', '/boot', '/lib', '/lib64', '/snap', '/root', '/run', '/srv'];

function cloudRoots(home: string) {
  const library = join(home, 'Library');
  return {
    /** Inside ~/Library, but the person's own files: not refused as app data. */
    inLibrary: [join(library, 'CloudStorage'), join(library, 'Mobile Documents', 'com~apple~CloudDocs')],
    other: [join(home, 'Dropbox'), join(home, 'OneDrive'), join(home, 'Google Drive'), join(home, 'iCloud Drive')],
  };
}

export interface FolderPlaces {
  home?: string | undefined;
  /** The Bridge's data folder and every key's working folder (K-1). Defaults: ~/.brain-ripple. */
  brainRipple?: readonly string[] | undefined;
}

/** True when the real path lies in iCloud Drive, ~/Library/CloudStorage (Google Drive, OneDrive, Dropbox…) or one
 *  of the usual synced folders in the home folder (also `OneDrive - Company`). */
export async function isSyncedCloud(real: string, home = homedir()) {
  return inSyncedFolder(real, await withRealPaths([home]));
}
function inSyncedFolder(real: string, homes: readonly string[]) {
  return homes.some(each => {
    const { inLibrary, other } = cloudRoots(each);
    if (inLibrary.some(root => inside(root, real) && real !== root)) return true;
    if (inside(join(each, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'), real)) return true;
    if (other.some(root => inside(root, real))) return true;
    const top = relative(each, real).split(sep)[0] ?? '';
    return inside(each, real) && /^(OneDrive|Dropbox) - /.test(top);
  });
}

/** Why `real` (already a real path of a folder) cannot be authorized, or null. Order matters: the most useful
 *  reason first (Brain Ripple's own data is also a credential location). */
async function refusalOfReal(real: string, places: FolderPlaces): Promise<FolderRefusal | null> {
  const home = places.home ?? homedir();
  const homes = await withRealPaths([home]);
  if (real === '/' || /^\/Volumes\/[^/]+$/.test(real)) return 'disk_root';
  // The home folder itself, or a folder that holds it (/Users).
  if (homes.some(each => inside(real, each))) return 'home';
  const brainRipple = await withRealPaths([bridgeDataRoot(home), ...(places.brainRipple ?? []),
    join(home, 'Library', 'Application Support', 'Brain Ripple'), join(home, 'Library', 'Application Support', 'com.belltech.brainripple')]);
  if (brainRipple.some(root => inside(root, real))) return 'brain_ripple';
  const credentials = await withRealPaths(credentialLocations(home));
  if (credentials.some(root => overlaps(root, real))) return 'credentials';
  // A folder that holds a key's working folder would share Claude's memory across keys (K-1).
  if (brainRipple.some(root => inside(real, root))) return 'brain_ripple';
  // ~/Library is app data (sign-in stores, caches) except the synced cloud places the person keeps files in.
  const library = homes.map(each => join(each, 'Library'));
  const cloud = homes.flatMap(each => cloudRoots(each).inLibrary);
  if (library.some(root => inside(root, real)) && !cloud.some(root => inside(root, real) && real !== root)
    && !homes.some(each => inside(join(each, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'), real))) return 'system';
  if (systemRoots.some(root => inside(root, real))) {
    // A home folder under /var or /root (Linux, tests) is still the person's own.
    if (!homes.some(each => inside(each, real))) return 'system';
  }
  return await isGitFolder(real) ? 'git_data' : null;
}

/** The checks folder_pick and folder_add run on a picked path (K-4). Returns the real path and the refusal. */
export async function checkFolder(path: string, places: FolderPlaces = {}) {
  if (!isAbsolute(path)) return { real: path, refusal: 'not_folder' as const, synced_cloud: false };
  let real: string;
  try {
    real = await realpath(path);
    if (!(await stat(real)).isDirectory()) return { real, refusal: 'not_folder' as const, synced_cloud: false };
  } catch {
    return { real: path, refusal: 'not_folder' as const, synced_cloud: false };
  }
  return { real, refusal: await refusalOfReal(real, places), synced_cloud: await isSyncedCloud(real, places.home) };
}

// ---- The list, one per key (K-1) ---------------------------------------------------------------------------------
const stored = authorizedFolder.omit({ status: true, synced_cloud: true });
type Stored = z.infer<typeof stored>;
export type StoredFolder = Stored;
/** Version 1 did not say which pairing a list belongs to. */
const fileSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), folders: stored.array() }),
  z.object({ version: z.literal(2), pairing: z.string().regex(/^[0-9a-f]{64}$/), folders: stored.array() }),
]);
export type AuthorizedFolder = z.infer<typeof authorizedFolder>;

/** What a list let the agent write, as the notes have it. */
export const writableRows = (folders: readonly Stored[]): FolderRow[] =>
  folders.filter(({ access }) => access === 'read_write').map(({ id, path }) => ({ id, path }));
/** Before a list that gives nothing any more is gone. False: not all that it let the agent write is written down. */
const noteOldList = ({ version, folders }: z.infer<typeof fileSchema>, notes: Pick<FolderNotes, 'old'>) =>
  notes.old(writableRows(folders), version === 1).length === 0;

/** Names one pairing of this Mac in its folder lists. The pairing token itself is in no list. */
export const pairingMark = (token: string) => createHash('sha256').update('brain-ripple folders pairing v1\n' + token).digest('hex');

const newId = () => 'fld_' + randomBytes(12).toString('base64url');

const statusMs = 2000;
/** Each folder has a time limit of its own, so one on a disk that went away does not hold back the others. */
async function statusOf(path: string, disk?: Disk): Promise<AuthorizedFolder['status']> {
  const until = AbortSignal.timeout(statusMs);
  try {
    const walked = await walk(path, () => false, diskInTime(() => until, disk));
    return walked.end === 'found' && walked.stats.isDirectory() ? 'ok' : 'missing';
  } catch (problem) {
    if (!(problem instanceof CannotWalk)) throw problem;
    const code = (problem.cause as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EACCES' || code === 'EPERM' ? 'no_permission' : 'unreadable';
  }
}

/** Also reads the lists that give nothing here: of another pairing, or of an earlier version. */
export { fileSchema as anyFolderList };

export interface FolderStoreOptions extends FolderPlaces {
  /** The key's folder (scopePaths(scope).root); the list is folders.json in it. */
  root: string;
  /** pairingMark of the token this Bridge runs with. A list of another pairing authorizes nothing. */
  pairing: string;
  now?: () => Date;
  /** Where it is written down which folders the agent may write. Default: in the Bridge's own folder. */
  notes?: Pick<FolderNotes, 'given' | 'takenBack' | 'old'>;
  /** Which MCP servers of the user are in the folders. Default: that is not written down. */
  marks?: Pick<ServerMarks, 'beforeGiving' | 'refresh'> | undefined;
  /** Where the status of a folder is looked up. Default: the disks of this Mac. */
  disk?: Disk;
}

/** How often a change of a folder was asked for. The last one to ask wins, also over one whose folder is still being
 *  looked at. One for the whole Bridge, because each command makes its own folderStore. */
const asked = new Map<string, number>();

const lookMs = 3000;
/** Which folder this is on the disk, also after it gets another name. Refused when it cannot be seen there in time. */
export async function numbersOf(path: string) {
  const until = AbortSignal.timeout(lookMs);
  try {
    const walked = await walk(path, () => false, diskInTime(() => until));
    if (walked.end === 'found' && walked.path === path && walked.stats.isDirectory()) return { dev: walked.stats.dev, ino: walked.stats.ino };
  } catch (problem) {
    if (!(problem instanceof CannotWalk)) throw problem;
  }
  throw new FolderFailure('refused', 'not_folder');
}

/** Does the work now, before anything else can happen, and gives its answer or its problem as a promise. */
const atOnce = <T>(work: () => T) => new Promise<T>(resolve => { resolve(work()); });

/** What a call changes in the list. */
export interface FolderChange {
  /** The folders it is about, as they were. */
  targets: readonly Stored[];
  /** The ids it names: one may be gone from the list already. */
  ids: readonly string[];
  all: boolean;
  /** The whole list, as it is after the change. */
  saved: readonly Stored[];
  /** Somebody may get less access than before. With several settings in one call, one of them is enough. */
  narrower: boolean;
  revoked: boolean;
  read_only: boolean;
  staff_only: boolean;
}

/** What has to happen around a save. The tasks that have the folders are the caller's business. */
export interface FolderHooks {
  /** Throws to refuse the change: nothing is saved then. */
  check?: (change: FolderChange) => Promise<void>;
  /** After `check`, the change was not made after all. */
  failed?: () => void;
  /** For tests only: after `check`, before the list is looked at again and saved. */
  saving?: (() => Promise<void>) | undefined;
  /** For a change that gives something: asked in the same step as the save. False: the list stays as it was. */
  allowed?: (() => boolean) | undefined;
  /** As soon as the save is done. */
  saved?: (change: FolderChange) => void;
}

/** One key's authorized folders. Every change rewrites the file whole (owner only, renamed into place). It is read,
 *  changed and saved without a pause, so no change is lost, and without Node's threads for files: a disk that went away
 *  can hold all of them, and a folder must still be taken back then. */
export function folderStore(options: FolderStoreOptions) {
  const file = join(options.root, 'folders.json');
  const now = () => (options.now ?? (() => new Date()))().toISOString();

  const notes = options.notes ?? folderNotes(notesFolder(bridgeDataRoot(options.home)));

  function load(): Stored[] {
    const text = readSmall(file);
    if (text === null) return [];
    // A damaged list authorizes nothing (and is not silently replaced: the next save would drop the person's folders).
    const saved = fileSchema.parse(JSON.parse(text));
    // Only then the pairing: the list of another one is empty here, and the next save replaces it.
    return saved.version === 2 && saved.pairing === options.pairing ? saved.folders : [];
  }
  function save(folders: Stored[]) {
    mkdirSync(options.root, { recursive: true, mode: 0o700 });
    saveSmall(file, JSON.stringify({ version: 2, pairing: options.pairing, folders }, null, 2) + '\n');
  }
  /** The next save replaces a list of another pairing. False: what the agent could write with it is not written down. */
  function oldListNoted() {
    const saved = fileSchema.nullable().parse(JSON.parse(readSmall(file) ?? 'null'));
    return !saved || (saved.version === 2 && saved.pairing === options.pairing) || noteOldList(saved, notes);
  }
  /** Without an id: for all folders of the list. */
  const keyOf = (id?: string) => JSON.stringify([file, id]);
  const timesAsked = (id?: string) => asked.get(keyOf(id)) ?? 0;
  const ask = (id?: string) => { asked.set(keyOf(id), timesAsked(id) + 1); };
  /** Says later whether nothing else was asked since now, for this folder or for all. */
  const nothingSince = (id?: string) => {
    const before = [timesAsked(), timesAsked(id)];
    return () => before[0] === timesAsked() && before[1] === timesAsked(id);
  };
  /** What the marks of the servers need, looked at before the folder is given. No answer, no folder to write. */
  async function marksFor(path: string, numbers: Awaited<ReturnType<typeof numbersOf>>) {
    try {
      return await options.marks?.beforeGiving({ path, numbers });
    } catch {
      throw new FolderFailure('not_noted');
    }
  }
  /** No note, no folder to write. The same for the marks of the servers that are in it, and while such a server runs. */
  function giveToWrite(folder: Stored, numbers: Awaited<ReturnType<typeof numbersOf>>, markServers?: Awaited<ReturnType<ServerMarks['beforeGiving']>>) {
    if (!mayGive()) throw new FolderFailure('mcp_running');
    try {
      const note = notes.given(folder, numbers);
      markServers?.({ id: folder.id, note });
    } catch {
      throw new FolderFailure('not_noted');
    }
  }
  /** Asks `hooks` about what `look` finds, then looks again: that is noted, saved and told in one step, so nothing that
   *  happened in between is lost, and no task can start with the list from before. Without hooks nothing is waited for.
   *  `gives`: somebody gets more than before, so the person must have the right to local work in that step. Nobody needs
   *  it to give less: that is saved also when the right goes meanwhile. */
  async function change<T extends Partial<FolderChange> & { saved: Stored[]; gives: boolean }>(look: () => T, note: (now: T) => void, hooks: FolderHooks) {
    const whole = (now: T) => ({ targets: [], ids: [], all: false, narrower: false, revoked: false, read_only: false, staff_only: false, ...now });
    if (hooks.check) await hooks.check(whole(look()));
    let now: T;
    try {
      if (hooks.saving) await hooks.saving();
      now = look();
      if (now.gives && hooks.allowed?.() === false) throw new FolderFailure('local_not_allowed');
      note(now);
      save(now.saved);
    } catch (problem) {
      hooks.failed?.();
      throw problem;
    }
    hooks.saved?.(whole(now));
    return now;
  }
  /** Makes the rows that the page gets. Looks at no folder of the list and waits for nothing. */
  function shown() {
    const home = options.home ?? homedir();
    const homes = [home];
    try {
      homes.push(realpathSync(home));
    } catch {
      // Not there: the written path is still compared.
    }
    return (folder: Stored, status: AuthorizedFolder['status'] = 'not_read'): AuthorizedFolder =>
      ({ ...folder, synced_cloud: inSyncedFolder(folder.path, homes), status });
  }

  return {
    file,
    async list() {
      const statuses = new Map(await Promise.all(load().map(async ({ id, path }) => [id, await statusOf(path, options.disk)] as const)));
      // Read again: what was taken back or changed in the meantime is not shown as it was before.
      const row = shown();
      return load().map(folder => row(folder, statuses.get(folder.id)));
    },
    /** The same rows without a status: it answers also while a folder does not. */
    saved: () => atOnce(() => {
      const row = shown();
      return load().map(folder => row(folder));
    }),
    /** Raw entries for the gate (no stat calls). */
    load: () => atOnce(load),
    async add(input: DesktopInput<'folder_add'>, hooks: FolderHooks = {}) {
      const parsed = folderAdd.safeParse(input);
      if (!parsed.success) throw new FolderFailure('invalid');
      const id = newId();
      const stillAsked = nothingSince();
      const checked = await checkFolder(parsed.data.path, options);
      if (checked.refusal) throw new FolderFailure('refused', checked.refusal);
      const numbers = parsed.data.access === 'read_write' ? await numbersOf(checked.real) : null;
      const markServers = numbers ? await marksFor(checked.real, numbers) : undefined;
      const { folder } = await change(() => {
        if (!stillAsked()) throw new FolderFailure('refused');
        const folders = load();
        if (folders.some(each => each.path === checked.real)) throw new FolderFailure('refused', 'already_added');
        const added: Stored = {
          id, path: checked.real, name: basename(checked.real) || checked.real, access: parsed.data.access,
          max_data_level: parsed.data.max_data_level, agents: parsed.data.agents, last_used: null, created_at: now(),
        };
        // Inside another folder it may give less than that one did: a task that starts now has to read the list again.
        return { saved: [...folders, added], ids: [id], narrower: true, gives: true, folder: added };
      }, ({ folder: added }) => {
        if (!oldListNoted()) throw new FolderFailure('not_noted');
        if (numbers) giveToWrite(added, numbers, markServers);
      }, hooks);
      return shown()(folder);
    },
    async update(input: DesktopInput<'folder_update'>, hooks: FolderHooks = {}) {
      const parsed = folderUpdate.safeParse(input);
      if (!parsed.success) throw new FolderFailure('invalid');
      const { id, access, max_data_level, agents } = parsed.data;
      ask(id);
      const stillAsked = nothingSince(id);
      // Only when it becomes one to write is the folder looked at: it can be narrowed while its disk is away.
      const before = load().find(folder => folder.id === id);
      const numbers = before?.access === 'read' && access === 'read_write' ? await numbersOf(before.path) : null;
      const markServers = before && numbers ? await marksFor(before.path, numbers) : undefined;
      const { current: narrowed, next, read_only: onlyRead } = await change(() => {
        if (!stillAsked()) throw new FolderFailure('refused');
        const folders = load();
        const current = folders.find(folder => folder.id === id);
        if (!current) throw new FolderFailure('not_found');
        const changed: Stored = { ...current, ...(access && { access }), ...(max_data_level && { max_data_level }), ...(agents && { agents }) };
        const read_only = current.access === 'read_write' && changed.access === 'read';
        const staff_only = current.agents === 'staff_and_personal' && changed.agents === 'staff';
        const gives = (current.access === 'read' && changed.access === 'read_write')
          || (current.agents === 'staff' && changed.agents === 'staff_and_personal')
          || dataLevelRank[changed.max_data_level] > dataLevelRank[current.max_data_level];
        return {
          targets: [current], ids: [id], saved: folders.map(folder => folder === current ? changed : folder),
          narrower: read_only || staff_only, read_only, staff_only, gives, current, next: changed,
        };
      }, ({ current, next: changed, read_only }) => {
        if (numbers) giveToWrite(changed, numbers, markServers);
        // Goes on without a note too: a full disk must not keep a folder open.
        else if (read_only) notes.takenBack(current);
      }, hooks);
      if (onlyRead) void options.marks?.refresh([narrowed]);
      return shown()(next);
    },
    /** Takes the folder and its settings off the list. The tasks that have it are up to `hooks`. */
    async revoke(input: { id?: string | undefined; all?: boolean }, hooks: FolderHooks = {}) {
      ask(input.all ? undefined : input.id);
      let noted = true as boolean;
      const { targets } = await change(() => {
        const folders = load();
        const gone = input.all ? folders : folders.filter(folder => folder.id === input.id);
        if (!input.all && gone.length === 0) throw new FolderFailure('not_found');
        return {
          targets: gone, ids: gone.map(folder => folder.id), all: input.all === true, narrower: true, revoked: true, gives: false,
          saved: folders.filter(folder => !gone.includes(folder)),
        };
      }, ({ targets: gone }) => {
        noted = !input.all || oldListNoted();
        for (const folder of gone) if (folder.access === 'read_write') noted = notes.takenBack(folder) && noted;
      }, hooks);
      // Not waited for: a disk that does not answer must not keep the folder open, or the person without an answer.
      if (writableRows(targets).length > 0) void options.marks?.refresh(writableRows(targets));
      return { revoked: targets.length, ...(!noted && { not_noted: true as const }) };
    },
    touch: (id: string, used: NonNullable<Stored['last_used']>) => atOnce(() => {
      const folders = load();
      const folder = folders.find(each => each.id === id);
      if (!folder) return;
      folder.last_used = used;
      save(folders);
    }),
  };
}
export type FolderStore = ReturnType<typeof folderStore>;

/** Nothing can be written down of a list that cannot be read, and it would keep every MCP server from starting: it can go. */
function mayGo(file: string, notes: Pick<FolderNotes, 'old'>) {
  let saved;
  try {
    saved = fileSchema.parse(JSON.parse(readSmall(file) ?? ''));
  } catch {
    return true;
  }
  return noteOldList(saved, notes);
}

const listFile = /^folders\.json(?:\.[0-9a-f]{12}\.tmp)?$/;
/**
 * Deletes every key's folder list on this Mac, also one that cannot be read, and nothing else in the keys' folders.
 * What a list let the agent write is written down first, and the list stays when that fails: it is tried again at the
 * next start. Which pairing is the current one is not known here. False: a list may still be there. A key's folder that
 * is a link or belongs to another user is left alone, and one that fails does not stop the next.
 */
export async function forgetFolderLists(roots: ScopeRoots = {}, owners: FolderOwners = realOwners, notes?: Pick<FolderNotes, 'old'>) {
  const dataRoot = roots.dataRoot ?? bridgeDataRoot();
  const scopes = join(dataRoot, 'scopes');
  const written = notes ?? folderNotes(notesFolder(dataRoot));
  let entries;
  try {
    entries = await readdir(scopes, { withFileTypes: true });
  } catch (problem) {
    return (problem as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let clean = true;
  for (const name of entries.filter(entry => !entry.isFile()).map(entry => entry.name).sort()) {
    const root = join(scopes, name);
    try {
      if (((await firstNotFolder(root)) ?? (await firstNotOwn(root, owners))) !== undefined) {
        clean = false;
        continue;
      }
      for (const file of (await readdir(root)).filter(each => listFile.test(each))) {
        if (file === 'folders.json' && !mayGo(join(root, file), written)) clean = false;
        else await rm(join(root, file), { force: true }).catch(() => { clean = false; });
      }
    } catch {
      clean = false;
    }
  }
  return clean;
}

/** Unpaired: the folder lists go first, then the keys of the person's MCP servers, as deleting those can fail or wait. */
export async function forgetUnpaired(extensions: { forgetAll: () => Promise<boolean> }, roots: ScopeRoots = {}) {
  const lists = await forgetFolderLists(roots);
  return { lists, keys: await extensions.forgetAll() };
}

export const usableBy = (folder: Pick<Stored, 'agents'>, agent: AgentKind) => folder.agents === 'staff_and_personal' || agent === 'staff';
export const writableBy = (folder: Pick<Stored, 'access' | 'agents'>, agent: AgentKind) => folder.access === 'read_write' && usableBy(folder, agent);

/** Whether the innermost folder around `added` gives more than `added` itself. */
export function outerWider(folders: readonly Stored[], added: Pick<Stored, 'path' | 'access' | 'agents'>) {
  const outer = folders.filter(folder => folder.path !== added.path && inside(folder.path, added.path))
    .sort((a, b) => b.path.length - a.path.length).at(0);
  return outer !== undefined && ((['staff', 'personal'] as const).some(agent =>
    (usableBy(outer, agent) && !usableBy(added, agent)) || (writableBy(outer, agent) && !writableBy(added, agent))));
}

/**
 * The authorized folder that covers `target` for this agent, or null. The most specific folder wins, among all of
 * the key's folders, and only then is the agent checked: a read-only or 幕僚-only folder inside a wider one keeps its
 * own rule (and the other way round), it never falls back to the folder around it. `target` may not exist yet (a
 * file about to be written): its real path is taken as far as it exists, so a symlink out of the folder leads out
 * of it. Stored paths are real paths already; a folder that moved or became a symlink since is checked again.
 */
export async function folderFor(folders: readonly Stored[], target: string, agent: AgentKind) {
  let real: string;
  try {
    real = await realPathOf(target);
  } catch {
    return null;
  }
  let best: Stored | null = null;
  for (const folder of folders) {
    let root: string;
    try {
      root = await realpath(folder.path);
    } catch {
      continue; // gone: covers nothing
    }
    if (root !== folder.path) continue; // replaced by a symlink since it was authorized: covers nothing
    if (inside(root, real) && (!best || root.length > best.path.length)) best = folder;
  }
  return best && usableBy(best, agent) ? best : null;
}

/** Folders a run's sandbox may write to: the read-write ones this agent may use and that still exist as authorized.
 *  Never git's own data: file tools do not change that either. */
export async function writableFolders(folders: readonly Stored[], agent: AgentKind) {
  const out: string[] = [];
  for (const folder of folders) {
    if (!writableBy(folder, agent)) continue;
    try {
      if (await realpath(folder.path) === folder.path && !await isGitFolder(folder.path)) out.push(folder.path);
    } catch { /* gone */ }
  }
  return out;
}

/** Authorized folders inside a writable one that this agent may not write to (read only, 幕僚 only for the
 *  personal agent, or git's own data). The sandbox closes them to writing, or a command could write where the file tools may not. */
export async function closedInsideWritable(folders: readonly Stored[], agent: AgentKind) {
  const writable = await writableFolders(folders, agent);
  const closed = await Promise.all(folders.map(async folder => !writableBy(folder, agent) || await isGitFolder(folder.path)));
  return folders.filter((folder, index) => closed[index]
    && writable.some(root => root !== folder.path && inside(root, folder.path))).map(folder => folder.path);
}

export const closedToAgent = (folders: readonly Stored[], agent: AgentKind) =>
  folders.filter(folder => !usableBy(folder, agent)).map(folder => folder.path);

export async function holdsClosedFolder(folders: readonly Stored[], target: string, agent: AgentKind) {
  let real: string;
  try {
    real = await realPathOf(target);
  } catch {
    return true;
  }
  return closedToAgent(folders, agent).some(path => inside(real, path));
}

// ---- Old versions (README decision 5: overwriting does not ask, but keeps the old file 7 days) ------------------
/** Days an overwritten file's old version is kept. */
export const keepVersionsDays = 7;

/** The name of a new <time> folder. Never the same twice. */
export const versionStamp = (now = new Date()) => now.toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex');

/**
 * Before Write or Edit changes an existing file inside an authorized folder: copy it to
 * <versions>/<folder id>/<time>/<path inside the folder>, owner-only. Returns the copy's path, or null when there
 * was nothing to keep (a new file). Throws when the copy fails, or when it would not go into real folders
 * (foldersToCheck): the caller then refuses the change.
 */
export async function keepOldVersion(versions: string, folder: Pick<Stored, 'id' | 'path'>, target: string, now = new Date()) {
  const real = await realPathOf(target);
  let found;
  try {
    found = await stat(real);
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw problem;
  }
  if (!found.isFile()) throw new Error('not a file');
  const rel = relative(folder.path, real);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error('outside the folder');
  const kept = join(versions, folder.id);
  if (await firstNotFolder(kept, [...foldersToCheck(versions), kept]) !== undefined) throw new Error('not a real folder');
  const copy = join(kept, versionStamp(now), rel);
  await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
  await copyFile(real, copy, constants.COPYFILE_EXCL);
  await chmod(copy, 0o600);
  return copy;
}

/** Deletes kept versions older than `days` (whole <time> folders), only in real folders. Never fails a task. */
export async function pruneVersions(versions: string, days = keepVersionsDays, now = Date.now(),
  remove: (path: string) => Promise<void> = path => rm(path, { recursive: true, force: true })) {
  if (await firstNotFolder(versions, foldersToCheck(versions)) !== undefined) return;
  let folders: string[];
  try {
    folders = await readdir(versions);
  } catch {
    return;
  }
  for (const folder of folders) {
    const kept = join(versions, folder);
    if (await firstNotFolder(kept, [kept]) !== undefined) continue;
    let stamps: string[];
    try {
      stamps = await readdir(kept);
    } catch {
      continue;
    }
    for (const stamp of stamps) {
      try {
        if ((await lstat(join(kept, stamp))).mtimeMs < now - days * 86_400_000) {
          await remove(join(kept, stamp));
        }
      } catch { /* next time */ }
    }
  }
}

// ---- Read/write log (design 1-4, 1-5): which agent read, created, overwrote or was refused which file ------------
export type FolderLogEntry = z.infer<typeof folderLogEntry>;
/** What the file gate knows; the engine adds the time, the agent's name and the task. */
export type FolderLogNote = Pick<FolderLogEntry, 'folder_id' | 'action' | 'file' | 'warning' | 'reason'>;
/** Lines kept per key; older ones are dropped when the file holds twice as many. */
export const folderLogKeep = 2000;

/** File name for the log: relative to the folder, never the contents, at most the contract's 1024 characters. */
export function logFileName(folder: Pick<Stored, 'path'>, real: string) {
  const rel = relative(folder.path, real) || '.';
  // Too long: keep the end (the file's own name), never half of a character.
  return rel.length > 1024 ? '…' + rel.slice(-1023).replace(/^[\uDC00-\uDFFF]/, '') : rel;
}

/** One key's read/write log: <key folder>/folder-log.jsonl, owner only (K-1: another workspace never sees it). */
export function folderLog(root: string, keep = folderLogKeep) {
  const file = join(root, 'folder-log.jsonl');
  async function lines(): Promise<FolderLogEntry[]> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (problem) {
      if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw problem;
    }
    const out: FolderLogEntry[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const parsed = folderLogEntry.safeParse(JSON.parse(line));
        if (parsed.success) out.push(parsed.data);
      } catch { /* a damaged line is skipped, the rest still shows */ }
    }
    return out;
  }
  return {
    file,
    /** Throws when the line cannot be written: the gate then refuses the access (no record, no access). */
    async append(entry: FolderLogEntry) {
      const line = JSON.stringify(folderLogEntry.parse(entry)) + '\n';
      await mkdir(root, { recursive: true, mode: 0o700 });
      await appendFile(file, line, { mode: 0o600 });
      if ((await stat(file)).size < keep * 2 * 300) return;
      const all = await lines();
      if (all.length < keep * 2) return;
      const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(temporary, all.slice(-keep).map(each => JSON.stringify(each) + '\n').join(''), { mode: 0o600 });
      await rename(temporary, file);
    },
    /** Newest first, optionally one folder's lines only (folder_log). */
    async read(input: unknown = {}) {
      const parsed = folderLogQuery.safeParse(input);
      if (!parsed.success) throw new FolderFailure('invalid');
      const { folder_id, limit } = parsed.data;
      const all = await lines();
      return { items: all.filter(each => !folder_id || each.folder_id === folder_id).reverse().slice(0, limit) };
    },
  };
}
export type FolderLog = ReturnType<typeof folderLog>;
