// Which local tasks hold which authorized folders, from before their Claude Code starts until they count as ended, with
// the programs they left. A folder that is revoked or narrowed asks this list whom to stop, and whether they have ended.
// With `files` the list is on the disk too, and holds what an earlier Bridge or another one that runs now has noted there.
import type { DesktopOutput, LocalWorkWithdrawn } from '@brain-ripple/contracts/desktop';

import type { StartedClaude } from './claude-process.ts';
import { FolderFailure, inside, overlaps, usableBy, writableBy } from './folders.ts';
import type { AgentKind, FolderChange, FolderHooks, StoredFolder } from './folders.ts';
import { withdrawnText } from './local-rights.ts';
import { scopeId } from './local-scope.ts';
import { processesTimeoutMs, readProcesses } from './processes.ts';
import type { ProcessesRead, ReadProcesses } from './processes.ts';
import { Programs, sendSignal } from './programs.ts';
import type { SendSignal } from './programs.ts';
import { newStoppingId, newUseId } from './use-files.ts';
import type { RunningKept, UseFiles, UseRead } from './use-files.ts';

/** From the moment the Bridge reads the line. The App waits ten seconds and then says that nothing runs here. */
export const stopWaitMs = 8000;
const lookEveryMs = 250;
/** When the latest request to stop is older than this, what is left is looked at less often. */
const hurriedMs = 10_000;
const slowLookEveryMs = 2000;

type StillStopping = NonNullable<DesktopOutput<'folders_list'>['stopping']>[number];

/** What a task has could not be noted on the disk, so it must not start: a later Bridge would not know of it. */
export class NotNoted extends Error {}

/** The person may not use local work now, so the task must not start. */
export class NotAllowed extends Error {}

/** Whether a task that has come may begin (LocalRights). */
export interface Arrival {
  may: () => boolean;
  /** Waits a short while for the right to come back. False: it did not. */
  wait: () => Promise<boolean>;
}

/** What the engine tells about one run. */
export interface FolderRun {
  /** Claude Code is about to start. `userMcp`: with an MCP server of the person. Throws NotNoted: it must not start. */
  opening: (userMcp: boolean) => Promise<void>;
  started: (claude: StartedClaude) => void;
  /** Asks to allow a command. The yes counts from the moment this gives true; with false it must be refused. */
  allowed: () => Promise<boolean>;
  /** Looks once at what this run has started. Never throws, and takes as long as one ps at most. */
  look: () => Promise<void>;
  /** Waits until Claude Code and all that this run has started are gone, `ms` at most. False: they may still run. */
  gone: (ms: number) => Promise<boolean>;
  /** The run was stopped, by whomever: what it starts is followed until its Claude Code is gone or the Bridge ends. */
  aborted: () => void;
  /** The run is over. Says nothing about its programs. */
  returned: () => void;
}

export interface FolderTask { taskId: string; agent: AgentKind; key: string }

interface Held {
  /** The name of its file. Random, so that an earlier Bridge never used the same. */
  id: string;
  /** The key that it runs under, as the name of the key's folder: a file never says the key itself. */
  scope: string;
  taskId: string;
  agent: AgentKind;
  folders: readonly { id: string; path: string; name: string; writable: boolean }[];
  claudes: Programs[];
  /** Started by this Bridge. */
  mine: boolean;
  /** The Bridge that started it still runs, or nobody has looked yet. Never stopped from here: only waited for. */
  theirs: boolean;
  bridge: RunningKept['bridge'];
  /** Its file is gone, and somebody left the workspace: nobody can tell whether it ended. */
  lost: boolean;
  /** Its Claude Code is about to start. */
  opening: boolean;
  userMcp: boolean;
  /** What was last written to its file, and that write. */
  noted: string | undefined;
  noting: Promise<void>;
  returned: boolean;
  /** Told to stop because of a folder, or because the person may not use local work. */
  stopping: boolean;
  /** Its person may not use local work any more, or could not for a while. */
  withdrawn: boolean;
  /** The latest moment it was told to stop. */
  hurriedAt: number;
  ended: Promise<void>;
  end: () => void;
}

