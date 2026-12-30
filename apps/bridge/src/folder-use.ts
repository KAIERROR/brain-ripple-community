// Which local tasks hold which authorized folders, from before their Claude Code starts until they count as ended, with
// the programs they left. A folder that is revoked or narrowed asks this list whom to stop, and whether they have ended.
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';

import type { StartedClaude } from './claude-process.ts';
import { FolderFailure, inside, overlaps, usableBy, writableBy } from './folders.ts';
import type { AgentKind, FolderChange, FolderHooks, StoredFolder } from './folders.ts';
import { processesTimeoutMs, readProcesses } from './processes.ts';
import type { ReadProcesses } from './processes.ts';
import { Programs, sendSignal } from './programs.ts';
import type { SendSignal } from './programs.ts';

/** From the moment the Bridge reads the line. The App waits ten seconds and then says that nothing runs here. */
export const stopWaitMs = 8000;
const lookEveryMs = 250;
/** When the latest request to stop is older than this, what is left is looked at less often. */
const hurriedMs = 10_000;
const slowLookEveryMs = 2000;

type StillStopping = NonNullable<DesktopOutput<'folders_list'>['stopping']>[number];

/** What the engine tells about one run. */
export interface FolderRun {
  started: (claude: StartedClaude) => void;
  /** A command was allowed just now. */
  allowed: () => void;
  /** Looks once at what this run has started. Never throws, and takes as long as one ps at most. */
  look: () => Promise<void>;
  /** The run was stopped, by whomever: what it starts is followed until its Claude Code is gone or the Bridge ends. */
  aborted: () => void;
  /** The run is over. Says nothing about its programs. */
  returned: () => void;
}

export interface FolderTask { taskId: string; agent: AgentKind; key: string }

interface Held extends FolderTask {
  folders: readonly { id: string; path: string; name: string; writable: boolean }[];
  claudes: Programs[];
  returned: boolean;
  /** Told to stop because of a folder. */
  stopping: boolean;
  /** The latest moment it was told to stop. */
  hurriedAt: number;
  ended: Promise<void>;
  end: () => void;
}

/** The runs that a change is about. */
export type Using = ReadonlySet<Held>;

/** What `remember` notes about a change that revoked or narrowed a folder: kept in memory until each task in `held` has ended. */
interface TakenAway {
  key: string;
  id: string;
  path: string;
  name: string;
  since: string;
  revoked: boolean;
  read_only: boolean;
  staff_only: boolean;
  /** The runs themselves and not their task ids: the same task may run again with other folders. */
  held: Set<Held>;
}

export interface FolderUseOptions {
  /** Ends these tasks the way the service does. */
  stopTasks: (ids: readonly string[]) => void;
  read?: ReadProcesses;
  send?: SendSignal;
  now?: () => Date;
  /** For tests only: between reading a key's folders and putting the task on the list; while a list is being saved. */
  foldersRead?: () => Promise<void>;
  saving?: () => Promise<void>;
}

export class FolderUse {
  private readonly options: FolderUseOptions;
  private readonly list = new Set<Held>();
  private readonly records = new Set<TakenAway>();
  /** Goes up with every change that is marked `narrower`, in the same step in which the list is asked again. */
  private version = 0;
  private looking = false;
  private ending = false;

  constructor(options: FolderUseOptions) { this.options = options; }

  /** Reads the folders for a task that starts, and puts it on the list in the same step: when one of them is revoked or
   *  narrowed, the change finds the task there, or the task gets the new folders. */
  async start(task: FolderTask, load: () => Promise<StoredFolder[]>): Promise<{ folders: StoredFolder[]; run: FolderRun | undefined }> {
    for (;;) {
      const { version } = this;
      const folders = await load();
      await this.options.foldersRead?.();
      if (version === this.version) return { folders, run: this.hold(task, folders) };
    }
  }

  private hold(task: FolderTask, folders: readonly StoredFolder[]): FolderRun | undefined {
    // Also a folder that is not there now: its disk may come back while the task runs.
    const usable = folders.filter(folder => usableBy(folder, task.agent));
    if (usable.length === 0) return undefined;
    let end = () => { /* set below, before anyone can call it */ };
    const ended = new Promise<void>(resolve => { end = resolve; });
    const held: Held = {
      ...task, folders: usable.map(folder => ({ id: folder.id, path: folder.path, name: folder.name, writable: writableBy(folder, task.agent) })),
      claudes: [], returned: false, stopping: false, hurriedAt: 0, ended, end,
    };
    this.list.add(held);
    return {
      started: claude => {
        held.claudes.push(new Programs(claude, this.options.send ?? sendSignal));
        claude.onGone(() => { void this.settle(held); });
      },
      allowed: () => { held.claudes.at(-1)?.allowed(); },
      look: () => this.look([held]),
      aborted: () => {
        for (const claude of held.claudes) claude.followed = true;
        held.hurriedAt = performance.now();
        this.follow();
      },
      returned: () => {
        if (held.returned) return;
        held.returned = true;
        void this.settle(held);
      },
    };
  }

  /** For the store: asks first, then stops. `told` gets the runs that have to end before the change counts as done. */
  hooks(key: string, confirm: boolean, told: (using: Using) => void): FolderHooks {
    return {
      check: async change => {
        await this.lookAgain(this.using(key, change));
        if (!confirm && [...this.using(key, change)].some(held => !held.stopping)) throw new FolderFailure('in_use');
      },
      saving: this.options.saving,
      // Nothing is waited for in here: no task can come in between.
      saved: change => {
        if (change.narrower) this.version += 1;
        const using = this.using(key, change);
        this.remember(key, change);
        this.stop(using);
        told(using);
      },
    };
  }

