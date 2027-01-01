// One Mac on which a Bridge ends and starts again, or on which two run side by side. Real: the list of folder tasks, its
// files, the App's channel, the engines' start of a task and the leaving. The programs are in the test's hand, and so is the
// clock of the commands that wait for the files: it stands still until a test moves it.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';

import { folderRunner, folderWaiting, memberGate, replyPrefix, serveDesktop } from '../src/desktop-channel.ts';
import { executeWithEngines, type LocalEngine } from '../src/engine.ts';
import { forgetCompany } from '../src/folder-lists.ts';
import { FolderUse, stopWaitMs, type FolderRun } from '../src/folder-use.ts';
import { folderStore, pairingMark, type AgentKind, type StoredFolder } from '../src/folders.ts';
import { leaveWorkspace } from '../src/leaving.ts';
import { LocalRights } from '../src/local-rights.ts';
import { localScopeOf, scopePaths, unlimited } from '../src/local-scope.ts';
import type { ProcessesRead } from '../src/processes.ts';
import { UseFiles, useFileActions, type RunningKept, type StoppingKept, type UseFileActions } from '../src/use-files.ts';
import { until } from './bridge-place.ts';
import { Claude, World } from './folder-world.ts';

/** Every Bridge on this Mac runs with the same pairing. */
const pairing = pairingMark('fake_pairing_token');
/** For an answer that has to be that something still runs: long enough for the first looks when ps is quick. */
export const soonMs = 400;
/** Longer than it takes from the request to end until a program is made to. */
export const patientMs = 4000;

export type Answer = { ok: true; output: unknown } | { ok: false; error: string };
export const revoked = (tasks: string[], count = 1): Answer => ({ ok: true, output: { revoked: count, stopped_task_ids: tasks } });
export const inUse: Answer = { ok: false, error: 'in_use' };
export const stillStopping: Answer = { ok: false, error: 'still_stopping' };
export const offline: Answer = { ok: false, error: 'bridge_offline' };

/** Something to wait for, and how to say that it is there. */
export function gate() {
  let open = () => { /* set below, before anyone can call it */ };
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}
export const never = <T>() => new Promise<T>(() => undefined);
/** What comes within this time, or that nothing did. */
export const within = <T>(ms: number, work: Promise<T>): Promise<T | 'nothing yet'> =>
  Promise.race([work, sleep(ms, 'nothing yet' as const, { ref: false })]);
/** Long enough for a wrong answer to come. */
export const shortMs = 200;

interface Said { running: RunningKept; stopping: StoppingKept }
export interface KeptFile<T> { path: string; id: string; says: T }

export class Mac {
  readonly home: string;
  /** Where the Bridge keeps its data. */
  readonly root: string;
  readonly world = new World();
  /** The id of this start of the Mac. Undefined: nobody can tell. */
  boot: string | undefined = randomUUID();
  time = '2026-12-28T01:00:00.000Z';
  private readonly dir: string;
  private readonly bridges: Bridge[] = [];

  constructor(dir: string) {
    this.dir = dir;
    this.home = join(dir, 'home');
    this.root = join(this.home, '.brain-ripple');
    // Every Bridge here gets a number of its own.
    this.world.rows.delete(process.pid);
  }

  static async start() {
    const mac = new Mac(await realpath(await mkdtemp(join(tmpdir(), 'bridge-mac-'))));
    await mkdir(mac.root, { recursive: true });
    return mac;
  }

  get roots() { return { dataRoot: this.root, workRoot: join(this.dir, 'work'), projectsRoot: join(this.dir, 'projects') }; }

  async folder(name: string) {
    const path = join(this.home, 'Projects', name);
    await mkdir(path, { recursive: true });
    return path;
  }

  bridge(setup: Setup = {}) {
    const bridge = new Bridge(this, setup);
    this.bridges.push(bridge);
    return bridge;
  }

  /** The Mac is started again: no program is left. */
  restart() {
    for (const bridge of this.bridges) bridge.crash();
    this.world.rows.clear();
    this.boot = randomUUID();
  }

  store(key: string) { return folderStore({ root: scopePaths({ key }, this.roots).root, pairing, home: this.home }); }
  /** What this key has here: its folder with the lists, and the one its tasks work in. */
  places(key: string) {
    const { root, cwd } = scopePaths({ key }, this.roots);
    return [root, cwd].filter(path => existsSync(path));
  }