/** The runs that a change is about. */
export class Using extends Set<Held> {
  /** False: there may be more than these, or what the change is about could not be noted. It never counts as done. */
  sure = true;
}

/** What `remember` notes about a change that revoked or narrowed a folder: kept until each task in `held` has ended. */
interface TakenAway {
  scope: string;
  id: string;
  path: string;
  name: string;
  since: string;
  revoked: boolean;
  read_only: boolean;
  staff_only: boolean;
  /** The runs themselves and not their task ids: the same task may run again with other folders. */
  held: Set<Held>;
  /** Runs in its file that nobody can find, while nobody can tell that they have ended. */
  missing: string[];
  /** The name of its file, and whether the file says what is here. */
  file: string;
  written: boolean;
  /** The change was made. One that a file brings may have been noted just before a save that never came. */
  made: boolean;
}

const rowFor = ({ rows, whole }: ProcessesRead, pid: number) => {
  // Without the Bridge's own row the rest cannot be trusted either.
  if (!whole || !rows.has(process.pid)) return undefined;
  return { row: rows.get(pid) };
};

/** Another program may have its number by now, also this Bridge itself. When nobody can tell, it still runs. */
function bridgeEnded({ pid, started }: Held['bridge'], read: ProcessesRead | undefined) {
  const found = read && rowFor(read, pid);
  if (!found) return false;
  return pid === process.pid || !found.row || (started !== undefined && found.row.started !== started);
}

export interface FolderUseOptions {
  /** Ends these tasks the way the service does. `why`: what their result says. */
  stopTasks: (ids: readonly string[], why?: string) => void;
  /** Says whether a local task here may not have ended. First when the files are read, then each time it changes. */
  onUnfinished?: (unfinished: boolean) => Promise<void>;
  read?: ReadProcesses;
  send?: SendSignal;
  now?: () => Date;
  /** Where the list is kept. Without it, only in memory. */
  files?: UseFiles | undefined;
  /** For tests only: between reading a key's folders and putting the task on the list; while a list is being saved. */
  foldersRead?: () => Promise<void>;
  saving?: () => Promise<void>;
}

/** Somebody has less access than before. A new folder takes nothing away, although it may give less than one around it. */
const takes = (change: FolderChange) => change.revoked || change.read_only || change.staff_only;

/** Nobody can tell whether it has ended, however long one waits. */
const unsure = (held: Held) => held.lost || (!held.theirs && held.returned && held.claudes.some(claude => claude.unsure));

export class FolderUse {
  private readonly options: FolderUseOptions;
  private readonly list = new Set<Held>();
  private readonly records = new Set<TakenAway>();
  /** Goes up with every change that is marked `narrower` and with every other key, in the same step in which the list is
   *  asked again. */
  private version = 0;
  /** From the latest heartbeat. Undefined: none yet. Null: the person may not use local work. */
  private key: string | null | undefined;
  private told: boolean | undefined;
  private telling: Promise<void> = Promise.resolve();
  private looking = false;
  private ending = false;
  /** This Bridge, as ps shows it. */
  private self: Pick<RunningKept['bridge'], 'started' | 'pgid'> = {};
  /** What the last read of the files said about all of them. See UseRead. */
  private unreadable = false;
  private left = false;
  private usable = true;
  private asked = false;
  /** The files that were there when this Bridge started are read, and each was looked at once. */
  isReady: boolean;
  private readonly restored: Promise<void>;

  constructor(options: FolderUseOptions) {
    this.options = options;
    this.isReady = options.files === undefined;
    this.restored = options.files === undefined ? Promise.resolve() : this.restore(options.files);
  }

  private async restore(files: UseFiles) {
    this.take(await files.read(), true);
    await this.look([...this.list].filter(held => !held.mine));
    this.isReady = true;
    this.tell();
    await this.telling;
  }

  /** Whether the App has to warn when this Bridge ends: a local task may still run. */
  get unfinished() {
    return this.list.size > 0 || this.unreadable || this.left || [...this.records].some(record => record.missing.length > 0);
  }

