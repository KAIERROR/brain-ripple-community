import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';

import type { BlockedFolder } from './blocked-folder.ts';
import type { FolderRun } from './folder-use.ts';
import type { AgentKind, FolderLogNote, StoredFolder } from './folders.ts';
import { copyDisk } from './version-disk.ts';

export interface LocalScope {
  /** Opaque "user + workspace" key from the server (K-1). */
  key: string;
  /** The DM conversation: one session per conversation; 「＋ 新對話」 starts another. */
  conversationId: string;
  agent: AgentKind;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

/** The name of a key's folder. The key itself is never written to the disk. */
export const scopeId = (key: string) => digest(key);

/** The Bridge's own data folder; commands and file tools can never reach it (sandbox.ts credentialLocations). */
export const bridgeDataRoot = (home = homedir()) => join(home, '.brain-ripple');

export interface ScopeRoots {
  /** Sessions table and (option a) Claude's settings folder. Default ~/.brain-ripple. */
  dataRoot?: string | undefined;
  /** Working folders, one per key, all side by side and named by hash; tools read and write here.
   *  Default $TMPDIR/brain-ripple-conversations. */
  workRoot?: string | undefined;
  /** Where Claude Code keeps transcripts. Default ~/.claude/projects (option b); option (a) uses the key's own. */
  projectsRoot?: string | undefined;
}

/** The folder with every working folder in it. */
export const workBase = (roots: ScopeRoots) => roots.workRoot ?? join(tmpdir(), 'brain-ripple-conversations');

export function scopePaths(scope: Pick<LocalScope, 'key'>, roots: ScopeRoots = {}) {
  const id = digest(scope.key);
  const root = join(roots.dataRoot ?? bridgeDataRoot(), 'scopes', id);
  const work = join(workBase(roots), id);
  return {
    root,
    work,
    sessions: join(root, 'sessions.json'),
    /** Option (a) only: this key's own CLAUDE_CONFIG_DIR (needs its own `claude auth login`). */
    configDir: join(root, 'claude'),
    /** One working folder per key, shared by its conversations: Claude's project memory (keyed by folder) then
     *  carries across conversations of the same person in the same workspace, and never across workspaces. */
    cwd: work,
  };
}

export function localScopeOf(task: { conversation_id?: string | undefined; agent: { id?: string | undefined } }): LocalScope | undefined {
  const fields = task as { local?: unknown; local_key?: unknown };
  if (fields.local !== true || typeof fields.local_key !== 'string' || !fields.local_key) return undefined;
  const conversationId = task.conversation_id ?? task.agent.id;
  const agent: AgentKind = (task as { local_agent?: unknown }).local_agent === 'staff' ? 'staff' : 'personal';
  return conversationId ? { key: fields.local_key, conversationId, agent } : undefined;
}

/** What a local Claude run gets from the Bridge (engine.ts → claude.ts). */
export interface LocalRun {
  key: string;
  conversationId: string;
  sessions: SessionStore;
  limits: RunLimits;
  /** This key's transcripts folder parent: a session is resumed only if its file is there (K-1). */
  projectsRoot: string;
  /** Option (a): this key's CLAUDE_CONFIG_DIR. Unset (option b): the user's own ~/.claude. */
  configDir?: string | undefined;
  folders?: {
    list: readonly StoredFolder[]; agent: AgentKind;
    /** The key's list as it is on disk now. The file gate asks it at every access (ruling (c), use-time check), so
     *  a folder revoked or narrowed while the task runs is refused on its next access. Throws: nothing is authorized. */
    current?: (() => Promise<readonly StoredFolder[]>) | undefined;
    /** Where Write and Edit keep the old version of a file they change in an authorized folder (7 days). */
    versions?: string | undefined;
    /** Where the copies are that the files of a command are compared with (command-versions.ts). */
    bases?: string | undefined;
    /** Records each access to an authorized folder (folder_log). Throws when it cannot: the gate then refuses. */
    log?: ((note: FolderLogNote) => Promise<void>) | undefined;
  } | undefined;
  /** Hears what this run starts and when it ends, so that a folder can be taken from it. Unset: it has no folder. */
  use?: FolderRun | undefined;
}

const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const sessionTable = z.record(z.string(), z.object({
  session_id: sessionId,
  updated_at: z.string(),
  tools_used: z.array(z.string().min(1).max(100)).max(64).optional(),
}));
type SessionTable = z.infer<typeof sessionTable>;

export interface SessionStore {
  get(conversationId: string): Promise<string | undefined>;
  takeTools(conversationId: string, id: string): Promise<string[] | undefined>;
  set(conversationId: string, id: string, toolsUsed?: readonly string[]): Promise<void>;
  forget(conversationId: string): Promise<void>;
  prune(days?: number): Promise<number>;
}

const sessionWrites = new Map<string, Promise<unknown>>();

/** One JSON file per key, written atomically (temporary file, then rename), readable by the owner only. */
export function sessionStore(file: string, now: () => Date = () => new Date()): SessionStore {
  async function load(): Promise<SessionTable> {
    try {
      const parsed = sessionTable.safeParse(JSON.parse(await readFile(file, 'utf8')));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }
  async function save(table: SessionTable) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.' + randomUUID();
    await writeFile(temporary, JSON.stringify(table), { mode: 0o600 });
    await rename(temporary, file);
  }
  // Runs using separate stores for the same key still serialize writes to its file.
  const change = <T>(work: (table: SessionTable) => T) => {
    const next = (sessionWrites.get(file) ?? Promise.resolve()).then(async () => {
      const table = await load();
      const result = work(table);
      await save(table);
      return result;
    });
    const settled = next.catch(() => undefined);
    sessionWrites.set(file, settled);
    void settled.then(() => {
      if (sessionWrites.get(file) === settled) sessionWrites.delete(file);
    });
    return next;
  };
  return {
    async get(conversationId) {
      await sessionWrites.get(file);
      return (await load())[digest(conversationId)]?.session_id;
    },
    takeTools(conversationId, id) {
      return change(table => {
        const entry = table[digest(conversationId)];
        if (entry?.session_id !== id) return undefined;
        const tools = entry.tools_used;
        delete entry.tools_used;
        return tools;
      });
    },
    async set(conversationId, id, toolsUsed) {
      if (!sessionId.safeParse(id).success) return;
      await change(table => {
        table[digest(conversationId)] = { session_id: id, updated_at: now().toISOString(),
          ...(toolsUsed && { tools_used: [...toolsUsed] }) };
      });
    },
    async forget(conversationId) {
      await change(table => { Reflect.deleteProperty(table, digest(conversationId)); });
    },
    prune(days = 90) {
      const oldest = now().getTime() - days * 86_400_000;
      return change(table => {
        let removed = 0;
        for (const [key, entry] of Object.entries(table)) {
          if (Date.parse(entry.updated_at) < oldest) { Reflect.deleteProperty(table, key); removed += 1; }
        }
        return removed;
      });
    },
  };
}

/** K-1: folders a task's commands must not read or write. A local task: every other key's working folder. Any
 *  other task (company agents, channels): all of them. The Bridge data folder and ~/.claude (other keys' sessions
 *  and transcripts) are already credential locations (sandbox.ts), closed to every task. */
export async function otherScopeFolders(own: Pick<LocalScope, 'key'> | undefined, roots: ScopeRoots = {}) {
  const base = workBase(roots);
  if (!own) return [base];
  const mine = scopePaths(own, roots).work;
  let names: string[] = [];
  try { names = await readdir(base); } catch { /* nothing yet */ }
  return names.map(name => join(base, name)).filter(path => path !== mine);
}

export async function forgetScope(key: string, roots: ScopeRoots = {}, owners: FolderOwners = realOwners, disk = copyDisk) {
  const paths = scopePaths({ key }, roots);
  // The copy that a stopped Bridge left has the locks of the files in the authorized folder. Through a link it would be the
  // files of somebody else, and they keep theirs.
  const bases = join(paths.root, 'version-bases');
  if (await firstNotFolder(bases, foldersToCheck(bases)) === undefined) await disk?.unlock(bases, true).catch(() => undefined);
  const projects = new Set([projectFolderName(paths.cwd)]);
  projects.add(projectFolderName(await workFolderPlace(paths.cwd)));
  const projectsRoot = roots.projectsRoot ?? defaultProjectsRoot();
  // The working folder is one of the places to delete only when both checks find nothing. What they find is listed.
  const notFolder = (await firstNotFolder(paths.work)) ?? (await firstNotOwn(paths.work, owners));
  const places = [...[...projects].map(name => join(projectsRoot, name)), paths.root, ...(notFolder === undefined ? [paths.work] : [])];
  const results = await Promise.allSettled(places.map(async place => {
    // A link in place of a transcripts folder stays and is listed: without it nobody finds what it points to.
    if (place !== paths.root && place !== paths.work && await isLink(place)) throw new Error('a link');
    await rm(place, { recursive: true, force: true });
  }));
  const kept = places.filter((_, index) => results[index]?.status === 'rejected');
  if (notFolder !== undefined) kept.push(notFolder);
  if (kept.length) throw new ForgetIncomplete(kept);
}

const isLink = (path: string) => lstat(path).then(found => found.isSymbolicLink(), () => false);

async function realpathOfNearest(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await realpathOfNearest(parent), basename(path));
  }
}

