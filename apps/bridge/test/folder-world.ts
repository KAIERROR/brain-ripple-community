// A ps, signals and Claude Codes that the test holds in its hand, for the tests of the list of folder tasks.
import type { StartedClaude } from '../src/claude-process.ts';
import type { ProcessRow, ProcessesRead } from '../src/processes.ts';

const user = process.getuid?.() ?? 0;
// No real program has numbers this high.
export const bridgeGroup = 4_500_000;

/** What ps shows, and what was sent. */
export class World {
  readonly rows = new Map<number, ProcessRow>();
  readonly sent: string[] = [];
  ps: 'reads' | 'fails' | 'too slow' | 'cut off' = 'reads';
  /** What it takes to end a program; undefined: nothing does. */
  endsAt: 'SIGTERM' | 'SIGKILL' | undefined = 'SIGTERM';
  private next = 5_000_000;

  constructor() {
    this.rows.set(process.pid, { pid: process.pid, ppid: 1, pgid: bridgeGroup, uid: user, started: 'the Bridge' });
  }

  /** In a group of its own unless `pgid` says otherwise. */
  start(ppid: number, more: { pid?: number; pgid?: number; uid?: number } = {}) {
    const started = 'start ' + String(this.next += 1);
    const pid = more.pid ?? this.next;
    this.rows.set(pid, { pid, ppid, pgid: more.pgid ?? pid, uid: more.uid ?? user, started });
    return pid;
  }

  end(pid: number) {
    this.rows.delete(pid);
    for (const row of this.rows.values()) if (row.ppid === pid) this.rows.set(row.pid, { ...row, ppid: 1 });
  }

  endAll() {
    for (const pid of [...this.rows.keys()]) if (pid !== process.pid) this.end(pid);
  }

  readonly read = async (): Promise<ProcessesRead> => {
    await Promise.resolve();
    if (this.ps === 'too slow') await new Promise(resolve => setTimeout(resolve, 1000));
    if (this.ps === 'fails' || this.ps === 'too slow') throw new Error('ps failed');
    return { rows: new Map(this.rows), whole: this.ps !== 'cut off' };
  };

  readonly send = (target: number, signal: NodeJS.Signals) => {
    this.sent.push(String(target) + ' ' + signal);
    if (this.endsAt === undefined || (this.endsAt === 'SIGKILL' && signal !== 'SIGKILL')) return;
    for (const row of [...this.rows.values()]) if (target < 0 ? row.pgid === -target : row.pid === target) this.end(row.pid);
  };
}

/** A Claude Code of a Bridge, and in its group. */
export class Claude implements StartedClaude {
  readonly pid: number;
  readonly got: string[] = [];
  endsAt: World['endsAt'] = 'SIGTERM';
  private readonly world: World;
  private over = false;
  private readonly told: (() => void)[] = [];

  constructor(world: World, bridge = process.pid) {
    this.world = world;
    this.pid = world.start(bridge, { pgid: world.rows.get(bridge)?.pgid ?? bridgeGroup });
  }

  readonly gone = () => this.over;
  readonly onGone = (told: () => void) => { if (this.over) told(); else this.told.push(told); };
  readonly kill = (signal: NodeJS.Signals) => {
    this.got.push(signal);
    if (this.endsAt === 'SIGTERM' || this.endsAt === signal) this.end();
  };

  end() {
    if (this.over) return;
    this.over = true;
    this.world.end(this.pid);
    for (const told of this.told) told();
  }
}