  private tell() {
    const { unfinished } = this;
    if (!this.isReady || this.told === unfinished) return;
    this.told = unfinished;
    this.telling = this.options.onUnfinished?.(unfinished).catch(() => undefined) ?? Promise.resolve();
  }

  /** For what must not begin before the files are read. */
  whenReady() { return this.restored; }

  /** Before a task may start. Throws NotNoted when nothing could be noted about it. */
  async ready() {
    await this.restored;
    if (!this.usable) this.reread();
    if (!this.usable) throw new NotNoted();
  }

  /** Reads the files again, at once: another Bridge may have written since. */
  reread() {
    if (this.options.files) this.take(this.options.files.readNow());
  }

  /** Puts what a read shows on the list. `late`: it began when this Bridge started, and what is known since then counts. */
  private take(read: UseRead, late = false) {
    const { files } = this.options;
    if (!files) return;
    if (!late || !this.asked) ({ unreadable: this.unreadable, left: this.left, usable: this.usable } = read);
    if (!late) this.asked = true;
    const byId = new Map([...this.list].map(held => [held.id, held]));
    const there = new Set<string>();
    for (const { scope, id, kept } of read.running) {
      there.add(id);
      // This Bridge has written or deleted it: what is in memory is newer.
      if (files.touched.has(id)) continue;
      const held = byId.get(id);
      if (!held) byId.set(id, this.found(scope, id, kept));
      else if (held.theirs && !late) Object.assign(held, this.said(kept));
    }
    for (const held of late ? [] : [...this.list]) {
      if (held.mine || there.has(held.id) || read.unreadable) continue;
      if (read.left) held.lost = true;
      else this.over(held);
    }
    for (const { scope, id, kept } of read.stopping) {
      if (files.touched.has(id) || [...this.records].some(record => record.file === id)) continue;
      this.records.add({ ...kept, scope, held: new Set(), missing: kept.held, file: id, written: true, made: false });
    }
    for (const record of this.records) {
      const missing: string[] = [];
      for (const id of record.missing) {
        const held = byId.get(id);
        if (held && this.list.has(held)) record.held.add(held);
        else if (this.unreadable || this.left || read.unreadable || read.left) missing.push(id);
      }
      record.missing = missing;
      this.tidy(record);
    }
    this.tell();
  }

  private said(kept: RunningKept) {
    return {
      taskId: kept.task_id, agent: kept.agent, folders: kept.folders, bridge: kept.bridge, userMcp: kept.user_mcp,
      claudes: kept.claudes.map(claude => Programs.left(claude, kept.bridge.pgid, this.options.send ?? sendSignal)),
    };
  }

  /** A run that this Bridge did not start. */
  private found(scope: string, id: string, kept: RunningKept) {
    const held = this.newHeld(scope, { id, mine: false, theirs: true, returned: true, ...this.said(kept) });
    this.list.add(held);
    return held;
  }

  private newHeld(scope: string, known: Pick<Held, 'id' | 'taskId' | 'agent' | 'folders' | 'mine' | 'theirs' | 'returned'> & Partial<Held>): Held {
    let end = () => { /* set below, before anyone can call it */ };
    const ended = new Promise<void>(resolve => { end = resolve; });
    return {
      scope, claudes: [], bridge: { pid: process.pid }, lost: false, opening: false, userMcp: false, noted: undefined, noting: Promise.resolve(),
      stopping: false, withdrawn: false, hurriedAt: 0, ended, end, ...known,
    };
  }

  /** What a later Bridge has to know about this run. */
  private kept(held: Held): RunningKept {
    return {
      version: 1, task_id: held.taskId, agent: held.agent, folders: [...held.folders],
      bridge: held.mine ? { pid: process.pid, ...this.self } : held.bridge,
      claudes: [
        ...held.claudes.map(claude => claude.kept()),
        ...(held.opening ? [{ state: 'opening' as const, programs: [], groups: [], allowed: false, whole: false }] : []),
      ],
      user_mcp: held.userMcp,
    };
  }