/** The path of the working folder `cwd` of a key: the real path above workBase, as far as it can be resolved, then the
 *  names of workBase and of the key's own folder as they are. */
async function workFolderPlace(cwd: string): Promise<string> {
  const base = dirname(cwd);
  return join(await realpathOfNearest(dirname(base)), basename(base), basename(cwd));
}

/** The first of the same two folders that exists and is not a real folder, or gives an error other than ENOENT. */
// `folders` is for a caller that looks at another one.
export async function firstNotFolder(cwd: string, folders = [dirname(cwd), cwd]): Promise<string | undefined> {
  for (const folder of folders) {
    try {
      if (!(await lstat(folder)).isDirectory()) return folder;
    } catch (problem) {
      // ENOENT: there is no such folder, so it is skipped. After any other error it counts as not real.
      if ((problem as NodeJS.ErrnoException).code !== 'ENOENT') return folder;
    }
  }
  return undefined;
}

/** What firstNotFolder looks at for the folder `place`. Nothing else: elsewhere a link may be right. */
export const foldersToCheck = (place: string) => [dirname(dirname(place)), dirname(place), place];

/** `own` is the number of this user, undefined on a system without user numbers. `of` gives the number of a folder's owner. */
export interface FolderOwners {
  own: number | undefined;
  of: (folder: string) => Promise<number>;
}