  /** The folders on the list of this key, as the file has them. */
  listed(key: string) {
    const { file } = this.store(key);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { folders: StoredFolder[] }).folders : [];
  }

  /** The files of this kind, whoever's they are. */
  files<K extends keyof Said>(kind: K): KeptFile<Said[K]>[] {
    const scopes = join(this.root, 'scopes');
    return namesIn(scopes).flatMap(scope => namesIn(join(scopes, scope, kind)).filter(name => name.endsWith('.json')).map(name => {
      const path = join(scopes, scope, kind, name);
      return { path, id: name.split('.')[1] ?? '', says: JSON.parse(readFileSync(path, 'utf8')) as Said[K] };
    }));
  }

  /** Somebody left the workspace here while a task had not been seen to end. */
  mark() {
    mkdirSync(join(this.root, 'left'), { recursive: true });
    writeFileSync(join(this.root, 'left', this.boot ?? ''), '');
  }

  get marks() { return namesIn(join(this.root, 'left')); }

  async remove() {
    for (const bridge of this.bridges) bridge.crash();
    await rm(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
const namesIn = (path: string) => existsSync(path) ? readdirSync(path) : [];

export interface Setup {
  key?: string | null | undefined;
  /** In place of the real access to the files of the tasks. */
  actions?: Partial<UseFileActions>;
  /** The number that an earlier Bridge had. */
  pid?: number;
}

interface Timer { at: number; run: () => void }

export class Bridge {
  readonly pid: number;
  readonly use: FolderUse;
  /** What the heartbeats said, as in the Bridge itself. */
  readonly rights: LocalRights;
  readonly mac: Mac;
  actions: Partial<UseFileActions>;
  /** While a list of folders is being saved: the new one is written, and not in its place yet. */
  saving: (() => Promise<void>) | undefined;
  /** How long a command waits for tasks to end. */
  waitMs = patientMs;
  /** How long the end of the Bridge waits for its tasks: the last look has one second of it. */
  endMs = 1200;
  /** The commands in the order of their answers. */
  readonly answered: string[] = [];
  /** The tasks that were told to stop, and those whose Claude Code was opened by the engine. */
  readonly stopped: string[] = [];
  /** What their results say, for those that were told why. */
  readonly whyStopped = new Map<string, string>();
  readonly opened: string[] = [];
  /** When the person's data here is about to be deleted, and whether it is. */
  forgets: (() => void) | undefined;
  forgetting = false;
  /** What the App was told: whether a task may still run. And how long that takes to reach it. */
  readonly unfinished: boolean[] = [];
  telling: (() => Promise<void>) | undefined;
  /** When a task that starts has just seen that it may. */
  looked: (() => void) | undefined;
  private readonly commands: ReturnType<typeof memberGate>;
  private readonly running = new Map<string, () => void>();
  private readonly tasks = new Set<AbortController>();
  private dead = false;
  private latest: string | null | undefined;
  private readonly lines: string[] = [];
  private more = gate();
  private readonly asked = new Map<string, (answer: Answer) => void>();
  private next = 0;
  private clock = 0;
  private readonly timers = new Set<Timer>();

  constructor(mac: Mac, setup: Setup) {
    this.mac = mac;
    this.actions = setup.actions ?? {};
    this.pid = mac.world.start(1, setup.pid === undefined ? {} : { pid: setup.pid });
    this.use = new FolderUse({
      stopTasks: (ids, why) => {
        for (const id of ids) {
          this.stopped.push(id);
          if (why !== undefined) this.whyStopped.set(id, why);
          this.running.get(id)?.();
        }
      },
      read: () => this.ps(),
      send: (target, signal) => { if (!this.dead) mac.world.send(target, signal); },
      now: () => new Date(mac.time),
      files: new UseFiles({ boot: mac.boot, root: mac.root, actions: this.watched() }),
      saving: async () => { await this.saving?.(); await this.alive(); },
      onUnfinished: async unfinished => {
        this.unfinished.push(unfinished);
        await this.telling?.();
      },
    });
    this.rights = new LocalRights({ use: this.use });
    const key = 'key' in setup ? setup.key : 'lk_mine';
    if (key !== undefined) this.key = key;
    const keyFor = (command: string, input: unknown) => this.rights.keyFor(command, input);
    this.commands = memberGate(folderRunner(keyFor, pairing, mac.roots, { home: mac.home }, this.use, undefined, () => this.rights.signal()));
    void serveDesktop(this.read(), {
      run: (command, input, moment) => this.commands.run(command, input,
        { readAt: performance.now() - stopWaitMs + this.waitMs, saved: () => { moment?.saved?.(); } }),
      write: line => { this.told(line); },
      secrets: () => this.rights.secrets(),
      waiting: {
        ...folderWaiting(this.use, keyFor, pairing, this.commands.onLeave, mac.roots),
        now: () => this.clock,
        after: (ms, run) => {
          const timer = { at: this.clock + ms, run };
          this.timers.add(timer);
          return () => { this.timers.delete(timer); };
        },
      },
    });
  }

  /** The key of the latest heartbeat. Undefined: none was answered yet. */
  get key() { return this.latest; }
  /** One heartbeat with this key, or without one. */
  set key(key: string | null | undefined) { this.beat(key === null || key === undefined ? {} : { local_key: key }); }

  /** One heartbeat that the service answered. */
  beat(answer: { local_key?: string; local_key_off?: string }) {
    this.latest = answer.local_key ?? null;
    this.rights.heard(answer);
  }

  /** A Bridge that is gone does nothing any more, and nothing it waited for comes back. */
  private alive() { return this.dead ? never<undefined>() : Promise.resolve(); }

  /** Its own number is the one of this process, and ps and the files have the one it has on this Mac. */
  private seen(pid: number) { return pid === this.pid ? process.pid : pid; }
  private async ps(): Promise<ProcessesRead> {
    const read = await this.mac.world.read();
    await this.alive();
    return {
      ...read,
      rows: new Map([...read.rows.values()].map(row => [this.seen(row.pid), { ...row, pid: this.seen(row.pid), ppid: this.seen(row.ppid) }])),
    };
  }

  private watched(): UseFileActions {
    const act = () => ({ ...useFileActions, ...this.actions });
    const own = `"bridge":{"pid":${String(this.pid)}`;
    const here = `"bridge":{"pid":${String(process.pid)}`;
    const now = <T>(work: () => T) => {
      if (this.dead) throw new Error('this Bridge is gone');
      return work();
    };
    const later = async <T>(work: () => Promise<T>) => {
      await this.alive();
      const done = await work();
      await this.alive();
      return done;
    };
    return {
      listNow: path => now(() => act().listNow(path)),
      readNow: path => now(() => act().readNow(path).replace(own, here)),
      writeNow: (path, text) => { now(() => { act().writeNow(path, text.replace(here, own)); }); },
      removeNow: path => { now(() => { act().removeNow(path); }); },
      list: path => later(() => act().list(path)),
      read: path => later(async () => (await act().read(path)).replace(own, here)),
      write: (path, text) => later(() => act().write(path, text.replace(here, own))),
      remove: path => later(() => act().remove(path)),
    };
  }

  private async* read() {
    for (;;) {
      const line = this.lines.shift();
      if (line !== undefined) yield line;
      else await this.more.opened;
    }
  }

  private told(line: string) {
    if (this.dead) return;
    const { id, ...answer } = JSON.parse(line.slice(replyPrefix.length)) as Answer & { id: string };
    this.asked.get(id)?.(answer);
  }

  /** One line of the App. */
  ask(command: string, input: unknown = {}) {
    const id = String(this.next += 1);
    const answer = new Promise<Answer>(resolve => {
      this.asked.set(id, given => { this.answered.push(command); resolve(given); });
    });
    this.lines.push(JSON.stringify({ id, command, input }));
    this.more.open();
    this.more = gate();
    return answer;
  }

  async done(command: string, input: unknown = {}) {
    const answer = await this.ask(command, input);
    if (!answer.ok) throw new Error(command + ': ' + answer.error);
    return answer.output;
  }

  async add(path: string, settings: Partial<Pick<StoredFolder, 'access' | 'agents' | 'max_data_level'>> = {}) {
    const added = await this.done('folder_add', { path, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal', ...settings });
    return (added as { id: string }).id;
  }
  list = async () => await this.done('folders_list') as DesktopOutput<'folders_list'>;
  stopping = async () => (await this.list()).stopping ?? [];

  /** How many commands wait for the files. */
  get aside() { return this.timers.size; }

  /** The clock of the commands that wait. */
  advance(ms: number) {
    this.clock += ms;
    for (const timer of [...this.timers]) {
      if (timer.at > this.clock) continue;
      this.timers.delete(timer);
      timer.run();
    }
  }

  /** A task whose Claude Code runs, and that the files know. Told to stop, its run ends, and so does Claude Code unless it
   *  `stays`. `allowed`: it was allowed a command. */
  async work(name: string, { agent = 'staff', stays = false, allowed = false, key = this.key ?? '', noted = true }: {
    agent?: AgentKind; stays?: boolean; allowed?: boolean; key?: string; noted?: boolean;
  } = {}) {
    const id = 'tsk_' + name;
    await this.use.ready();
    // The engines make these two before a task is noted.
    const { root, cwd } = scopePaths({ key }, this.mac.roots);
    for (const path of [cwd, root]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const { run } = await this.use.start({ taskId: id, agent, key }, this.mac.store(key).load);
    await run.opening(false);
    const claude = new Claude(this.mac.world, this.pid);
    if (stays) claude.endsAt = undefined;
    run.started(claude);
    const finish = () => {
      if (this.running.get(id) === stop) this.running.delete(id);
      run.returned();
    };
    const stop = () => {
      run.aborted();
      if (!stays) claude.end();
      finish();
    };
    this.running.set(id, stop);
    if (allowed) await run.allowed();
    if (noted) await until('the note about ' + id, () => this.noted(id)?.claudes[0]?.started !== undefined);
    return { run, claude, finish };
  }

  /** What the file of this task says. */
  noted = (taskId: string) => this.mac.files('running').find(file => file.says.task_id === taskId)?.says;

  /** A task that ended as it should while `start` had left something behind. */
  async finished(name: string, start: (claude: number) => void, task?: { run: FolderRun; claude: Claude; finish: () => void }) {
    const { run, claude, finish } = task ?? await this.work(name, { allowed: true });
    start(claude.pid);
    await run.look();
    claude.end();
    finish();
    await until('the last look at tsk_' + name, () => this.noted('tsk_' + name)?.claudes[0]?.whole !== false);
  }

  /** A task as the service gives it, through the engines. Its Claude Code answers at once. */
  task(name: string, key = this.key ?? '') {
    const over = new AbortController();
    this.tasks.add(over);
    const engine: LocalEngine = {
      id: 'claude', detect: () => Promise.resolve({ engine: 'claude', account: 'personal', models: ['fake'] }),
      run: ({ task }) => { this.opened.push(task.task_id); return Promise.resolve({ text: '好', model: 'fake' }); },
    };
    const result = executeWithEngines([engine], new Map(), {
      scopeOf: localScopeOf, roots: this.mac.roots, pairing, use: this.use, limits: () => Promise.resolve(unlimited),
      arriving: (key, signal) => {
        const arrival = this.rights.arriving(key, signal);
        return {
          may: () => {
            const may = arrival.may();
            if (may) this.looked?.();
            return may;
          },
          wait: arrival.wait,
        };
      },
    })({
      task_id: 'tsk_' + name, agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
      prompt: 'work', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'],
      local: true, local_key: key, local_agent: 'staff', conversation_id: 'msg_' + name,
    }, { signal: over.signal, emit: () => Promise.resolve({ results: [] }), requestAction: () => Promise.resolve(true) });
    result.catch(() => undefined);
    return { result, cancel: () => { over.abort(); } };
  }

  /** The service says that the person is no longer a member: the tasks end first, as in the Bridge itself. */
  async leave() {
    const { key } = this;
    if (typeof key !== 'string') throw new Error('no key');
    for (const over of this.tasks) over.abort();
    for (const stop of [...this.running.values()]) stop();
    await this.use.end(true, this.endMs);
    this.rights.leave();
    await leaveWorkspace(key, {
      use: this.use, commands: this.commands,
      forget: async left => {
        this.forgetting = true;
        this.forgets?.();
        await this.alive();
        await forgetCompany(left, this.mac.roots);
      },
    });
  }

  /** It is gone from one moment to the next. Its programs stay, as orphans. */
  crash() {
    if (this.dead) return;
    this.dead = true;
    this.mac.world.end(this.pid);
  }
}