  /** Writes the file of this run, unless it says all this already. The next change tries again when it fails. */
  private note(held: Held) {
    const { files } = this.options;
    if (!files) return Promise.resolve();
    const kept = this.kept(held);
    const text = JSON.stringify(kept);
    if (held.noted === text) return held.noting;
    held.noted = text;
    held.noting = files.writeRunning(held.scope, held.id, kept);
    held.noting.catch(() => { if (held.noted === text) held.noted = undefined; });
    return held.noting;
  }

  /** Reads the folders for a task that starts, and puts it on the list in the same step: when one of them is revoked or
   *  narrowed, the change finds the task there, or the task gets the new folders. The same with the right to use local
   *  work: throws NotAllowed without it. */
  async start(task: FolderTask, load: () => Promise<StoredFolder[]>, arrival?: Arrival): Promise<{ folders: StoredFolder[]; run: FolderRun }> {
    for (;;) {
      while (arrival && !arrival.may()) if (!await arrival.wait()) throw new NotAllowed();
      const { version } = this;
      const folders = await load();
      await this.options.foldersRead?.();
      if (version !== this.version) continue;
      const held = this.holding(task, folders);
      try {
        await this.note(held);
      } catch {
        throw new NotNoted();
      }
      if (version === this.version) {
        this.list.add(held);
        this.tell();
        return { folders, run: this.runOf(held) };
      }
      this.forget(held);
    }
  }

  private holding(task: FolderTask, folders: readonly StoredFolder[]) {
    // Also a folder that is not there now: its disk may come back while the task runs. A task without any is on the
    // list too: it works in its own folder here.
    const usable = folders.filter(folder => usableBy(folder, task.agent));
    return this.newHeld(scopeId(task.key), {
      id: newUseId(), taskId: task.taskId, agent: task.agent, mine: true, theirs: false, returned: false,
      folders: usable.map(folder => ({ id: folder.id, path: folder.path, name: folder.name, writable: writableBy(folder, task.agent) })),
    });
  }

  private runOf(held: Held): FolderRun {
    let allowing: { claude: Programs; noted: Promise<boolean> } | undefined;
    return {
      opening: async userMcp => {
        held.opening = true;
        held.userMcp ||= userMcp;
        try {
          await this.note(held);
        } catch {
          held.opening = false;
          throw new NotNoted();
        }
        // The App knows of this task before anything of it runs, also when this Bridge is killed right after.
        await this.telling;
      },
      started: claude => {
        held.opening = false;
        held.claudes.push(new Programs(claude, this.options.send ?? sendSignal));
        claude.onGone(() => { void this.settle(held); });
        if (!this.options.files) return;
        // Its number at once, and when it started as soon as ps says so.
        void this.note(held).catch(() => undefined);
        void this.look([held]);
      },
      allowed: async () => {
        const claude = held.claudes.at(-1);
        if (!claude) return !this.options.files;
        if (allowing?.claude !== claude) {
          claude.mayRun = true;
          const noted = this.note(held).then(() => true, () => {
            claude.mayRun = false;
            allowing = undefined;
            return false;
          });
          allowing = { claude, noted };
        }
        if (!await allowing.noted) return false;
        claude.allowed();
        return true;
      },
      look: () => this.look([held]),
      gone: async ms => {
        const end = performance.now() + ms;
        while (!held.claudes.every(claude => claude.ended)) {
          if (performance.now() >= end) return false;
          await this.look([held]);
          if (!held.claudes.every(claude => claude.ended)) await new Promise<void>(resolve => { setTimeout(resolve, lookEveryMs); });
        }
        return true;
      },
      aborted: () => {
        for (const claude of held.claudes) claude.followed = true;
        held.hurriedAt = performance.now();
        this.follow();
      },
      returned: () => {
        if (held.returned) return;
        held.returned = true;
        held.opening = false;
        void this.settle(held);
      },
    };
  }

