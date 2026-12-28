import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { authorizedFolder, folderAdd, folderLogEntry, folderLogQuery, folderUpdate } from '@brain-ripple/contracts/desktop';
import type { DesktopInput } from '@brain-ripple/contracts/desktop';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import { z } from 'zod';

import { bridgeDataRoot } from './local-scope.ts';
import { plainName } from './protected-names.ts';
import { credentialLocations, protectedMetadata, withRealPaths } from './sandbox.ts';

export type FolderRefusal = 'home' | 'disk_root' | 'system' | 'credentials' | 'brain_ripple' | 'not_folder' | 'already_added';
/** Which of the person's own agents runs the task (K-2: company agents and other people's tasks never get here). */
export type AgentKind = 'staff' | 'personal';

/** A refused call, with the contract's error code (desktopError). */
export class FolderFailure extends Error {
  readonly code: 'not_found' | 'refused' | 'in_use' | 'invalid' | 'local_not_allowed';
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
  const homes = await withRealPaths([home]);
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
  return null;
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
const fileSchema = z.object({ version: z.literal(1), folders: stored.array() });
export type AuthorizedFolder = z.infer<typeof authorizedFolder>;

const newId = () => 'fld_' + randomBytes(12).toString('base64url');

async function statusOf(path: string): Promise<AuthorizedFolder['status']> {
  try {
    return (await stat(path)).isDirectory() ? 'ok' : 'missing';
  } catch (problem) {
    const code = (problem as NodeJS.ErrnoException).code;
    return code === 'EACCES' || code === 'EPERM' ? 'no_permission' : 'missing';
  }
}

export interface FolderStoreOptions extends FolderPlaces {
  /** The key's folder (scopePaths(scope).root); the list is folders.json in it. */
  root: string;
  now?: () => Date;
}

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
  /** The save did not work: the list is as it was. */
  failed?: () => void;
  /** For tests only: while the list is being saved. */
  saving?: (() => Promise<void>) | undefined;
  /** For a change that gives something: asked in the same step as the save. False: the list stays as it was. */
  allowed?: (() => boolean) | undefined;
  /** As soon as the save is done. */
  saved?: (change: FolderChange) => void;
}

