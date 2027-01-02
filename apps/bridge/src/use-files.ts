// What stays on the disk about the local tasks that have authorized folders, so that a Bridge that starts again, or a
// second one, still knows them: one file for each run (running/), one for each folder that was taken away while a run
// had it (stopping/), and a mark that somebody left the workspace while a run had not been seen to end. The names begin
// with the id of this start of the Mac: after a restart none of the programs runs any more, and the files are deleted.
// Never in a file: a command, a message, the name of a file, a local_key.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';

import { execPath } from './exec.ts';
import { bridgeDataRoot } from './local-scope.ts';

const pid = z.number().int().positive();
const started = z.string().min(1).max(64);

const claudeKept = z.strictObject({
  /** opening: it may have been started, and nobody noted its number. */
  state: z.enum(['opening', 'open']),
  pid: pid.optional(),
  started: started.optional(),
  /** What it started, as far as a read has shown it. */
  programs: z.strictObject({ pid, started }).array(),
  /** The groups among them that count as a whole. */
  groups: pid.array(),
  /** A command was allowed, or is about to be. */
  allowed: z.boolean(),
  /** Claude Code was gone, and a read after that showed all that is left. */
  whole: z.boolean(),
});
export type ClaudeKept = z.infer<typeof claudeKept>;

const runningKept = z.strictObject({
  version: z.literal(1),
  task_id: z.string().max(200),
  agent: z.enum(['staff', 'personal']),
  folders: z.strictObject({ id: z.string().max(200), path: z.string(), name: z.string(), writable: z.boolean() }).array(),
  /** The Bridge that wrote it. Without `started` nobody can tell it from a later program with the same number. */
  bridge: z.strictObject({ pid, started: started.optional(), pgid: pid.optional() }),
  claudes: claudeKept.array(),
  /** An MCP server of the person was connected. Only noted: nothing is decided by it. */
  user_mcp: z.boolean(),
});
export type RunningKept = z.infer<typeof runningKept>;

const stoppingKept = z.strictObject({
  version: z.literal(1),
  id: z.string().max(200),
  path: z.string(),
  name: z.string(),
  since: z.string().max(64),
  revoked: z.boolean(),
  /** Narrowed to this. */
  read_only: z.boolean(),
  staff_only: z.boolean(),
  /** The runs that had it: the ids in the names of their files. */
  held: z.string().max(200).array(),
});
export type StoppingKept = z.infer<typeof stoppingKept>;

export interface Found<T> { scope: string; id: string; kept: T }
export interface UseRead {
  running: Found<RunningKept>[];
  stopping: Found<StoppingKept>[];
  /** Something is there that cannot be read. It may be about any folder of this Mac. */
  unreadable: boolean;
  /** Since the Mac started, somebody left while a run had not been seen to end; or nobody can tell. */
  left: boolean;
  /** False: a file written now might not be found again. */
  usable: boolean;
}

/** Every access to these files, so that a test can stop or fail each of them. */
export interface UseFileActions {
  listNow: (path: string) => string[];
  readNow: (path: string) => string;
  writeNow: (path: string, text: string) => void;
  removeNow: (path: string) => void;
  list: (path: string) => Promise<string[]>;
  read: (path: string) => Promise<string>;
  write: (path: string, text: string) => Promise<void>;
  remove: (path: string) => Promise<void>;
}

const coded = (problem: unknown) => (problem as NodeJS.ErrnoException | undefined)?.code;
/** Always the same name: a half-written one is replaced by the next, and deleted together with the file. */
const temporary = (path: string) => path + '.tmp';