  /** From each heartbeat: the key of the person now, or null when they may not use local work. What runs without the
   *  right is stopped. Asked each time, because another Bridge's task may have come on the list since. */
  heard(key: string | null) {
    const before = this.key;
    if (key !== before) this.version += 1;
    this.key = key;
    const scope = key === null ? undefined : scopeId(key);
    const other = typeof before === 'string' && before !== key;
    const using = new Using([...this.list].filter(held => !held.withdrawn && held.scope !== scope
      && (key === null || held.mine || (other && !held.theirs))));
    for (const held of using) held.withdrawn = true;
    this.stop(using, withdrawnText);
    // Nobody follows the task of another Bridge: whether that one has ended is seen here.
    const theirs = [...this.list].filter(held => held.withdrawn && held.theirs);
    if (theirs.length > 0) void this.look(theirs).then(() => { this.follow(); });
  }

  /** What `folders_list` says about the tasks that ran when the right was taken away. */
  withdrawn(): LocalWorkWithdrawn {
    if (this.key === undefined) return {};
    const off = this.key === null;
    const all = [...this.list].filter(held => off || held.withdrawn);
    const unknown = off && (this.unreadable || this.left || [...this.records].some(record => record.missing.length > 0));
    const withdrawn = !all.every(unsure) ? 'stopping' : all.length > 0 || unknown ? 'restart_needed' : 'stopped';
    if (off) return { withdrawn };
    return withdrawn === 'stopped' ? {} : { withdrawn, given_back: true };
  }

  /** For the store: asks first, then stops. `told` gets the runs that have to end before the change counts as done. */
  hooks(key: string, confirm: boolean, told: (using: Using) => void): FolderHooks {
    const scope = scopeId(key);
    // On the disk before the list is saved: a Bridge that ends in between leaves too much there, and never too little.
    let prepared: TakenAway[] = [];
    return {
      check: async change => {
        this.reread();
        this.compare(scope, [...change.saved.filter(folder => !change.targets.some(target => target.id === folder.id)), ...change.targets]);
        await this.lookAgain(this.using(scope, change));
        const anyFolder = this.unreadable && takes(change) && change.targets.length > 0;
        if (!confirm && (anyFolder || [...this.using(scope, change)].some(held => !this.toldBefore(held)))) throw new FolderFailure('in_use');
        prepared = this.taken(scope, change, []);
      },
      failed: () => { for (const record of prepared) this.options.files?.removeStopping(scope, record.file); },
      saving: this.options.saving,
      // Nothing is waited for in here: no task can come in between.
      saved: change => {
        if (change.narrower) this.version += 1;
        const using = this.using(scope, change);
        const taken = this.taken(scope, change, prepared);
        for (const record of taken) this.records.add(record);
        if ([...prepared, ...taken].some(record => !record.written)) using.sure = false;
        this.stop(using);
        told(using);
      },
    };
  }

  /** Nobody has to be asked about it again: it was told to stop for a folder, here or by the Bridge that left the record. */
  private toldBefore(held: Held) {
    return held.stopping || [...this.records].some(record => record.made && record.held.has(held));
  }

  /** Whether there is a record of the folder with this id: a task in its `held` has not ended. */
  remembers(key: string, id: string) {
    this.reread();
    return [...this.records].some(record => record.scope === scopeId(key) && record.id === id);
  }

  private gives(folder: Held['folders'][number], held: Held, scope: string, saved: readonly StoredFolder[]) {
    // The list of another key is not read: whatever it says, the folder was taken away here.
    const now = held.scope === scope ? saved.find(each => each.id === folder.id) : undefined;
    return { now, less: !now || !usableBy(now, held.agent) || (folder.writable && !writableBy(now, held.agent)) };
  }

  private meets(held: Held, scope: string, target: StoredFolder, change: FolderChange) {
    return held.folders.some(folder => (folder.id === target.id || (change.narrower && overlaps(folder.path, target.path)))
      && this.gives(folder, held, scope, change.saved).less);
  }