/** One key's authorized folders. Every change rewrites the file whole (owner only, renamed into place). */
export function folderStore(options: FolderStoreOptions) {
  const file = join(options.root, 'folders.json');
  const now = () => (options.now ?? (() => new Date()))().toISOString();

  async function load(): Promise<Stored[]> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (problem) {
      if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw problem;
    }
    // A damaged list authorizes nothing (and is not silently replaced: the next save would drop the person's folders).
    return fileSchema.parse(JSON.parse(text)).folders;
  }
  async function save(folders: Stored[], { saving, allowed }: FolderHooks) {
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, folders }, null, 2) + '\n', { mode: 0o600 });
    await saving?.();
    if (allowed?.() === false) {
      await rm(temporary, { force: true });
      throw new FolderFailure('local_not_allowed');
    }
    await rename(temporary, file);
  }
  async function change(what: Partial<FolderChange> & { saved: Stored[] }, hooks: FolderHooks) {
    const whole: FolderChange = { targets: [], ids: [], all: false, narrower: false, revoked: false, read_only: false, staff_only: false, ...what };
    await hooks.check?.(whole);
    try {
      await save(what.saved, hooks);
    } catch (problem) {
      hooks.failed?.();
      throw problem;
    }
    hooks.saved?.(whole);
  }
  const view = async (folder: Stored): Promise<AuthorizedFolder> => ({
    ...folder, synced_cloud: await isSyncedCloud(folder.path, options.home), status: await statusOf(folder.path),
  });

  return {
    file,
    async list() {
      return Promise.all((await load()).map(view));
    },
    /** Raw entries for the gate (no stat calls). */
    load,
    async add(input: DesktopInput<'folder_add'>, hooks: FolderHooks = {}) {
      const parsed = folderAdd.safeParse(input);
      if (!parsed.success) throw new FolderFailure('invalid');
      const checked = await checkFolder(parsed.data.path, options);
      if (checked.refusal) throw new FolderFailure('refused', checked.refusal);
      const folders = await load();
      if (folders.some(folder => folder.path === checked.real)) throw new FolderFailure('refused', 'already_added');
      const folder: Stored = {
        id: newId(), path: checked.real, name: basename(checked.real) || checked.real, access: parsed.data.access,
        max_data_level: parsed.data.max_data_level, agents: parsed.data.agents, last_used: null, created_at: now(),
      };
      // Inside another folder it may give less than that one did: a task that starts now has to read the list again.
      await change({ saved: [...folders, folder], ids: [folder.id], narrower: true }, hooks);
      return view(folder);
    },
    async update(input: DesktopInput<'folder_update'>, hooks: FolderHooks = {}) {
      const parsed = folderUpdate.safeParse(input);
      if (!parsed.success) throw new FolderFailure('invalid');
      const folders = await load();
      const index = folders.findIndex(folder => folder.id === parsed.data.id);
      const current = folders[index];
      if (!current) throw new FolderFailure('not_found');
      const { access, max_data_level, agents } = parsed.data;
      const next: Stored = { ...current, ...(access && { access }), ...(max_data_level && { max_data_level }), ...(agents && { agents }) };
      folders[index] = next;
      const read_only = current.access === 'read_write' && next.access === 'read';
      const staff_only = current.agents === 'staff_and_personal' && next.agents === 'staff';
      const wider = (current.access === 'read' && next.access === 'read_write')
        || (current.agents === 'staff' && next.agents === 'staff_and_personal')
        || dataLevelRank[next.max_data_level] > dataLevelRank[current.max_data_level];
      // Nobody has to be allowed to give less: like a folder that is revoked, it is saved also when the right goes meanwhile.
      await change({ targets: [current], ids: [current.id], saved: folders, narrower: read_only || staff_only, read_only, staff_only },
        wider ? hooks : { ...hooks, allowed: undefined });
      return view(next);
    },
    /** Takes the folder and its settings off the list. The tasks that have it are up to `hooks`. */
    async revoke(input: { id?: string | undefined; all?: boolean }, hooks: FolderHooks = {}) {
      const folders = await load();
      const gone = input.all ? folders : folders.filter(folder => folder.id === input.id);
      if (!input.all && gone.length === 0) throw new FolderFailure('not_found');
      await change({
        targets: gone, ids: gone.map(folder => folder.id), all: input.all === true, narrower: true, revoked: true,
        saved: folders.filter(folder => !gone.includes(folder)),
      }, hooks);
      return gone.length;
    },
    async touch(id: string, used: NonNullable<Stored['last_used']>) {
      const folders = await load();
      const folder = folders.find(each => each.id === id);
      if (!folder) return;
      folder.last_used = used;
      await save(folders, {});
    },
  };
}
export type FolderStore = ReturnType<typeof folderStore>;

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

/** Folders a run's sandbox may write to: the read-write ones this agent may use and that still exist as authorized. */
export async function writableFolders(folders: readonly Stored[], agent: AgentKind) {
  const out: string[] = [];
  for (const folder of folders) {
    if (!writableBy(folder, agent)) continue;
    try {
      if (await realpath(folder.path) === folder.path) out.push(folder.path);
    } catch { /* gone */ }
  }
  return out;
}

/** Authorized folders inside a writable one that this agent may not write to (read only, or 幕僚 only for the
 *  personal agent). The sandbox closes them to writing, or a command could write where the file tools may not. */
export async function closedInsideWritable(folders: readonly Stored[], agent: AgentKind) {
  const writable = await writableFolders(folders, agent);
  return folders.filter(folder => !writableBy(folder, agent)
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

/**
 * Before Write or Edit changes an existing file inside an authorized folder: copy it to
 * <versions>/<folder id>/<time>/<path inside the folder>, owner-only. Returns the copy's path, or null when there
 * was nothing to keep (a new file). Throws when the copy fails: the caller then refuses the change.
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
  const stamp = now.toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex');
  const copy = join(versions, folder.id, stamp, rel);
  await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
  await copyFile(real, copy, constants.COPYFILE_EXCL);
  await chmod(copy, 0o600);
  return copy;
}

/** Deletes kept versions older than `days` (whole <time> folders). Never fails a task. */
export async function pruneVersions(versions: string, days = keepVersionsDays, now = Date.now()) {
  let folders: string[];
  try {
    folders = await readdir(versions);
  } catch {
    return;
  }
  for (const folder of folders) {
    let stamps: string[];
    try {
      stamps = await readdir(join(versions, folder));
    } catch {
      continue;
    }
    for (const stamp of stamps) {
      try {
        if ((await stat(join(versions, folder, stamp))).mtimeMs < now - days * 86_400_000) {
          await rm(join(versions, folder, stamp), { recursive: true, force: true });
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