// Only the folder of the file itself is made. When the one around it is gone, the person's data here was deleted, and a
// file that comes late must fail instead of bringing the folder back.
export const useFileActions: UseFileActions = {
  listNow: path => readdirSync(path),
  readNow: path => readFileSync(path, 'utf8'),
  writeNow: (path, text) => {
    try {
      mkdirSync(dirname(path), { mode: 0o700 });
    } catch (problem) {
      if (coded(problem) !== 'EEXIST') throw problem;
    }
    writeFileSync(temporary(path), text, { mode: 0o600 });
    renameSync(temporary(path), path);
  },
  removeNow: path => {
    rmSync(temporary(path), { force: true });
    rmSync(path, { force: true });
  },
  list: path => readdir(path),
  read: path => readFile(path, 'utf8'),
  write: async (path, text) => {
    await mkdir(dirname(path), { mode: 0o700 }).catch((problem: unknown) => { if (coded(problem) !== 'EEXIST') throw problem; });
    await writeFile(temporary(path), text, { mode: 0o600 });
    await rename(temporary(path), path);
  },
  remove: async path => {
    await rm(temporary(path), { force: true });
    await rm(path, { force: true });
  },
};

const bootPattern = '[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}';
const fileNames = {
  running: new RegExp(`^(${bootPattern})\\.(use_[A-Za-z0-9_-]{16})\\.json(\\.tmp)?$`),
  stopping: new RegExp(`^(${bootPattern})\\.(stp_[A-Za-z0-9_-]{16})\\.json(\\.tmp)?$`),
};
const markName = new RegExp(`^(${bootPattern})(\\.tmp)?$`);
const scopeName = /^[0-9a-f]{32}$/;

/** Random: a Bridge that starts again must never use the number of an earlier run. */
export const newUseId = () => 'use_' + randomBytes(12).toString('base64url');
export const newStoppingId = () => 'stp_' + randomBytes(12).toString('base64url');