  /** The runs that have to end for this change: found by `meets`, by `all`, or in `records` of earlier changes of the same folders. */
  private using(scope: string, change: FolderChange): Using {
    const found = new Using();
    // Nobody knows which folder these are about, so each of them counts.
    if (takes(change) && (this.unreadable || this.left)) found.sure = false;
    for (const held of this.list) {
      if (change.targets.some(target => this.meets(held, scope, target, change))
        || (change.all && held.scope === scope && held.folders.some(folder => this.gives(folder, held, scope, change.saved).less))) found.add(held);
    }
    for (const record of this.records) {
      if (record.scope !== scope || !(change.all || change.ids.includes(record.id))) continue;
      const now = change.saved.find(folder => folder.id === record.id);
      if (now && !(record.read_only && now.access === 'read') && !(record.staff_only && now.agents === 'staff')) continue;
      for (const held of record.held) found.add(held);
      if (record.missing.length > 0) found.sure = false;
    }
    return found;
  }

  /** One record, on the disk too, for each folder that a run has more of than the change leaves. `prepared`: those of
   *  the same change that are there already; a run may have come or ended since. */
  private taken(scope: string, change: FolderChange, prepared: readonly TakenAway[]) {
    const taken: TakenAway[] = [];
    // Another command took the folder away after `check`, and has its own record of it.
    for (const { id, file } of prepared) if (!change.targets.some(target => target.id === id)) this.options.files?.removeStopping(scope, file);
    if (!change.narrower) return taken;
    for (const target of change.targets) {
      const held = new Set([...this.list].filter(each => this.meets(each, scope, target, change)));
      const before = prepared.find(record => record.id === target.id);
      if (held.size === 0) {
        if (before) this.options.files?.removeStopping(scope, before.file);
        continue;
      }
      const record: TakenAway = before ? { ...before, held } : {
        scope, id: target.id, path: target.path, name: target.name, since: (this.options.now?.() ?? new Date()).toISOString(),
        revoked: change.revoked, read_only: change.read_only, staff_only: change.staff_only, held,
        missing: [], file: newStoppingId(), written: false, made: true,
      };
      this.write(record);
      taken.push(record);
    }
    return taken;
  }

  private write(record: TakenAway) {
    const { scope, id, path, name, since, revoked, read_only, staff_only } = record;
    record.written = this.options.files?.writeStopping(scope, record.file, {
      version: 1, id, path, name, since, revoked, read_only, staff_only, held: [...record.held].map(held => held.id).concat(record.missing),
    }) ?? true;
  }

  /** A record that a file brought: noted before the list was saved, and the Bridge may have ended before the save.
   *  `saved`: the list of this key, read just now. */
  private compare(scope: string, saved: readonly StoredFolder[]) {
    for (const record of this.records) {
      if (record.scope !== scope) continue;
      if (!record.made) {
        const now = saved.find(folder => folder.id === record.id);
        // One save narrows all of it. When any part is as narrow as noted, it was made, and the rest was given back later.
        const undone = now !== undefined && (record.revoked
          || ((!record.read_only || now.access === 'read_write') && (!record.staff_only || now.agents === 'staff_and_personal')));
        if (undone) {
          this.records.delete(record);
          this.options.files?.removeStopping(scope, record.file);
          this.tell();
          continue;
        }
        record.made = true;
      }
      if (!record.written) this.write(record);
      this.tidy(record);
    }
  }

  /** Nothing is left of it. Before it was compared with the list of its key, nobody knows whether it says the truth. */
  private tidy(record: TakenAway) {
    if (!record.made || record.held.size > 0 || record.missing.length > 0) return;
    this.records.delete(record);
    this.options.files?.removeStopping(record.scope, record.file);
    this.tell();
  }

  private stop(using: Using, why?: string) {
    for (const held of using) {
      held.hurriedAt = performance.now();
      if (held.returned) for (const claude of held.claudes) claude.direct = true;
      // Only a run that is not over: the same task may already run again, with other folders.
      else if (!held.stopping) this.options.stopTasks([held.taskId], why);
      held.stopping = true;
    }
    if (using.size > 0) this.follow();
  }