export const realOwners: FolderOwners = { own: process.getuid?.(), of: async folder => (await lstat(folder)).uid };

/** The first of the same two folders with another owner, or an error other than ENOENT. Without `own`: undefined. */
export async function firstNotOwn(cwd: string, owners: FolderOwners): Promise<string | undefined> {
  if (owners.own === undefined) return undefined;
  for (const folder of [dirname(cwd), cwd]) {
    try {
      if ((await owners.of(folder)) !== owners.own) return folder;
    } catch (problem) {
      // ENOENT: there is no such folder, so it is skipped. After any other error it counts as not this user's.
      if ((problem as NodeJS.ErrnoException).code !== 'ENOENT') return folder;
    }
  }
  return undefined;
}

/** `kept`, from forgetScope: the places where a deletion failed or a link stays in place of a transcripts folder, and the
 *  path that a check of the working folder found, if any. */
export class ForgetIncomplete extends Error {
  readonly kept: readonly string[];
  constructor(kept: readonly string[]) {
    super('some local work data could not be deleted: ' + kept.join(', '));
    this.kept = kept;
  }
}

// ---- Limits (F2) ----------------------------------------------------------------------------------------------
// null = no limit. The user sets them for their own local work; company tasks keep the old caps.
export const runLimits = z.strictObject({
  max_turns: z.number().int().min(1).max(10_000).nullable().default(null),
  max_minutes: z.number().int().min(1).max(7 * 24 * 60).nullable().default(null),
  max_budget_usd: z.number().positive().max(10_000).nullable().default(null),
  keep_days: z.number().int().min(1).max(3650).default(90),
});
export type RunLimits = z.infer<typeof runLimits>;
export const unlimited: RunLimits = { max_turns: null, max_minutes: null, max_budget_usd: null, keep_days: 90 };
export const companyLimits: RunLimits = { max_turns: 12, max_minutes: 5, max_budget_usd: 1, keep_days: 90 };

/** Reads the user's limits file (written by the desktop app's settings) before each run. Never set (no file yet) →
 *  unlimited. A file that cannot be read or is broken never lifts the limits: the last limits read from it stay, or
 *  companyLimits when there were none, with a log line. A file that was there and is gone keeps the last limits too,
 *  or companyLimits when it never held valid ones. A file in one of the run's `writable` folders (or one that resolves
 *  there) counts as unreadable: the agent could have changed it. */
export function runLimitsReader(file: string | undefined, log: (line: string) => void = () => undefined) {
  let last: RunLimits | undefined;
  let seen = false;
  const fallback = (why: string) => {
    log(`[bridge] ${why}工作上限設定檔，${last ? '沿用上一次的上限' : '先用保守的上限'}。`);
    return last ?? companyLimits;
  };
  return async (writable: readonly string[] = []): Promise<RunLimits> => {
    if (!file) return unlimited;
    if (await inAnyFolder(file, writable)) return fallback('不採用代理人能改的資料夾裡的');
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (problem) {
      if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return seen ? last ?? companyLimits : unlimited;
      seen = true;
      return fallback('讀不到');
    }
    seen = true;
    const parsed = runLimits.safeParse(parseJson(text));
    if (!parsed.success) return fallback('讀不懂');
    last = parsed.data;
    return last;
  };
}