/** The id of this start of the computer. Undefined when it cannot be read. */
export async function bootId(): Promise<string | undefined> {
  try {
    const text = process.platform === 'darwin'
      ? (await execPath('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { timeout: 2000, killSignal: 'SIGKILL' })).stdout
      : await readFile('/proc/sys/kernel/random/boot_id', 'utf8');
    return new RegExp(`^${bootPattern}$`).test(text.trim()) ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

type Ask = { list: string } | { read: string };
type Answer = { found: string[] | string } | { missing: boolean };
interface Everything extends UseRead { old: string[] }

/** One order for both ways of reading: the files first and the mark last. Whoever leaves writes the mark before the
 *  files are deleted, so a file that was missing here has its mark by the time that is read. */
function* everything(root: string, boot: string | undefined): Generator<Ask, Everything, Answer> {
  const all: Everything = { running: [], stopping: [], unreadable: boot === undefined, left: false, usable: boot !== undefined, old: [] };
  const scopes = yield { list: join(root, 'scopes') };
  if (!('found' in scopes) && !scopes.missing) {
    all.unreadable = true;
    all.usable = false;
  }
  for (const scope of 'found' in scopes ? scopes.found : []) {
    // What some other program put there is not ours, and a restart would not make it go away.
    if (!scopeName.test(scope)) continue;
    for (const kind of ['running', 'stopping'] as const) {
      const folder = join(root, 'scopes', scope, kind);
      const names = yield { list: folder };
      if (!('found' in names)) {
        if (!names.missing) all.unreadable = true;
        continue;
      }
      for (const name of names.found) {
        const [ours, ofBoot, id = '', half] = fileNames[kind].exec(name) ?? [];
        if (ours === undefined || boot === undefined) continue;
        if (ofBoot !== boot) {
          all.old.push(join(folder, half === undefined ? name : name.slice(0, -half.length)));
          continue;
        }
        // Not renamed yet: what was to come after it has not happened.
        if (half !== undefined) continue;
        const text = yield { read: join(folder, name) };
        if (!('found' in text)) {
          if (!text.missing) all.unreadable = true;
          continue;
        }
        try {
          const raw: unknown = JSON.parse(String(text.found));
          if (kind === 'running') all.running.push({ scope, id, kept: runningKept.parse(raw) });
          else all.stopping.push({ scope, id, kept: stoppingKept.parse(raw) });
        } catch {
          all.unreadable = true;
        }
      }
    }
  }
  const marks = yield { list: join(root, 'left') };
  if (!('found' in marks)) all.left = !marks.missing;
  else for (const name of marks.found) {
    const [ours, ofBoot] = markName.exec(name) ?? [];
    if (ours === undefined || boot === undefined) continue;
    if (ofBoot !== boot) all.old.push(join(root, 'left', ofBoot ?? name));
    else if (name === boot) all.left = true;
  }
  return all;
}

const failed = (problem: unknown): Answer => ({ missing: coded(problem) === 'ENOENT' });

export interface UseFilesOptions {
  boot: string | undefined;
  /** Default ~/.brain-ripple. */
  root?: string | undefined;
  actions?: Partial<UseFileActions> | undefined;
}

export class UseFiles {
  private readonly root: string;
  private readonly boot: string | undefined;
  private readonly act: UseFileActions;
  /** The last write or delete of each running/ file. The next one waits for it. */
  private readonly turns = new Map<string, Promise<void>>();
  /** The ids of the files that this Bridge has written or deleted. What a read says about them may be older. */
  readonly touched = new Set<string>();

  constructor({ boot, root = bridgeDataRoot(), actions }: UseFilesOptions) {
    this.boot = boot;
    this.root = root;
    this.act = { ...useFileActions, ...actions };
  }

  private path(kind: 'running' | 'stopping', scope: string, id: string) {
    return join(this.root, 'scopes', scope, kind, `${this.boot ?? 'unknown'}.${id}.json`);
  }

  /** At once. For what must not wait for anything: taking a folder away, and leaving the workspace. */
  readNow(): UseRead {
    const { act } = this;
    const steps = everything(this.root, this.boot);
    let next = steps.next();
    while (!next.done) {
      const ask = next.value;
      let answer: Answer;
      try {
        answer = { found: 'list' in ask ? act.listNow(ask.list) : act.readNow(ask.read) };
      } catch (problem) {
        answer = failed(problem);
      }
      next = steps.next(answer);
    }
    const { old, ...read } = next.value;
    for (const path of old) {
      try { act.removeNow(path); } catch { /* It says nothing any more, and the next read tries again. */ }
    }
    return read;
  }

  async read(): Promise<UseRead> {
    const { act } = this;
    const steps = everything(this.root, this.boot);
    let next = steps.next();
    while (!next.done) {
      const ask = next.value;
      next = steps.next(await ('list' in ask ? act.list(ask.list) : act.read(ask.read)).then((found): Answer => ({ found }), failed));
    }
    const { old, ...read } = next.value;
    for (const path of old) await act.remove(path).catch(() => undefined);
    return read;
  }

  /** In the order of the calls: a slow earlier write never lands on a later one, or after the delete. */
  private inTurn(id: string, work: () => Promise<void>) {
    this.touched.add(id);
    const done = (this.turns.get(id) ?? Promise.resolve()).then(work);
    const turn = done.catch(() => undefined).finally(() => { if (this.turns.get(id) === turn) this.turns.delete(id); });
    this.turns.set(id, turn);
    return done;
  }

  writeRunning(scope: string, id: string, kept: RunningKept) {
    if (this.boot === undefined) return Promise.reject(new Error('the id of this start is not known'));
    return this.inTurn(id, () => this.act.write(this.path('running', scope, id), JSON.stringify(kept)));
  }

  removeRunning(scope: string, id: string) {
    return this.inTurn(id, () => this.act.remove(this.path('running', scope, id)));
  }

  /** At once, and says whether it is on the disk. */
  writeStopping(scope: string, id: string, kept: StoppingKept) {
    this.touched.add(id);
    if (this.boot === undefined) return false;
    try {
      this.act.writeNow(this.path('stopping', scope, id), JSON.stringify(kept));
      return true;
    } catch {
      return false;
    }
  }

  removeStopping(scope: string, id: string) {
    this.touched.add(id);
    try { this.act.removeNow(this.path('stopping', scope, id)); } catch { /* A later start compares it with the list. */ }
  }

  /** The files of somebody who leaves are deleted next. Holds nothing but the id of this start. Throws. */
  mark() {
    if (this.boot === undefined) throw new Error('the id of this start is not known');
    this.act.writeNow(join(this.root, 'left', basename(this.boot)), '');
  }
}