  /** Whether there is a record of the folder with this id: a task in its `held` has not ended. */
  remembers(key: string, id: string) { return [...this.records].some(record => record.key === key && record.id === id); }

  private gives(folder: Held['folders'][number], held: Held, key: string, saved: readonly StoredFolder[]) {
    // The list of another key is not read: whatever it says, the folder was taken away here.
    const now = held.key === key ? saved.find(each => each.id === folder.id) : undefined;
    return { now, less: !now || !usableBy(now, held.agent) || (folder.writable && !writableBy(now, held.agent)) };
  }

  private meets(held: Held, key: string, target: StoredFolder, change: FolderChange) {
    return held.folders.some(folder => (folder.id === target.id || (change.narrower && overlaps(folder.path, target.path)))
      && this.gives(folder, held, key, change.saved).less);
  }

  /** The runs that have to end for this change: found by `meets`, by `all`, or in `records` of earlier changes of the same folders. */
  private using(key: string, change: FolderChange): Using {
    const found = new Set<Held>();
    for (const held of this.list) {
      if (change.targets.some(target => this.meets(held, key, target, change))
        || (change.all && held.key === key && held.folders.some(folder => this.gives(folder, held, key, change.saved).less))) found.add(held);
    }
    for (const record of this.records) {
      if (record.key !== key || !(change.all || change.ids.includes(record.id))) continue;
      const now = change.saved.find(folder => folder.id === record.id);
      if (now && !(record.read_only && now.access === 'read') && !(record.staff_only && now.agents === 'staff')) continue;
      for (const held of record.held) found.add(held);
    }
    return found;
  }

  private remember(key: string, change: FolderChange) {
    if (!change.narrower) return;
    for (const target of change.targets) {
      const held = new Set([...this.list].filter(each => this.meets(each, key, target, change)));
      if (held.size === 0) continue;
      this.records.add({
        key, id: target.id, path: target.path, name: target.name, since: (this.options.now?.() ?? new Date()).toISOString(),
        revoked: change.revoked, read_only: change.read_only, staff_only: change.staff_only, held,
      });
    }
  }

  private stop(using: Using) {
    for (const held of using) {
      held.hurriedAt = performance.now();
      if (held.returned) for (const claude of held.claudes) claude.direct = true;
      // Only a run that is not over: the same task may already run again, with other folders.
      else if (!held.stopping) this.options.stopTasks([held.taskId]);
      held.stopping = true;
    }
    if (using.size > 0) this.follow();
  }

  /** True when all of them have ended by then. Otherwise `follow` goes on with those that it may still find. */
  async ended(using: Using, readAt: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(readAt + stopWaitMs - performance.now(), 0)); timer.unref(); });
    await Promise.race([Promise.all([...using].map(held => held.ended)), late]);
    clearTimeout(timer);
    return [...using].every(held => !this.list.has(held));
  }

  /** What `folders_list` gives as `stopping`. One for each real path, and never another key's names. */
  async stillStopping(key: string, saved: readonly StoredFolder[]): Promise<StillStopping[]> {
    await this.lookAgain(this.list);
    type Found = Omit<TakenAway, 'key' | 'since'> & { since?: string | undefined };
    const found: Found[] = [...this.records].filter(record => record.key === key);
    for (const held of this.list) {
      if (held.key !== key) continue;
      for (const folder of held.folders) {
        if (found.some(each => each.id === folder.id && each.held.has(held))) continue;
        const { now, less } = this.gives(folder, held, key, saved);
        if (!less) continue;
        const staffOnly = now !== undefined && !usableBy(now, held.agent);
        // Before the recorded ones: the name of the last one is shown.
        found.unshift({
          id: folder.id, path: folder.path, name: now?.name ?? folder.name,
          revoked: !now, staff_only: staffOnly, read_only: now !== undefined && !staffOnly, held: new Set([held]),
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
      return {
        id: newest?.id ?? '', name: newest?.name ?? '', change,
        ...(change === 'revoked' && outer && { outer_name: outer.name }),
        ...(saved.some(folder => folder.path !== path && inside(path, folder.path)) && { inner_granted: true }),
        ...(since !== undefined && { since }),
        ...(all.some(each => [...each.held].some(held => held.returned && held.claudes.some(claude => claude.unsure))) && { restart_needed: true }),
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
    const left = [...this.list].filter(held => everything || held.stopping);
    for (const held of left) for (const claude of held.claudes) claude.askAgain();
    const open = (held: Held) => this.list.has(held) && !(held.returned && held.claudes.every(claude => claude.settled));
    while (left.some(open) && performance.now() < until) {
      await this.look(left, claude => { claude.last = true; });
      await new Promise(resolve => setTimeout(resolve, Math.min(lookEveryMs, Math.max(until - performance.now(), 0))));
    }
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
    for (const held of all) {
      for (const claude of held.claudes) {
        before?.(claude);
        const counted = claude.note(read, began);
        if (held.stopping || claude.last) claude.stop(counted ? read : undefined);
      }
      this.check(held);
    }
  }

  private check(held: Held) {
    if (!held.returned || !held.claudes.every(claude => claude.ended) || !this.list.delete(held)) return;
    for (const record of this.records) if (record.held.delete(held) && record.held.size === 0) this.records.delete(record);
    held.end();
  }

  /** When a run is over and none of its Claude Codes is left: one more look, unless it is done already. */
  private async settle(held: Held) {
    this.check(held);
    if (this.list.has(held) && held.returned && held.claudes.every(claude => claude.claude.gone())) await this.look([held]);
  }

  private active(held: Held) {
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