/** `path` as written or resolved: the file itself when it is there, else its folder's real path and its name. */
async function resolved(path: string) {
  try {
    return await realpath(path);
  } catch {
    try {
      return join(await realpath(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

async function inAnyFolder(path: string, folders: readonly string[]) {
  const paths = [path, await resolved(path)];
  for (const folder of folders) {
    const roots = [folder, await resolved(folder)];
    if (roots.some(root => paths.some(each => within(root, each)))) return true;
  }
  return false;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---- K-1 checks before a local run ------------------------------------------------------------------------------
/** What stands in the way of a run in this folder. Looks only: nothing here is moved or deleted, an empty `.git` neither. */
export async function privateFolderProblem(cwd: string, authorized: readonly Pick<StoredFolder, 'path' | 'name'>[] = []): Promise<BlockedFolder | null> {
  const real = await realpath(cwd);
  for (let current = real; ; current = dirname(current)) {
    try {
      await lstat(join(current, '.git')); // a link that leads nowhere counts too
      return { why: 'git', path: current };
    } catch { /* keep looking */ }
    if (dirname(current) === current) break;
  }
  for (const { path, name } of authorized) {
    let root = path;
    try { root = await realpath(path); } catch { /* gone */ }
    if (real === root || real.startsWith(root.endsWith('/') ? root : root + '/')) return { why: 'authorized', path, name };
  }
  // At the top of a folder git takes this for its own data, also when it is a link that leads nowhere.
  if (await lstat(join(real, 'HEAD')).then(() => true, () => false)) return { why: 'head', path: real };
  return null;
}

/** K-1: resume only a session whose transcript is in this key's own projects folder. */
export async function sessionInScope(cwd: string, session: string, projectsRoot: string) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(session)) return false;
  const names = new Set([projectFolderName(cwd)]);
  try { names.add(projectFolderName(await realpath(cwd))); } catch { /* not created */ }
  for (const name of names) {
    try {
      if ((await stat(join(projectsRoot, name, session + '.jsonl'))).isFile()) return true;
    } catch { /* not here */ }
  }
  return false;
}

export const defaultProjectsRoot = () => join(homedir(), '.claude', 'projects');

export const projectFolderName = (path: string) => path.replace(/[^A-Za-z0-9]/g, '-');

/** Says that a transcripts folder was skipped, and where to look. It gives no full path and not what a link points to.
 *  `workFolder` is the name of the working folder. The transcripts folder ends in it; the data folder has the same one. */
const skippedText = (workFolder: string, own: boolean) =>
  `[bridge] 舊對話紀錄沒有清，已跳過。${own ? `~/.brain-ripple/scopes/${workFolder}/claude/projects` : '~/.claude/projects'}`
  + ` 裡結尾是 ${workFolder} 的項目中，有一個不是一般資料夾（可能是捷徑或檔案），或是看不了。請先查看，不要直接刪。`;

export async function pruneTranscripts(cwd: string, days: number, projectsRoot = defaultProjectsRoot(), now = Date.now()) {
  const names = new Set([projectFolderName(cwd)]);
  names.add(projectFolderName(await workFolderPlace(cwd)));
  const oldest = now - days * 86_400_000;
  let removed = 0;
  for (const name of names) {
    const folder = join(projectsRoot, name);
    // Reading and deleting would follow a link. The folder above may be one: people may keep all transcripts elsewhere.
    if ((await firstNotFolder(folder, [folder])) !== undefined) {
      console.warn(skippedText(basename(cwd), projectsRoot !== defaultProjectsRoot()));
      continue;
    }
    let entries: string[];
    try { entries = await readdir(folder); } catch { continue; }
    for (const entry of entries.filter(item => item.endsWith('.jsonl'))) {
      const file = join(folder, entry);
      try {
        if ((await stat(file)).mtimeMs >= oldest) continue;
      } catch { continue; }
      await rm(file, { force: true });
      // Only a session's own folder (subagents, large tool results) goes with its transcript.
      const session = entry.slice(0, -'.jsonl'.length);
      if (!['', '.', '..'].includes(session)) await rm(join(folder, session), { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/** At most twice a day per key: drop old sessions from the table and their transcripts. */
const lastPruned = new Map<string, number>();
export async function pruneScope(scope: Pick<LocalScope, 'key'>, days: number,
  roots: ScopeRoots & { scopedConfig?: boolean | undefined } = {}, now = Date.now()) {
  const paths = scopePaths(scope, roots);
  if ((lastPruned.get(paths.root) ?? 0) > now - 12 * 3_600_000) return;
  lastPruned.set(paths.root, now);
  await sessionStore(paths.sessions, () => new Date(now)).prune(days);
  // Option (a): the key's own settings folder holds its transcripts.
  await pruneTranscripts(paths.cwd, days, roots.projectsRoot ?? (roots.scopedConfig ? join(paths.configDir, 'projects') : undefined), now);
}