  /** True when all of them have ended by then. Otherwise `follow` goes on with those that it may still find. */
  async ended(using: Using, readAt: number) {
    // Nothing to wait for: also after eight seconds nobody could tell.
    if (!using.sure || [...using].some(held => held.theirs || held.lost || (!held.mine && held.claudes.some(claude => claude.unsure)))) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(readAt + stopWaitMs - performance.now(), 0)); timer.unref(); });
    await Promise.race([Promise.all([...using].map(held => held.ended)), late]);
    clearTimeout(timer);
    return [...using].every(held => !this.list.has(held));
  }

  /** What `folders_list` gives as `stopping`. One for each real path, and never another key's names. */
  async stillStopping(key: string, saved: readonly StoredFolder[]): Promise<StillStopping[]> {
    const scope = scopeId(key);
    this.reread();
    this.compare(scope, saved);
    await this.lookAgain(this.list);
    type Found = Pick<TakenAway, 'id' | 'path' | 'name' | 'revoked' | 'read_only' | 'staff_only' | 'held' | 'missing'> & { since?: string | undefined };
    const found: Found[] = [...this.records].filter(record => record.scope === scope);
    for (const held of this.list) {
      if (held.scope !== scope) continue;
      for (const folder of held.folders) {
        if (found.some(each => each.id === folder.id && each.held.has(held))) continue;
        const { now, less } = this.gives(folder, held, scope, saved);
        if (!less) continue;
        const staffOnly = now !== undefined && !usableBy(now, held.agent);
        // Before the recorded ones: the name of the last one is shown.
        found.unshift({
          id: folder.id, path: folder.path, name: now?.name ?? folder.name,
          revoked: !now, staff_only: staffOnly, read_only: now !== undefined && !staffOnly, held: new Set([held]), missing: [],
        });
      }
    }
    const byPath = new Map<string, Found[]>();
    for (const each of found) byPath.set(each.path, [...byPath.get(each.path) ?? [], each]);
    return [...byPath].map(([path, all]) => {
      const newest = all.at(-1);
      const change = all.some(each => each.revoked) ? 'revoked' as const : all.some(each => each.staff_only) ? 'staff_only' as const : 'read_only' as const;
      const since = all.flatMap(each => each.since ?? []).sort().at(0);
      const now = saved.find(folder => folder.path === path);
      const outer = saved.filter(folder => folder.path !== path && inside(folder.path, path)).sort((a, b) => b.path.length - a.path.length).at(0);
      const again = now !== undefined && (change === 'revoked' || (change === 'staff_only' ? now.agents !== 'staff' : now.access === 'read_write'));
      const holders = all.flatMap(each => [...each.held]);
      const unknown = holders.filter(unsure);
      const missing = all.some(each => each.missing.length > 0);
      return {
        id: newest?.id ?? '', name: newest?.name ?? '', change,
        ...(change === 'revoked' && outer && { outer_name: outer.name }),
        ...(saved.some(folder => folder.path !== path && inside(path, folder.path)) && { inner_granted: true }),
        ...(since !== undefined && { since }),
        ...((missing || unknown.length > 0) && { restart_needed: true }),
        // Nothing here can be stopped any more, so the App must not say that it will be.
        ...((missing || unknown.length > 0) && holders.every(held => !held.mine && unknown.includes(held)) && { not_ended_cleanly: true }),
        ...(again && { authorized_again: true }),
      };
    });
  }

  /** Whether a run has more in a folder around `added` than `added` gives. */
  widerInUse(added: Pick<StoredFolder, 'path' | 'access' | 'agents'>) {
    return [...this.list].some(held => held.folders.some(folder => inside(folder.path, added.path)
      && (!usableBy(added, held.agent) || (folder.writable && !writableBy(added, held.agent)))));
  }

  /** The Bridge itself ends. `everything`: also what nobody told to stop, because the person's data here is deleted next. */
  async end(everything: boolean, limitMs: number) {
    this.ending = true;
    // The last look may take as long as one ps.
    const until = performance.now() + limitMs - processesTimeoutMs;
    const left = [...this.list].filter(held => !held.theirs && !held.lost && (everything || held.stopping));
    for (const held of left) for (const claude of held.claudes) claude.askAgain();
    const open = (held: Held) => this.list.has(held) && !(held.returned && held.claudes.every(claude => claude.settled));
    while (left.some(open) && performance.now() < until) {
      await this.look(left, claude => { claude.last = true; });
      await new Promise(resolve => setTimeout(resolve, Math.min(lookEveryMs, Math.max(until - performance.now(), 0))));
    }
  }

  /** The person left the workspace, and the folder of this key is deleted next, with the files in it. When a run was not
   *  seen to end, a mark stays that says only this. At once, and in this order: another Bridge that misses a file looks
   *  for the mark after that. */
  leaving(key: string) {
    const { files } = this.options;
    if (!files) return;
    const scope = scopeId(key);
    const read = files.readNow();
    // The file of a task that ended here may still be there: its delete waits for its turn.
    const others = read.running.filter(({ id }) => !files.touched.has(id));
    if (!read.unreadable && ![...others, ...this.list].some(each => each.scope === scope)) return;
    try {
      files.mark();
    } catch { /* The person's data is deleted all the same: that counts for more. */ }
  }

  /** Those whose run is over are looked at when someone asks: unless they were told to stop, nobody follows them. */
  private async lookAgain(using: Iterable<Held>) {
    const over = [...using].filter(held => held.returned && this.list.has(held));
    if (over.length > 0) await this.look(over);
  }

  /** One ps for all of them. For each Claude Code, what it shows is noted before anything is sent. */
  private async look(all: readonly Held[], before?: (claude: Programs) => void) {
    const began = performance.now();
    const read = await (this.options.read ?? readProcesses)().catch(() => undefined);
    const self = read && rowFor(read, process.pid)?.row;
    if (self) this.self = { started: self.started, pgid: self.pgid };
    const ended = all.filter(held => held.theirs && bridgeEnded(held.bridge, read));
    if (ended.length > 0) {
      // Its last words may have come after the files were read. Now they are final.
      this.reread();
      for (const held of ended) {
        held.theirs = false;
        held.noted = JSON.stringify(this.kept(held));
      }
    }
    for (const held of all) {
      if (held.theirs) continue;
      for (const claude of held.claudes) {
        if (!held.mine && held.stopping) claude.direct = true;
        before?.(claude);
        const counted = claude.note(read, began);
        if (held.stopping || claude.last) claude.stop(counted ? read : undefined);
      }
      this.check(held);
      // Nothing waits for this write. When the Bridge ends before it, the file still says that more may run.
      if (this.list.has(held) && !held.lost) void this.note(held).catch(() => undefined);
    }
  }

  private check(held: Held) {
    if (!held.returned || held.theirs || held.lost || !held.claudes.every(claude => claude.ended) || !this.list.has(held)) return;
    this.over(held);
    this.forget(held);
  }

  private over(held: Held) {
    this.list.delete(held);
    for (const record of this.records) {
      if (!record.held.delete(held)) continue;
      if (record.made && record.held.size === 0 && record.missing.length === 0) this.tidy(record);
      else this.write(record);
    }
    held.end();
    this.tell();
  }

  /** Its file says nothing any more. When it cannot be deleted, the next Bridge finds out the same. */
  private forget(held: Held) {
    void this.options.files?.removeRunning(held.scope, held.id).catch(() => undefined);
  }

  /** When a run is over and none of its Claude Codes is left: one more look, unless it is done already. */
  private async settle(held: Held) {
    this.check(held);
    if (this.list.has(held) && held.returned && held.claudes.every(claude => claude.claude.gone())) await this.look([held]);
  }

  private active(held: Held) {
    if (held.theirs) return false;
    if (held.stopping) return !held.returned || !held.claudes.every(claude => claude.settled);
    return held.claudes.some(claude => claude.followed && !claude.closed);
  }

  private follow() {
    if (this.looking) return;
    this.looking = true;
    void (async () => {
      try {
        for (;;) {
          const active = this.ending ? [] : [...this.list].filter(held => this.active(held));
          if (active.length === 0) return;
          const began = performance.now();
          await this.look(active);
          const every = active.some(held => began - held.hurriedAt < hurriedMs) ? lookEveryMs : slowLookEveryMs;
          await new Promise<void>(resolve => { setTimeout(resolve, Math.max(every - (performance.now() - began), 0)).unref(); });
        }
      } finally {
        this.looking = false;
      }
    })();
  }
}
