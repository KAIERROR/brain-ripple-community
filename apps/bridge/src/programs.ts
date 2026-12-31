// The programs that one Claude Code of a task started: which ones still run, and ending them. Found through ps, so a
// program whose parent ended between two reads may be missed; the App says that a restart of the Mac is the sure way.
import type { StartedClaude } from './claude-process.ts';
import type { ProcessesRead, ProcessRow, Processes } from './processes.ts';
import type { ClaudeKept } from './use-files.ts';

/** At least this long from the first request to end until the program is made to. */
export const programGraceMs = 2000;

/** Sends to one program, or to a whole group when the number is negative. */
export type SendSignal = (target: number, signal: NodeJS.Signals) => void;
export const sendSignal: SendSignal = (target, signal) => {
  try {
    process.kill(target, signal);
  } catch { /* It ended by itself, or belongs to somebody else: the next read tells. */ }
};

/** A Claude Code of a Bridge that has ended, known only from its file: ps alone tells whether it still runs. */
class LeftClaude implements StartedClaude {
  private readonly number: number | undefined;
  private readonly started: string | undefined;
  private readonly send: SendSignal;
  private over: boolean;
  /** A program has its number, and nobody can tell whether it is this one. */
  unclear = false;

  constructor(kept: ClaudeKept, send: SendSignal) {
    this.number = kept.pid;
    this.started = kept.started;
    this.send = send;
    this.over = kept.pid === undefined;
  }

  /** 0 when it is gone: the number may belong to another program by now. */
  get pid() { return this.over ? 0 : this.number ?? 0; }
  readonly gone = () => this.over;
  readonly onGone = () => { /* Only a read can tell: see `Programs.note`. */ };
  readonly kill = (signal: NodeJS.Signals) => { if (!this.over && !this.unclear && this.number !== undefined) this.send(this.number, signal); };

  row(rows: Processes) {
    const row = this.over || this.number === undefined ? undefined : rows.get(this.number);
    return row && !this.unclear ? row : undefined;
  }

  /** Says whether this read is the first one without it. */
  look(rows: Processes) {
    if (this.over || this.number === undefined) return false;
    const row = rows.get(this.number);
    this.unclear = row !== undefined && this.started === undefined;
    this.over = !row || (!this.unclear && row.started !== this.started);
    return this.over;
  }
}

export class Programs {
  readonly claude: StartedClaude;
  private readonly send: SendSignal;
  private claudeStarted: string | undefined;
  /** Those that ran at the last read that counted, by number, with their start time. */
  private readonly known = new Map<number, string>();
  /** Groups that may count as a whole: led by a program of this Claude Code, never the Bridge's own group. */
  private readonly groups = new Set<number>();
  private readonly asked = new Map<string, number>();
  private claudeAsked: number | undefined;
  /** When the last read that counted began. */
  private readAt = -Infinity;
  private goneAt = Infinity;
  private allowedAt = -Infinity;
  private seenAt = -Infinity;
  /** The run was stopped, by whomever: read again and again until this Claude Code is gone or the Bridge ends. */
  followed = false;
  /** Told to stop when its run was over already: the Bridge ends this Claude Code itself. */
  direct = false;
  /** The Bridge itself ends, and nothing is left to wait for. */
  last = false;
  private lastLook = -Infinity;
  /** A command is about to be allowed: noted on the disk before the yes is given. */
  mayRun = false;
  /** What the file of an earlier Bridge says, and the group which that Bridge was in. */
  private former: { claude: LeftClaude; kept: ClaudeKept; bridgeGroup: number | undefined } | undefined;

  constructor(claude: StartedClaude, send: SendSignal = sendSignal) {
    this.claude = claude;
    this.send = send;
    claude.onGone(() => { this.goneAt = performance.now(); });
  }

  /** From the file of a Bridge that has ended. Nothing is known about it until the first read that counts. */
  static left(kept: ClaudeKept, bridgeGroup: number | undefined, send: SendSignal = sendSignal) {
    const claude = new LeftClaude(kept, send);
    const programs = new Programs(claude, send);
    programs.former = { claude, kept, bridgeGroup };
    if (claude.gone()) programs.goneAt = 0;
    for (const { pid, started } of kept.programs) programs.known.set(pid, started);
    for (const group of kept.groups) if (programs.mayBeGroup(group)) programs.groups.add(group);
    return programs;
  }

  /** What a later Bridge has to know. */
  kept(): ClaudeKept {
    const programs = [...this.known].map(([pid, started]) => ({ pid, started }));
    const groups = [...this.groups];
    if (this.former) return { ...this.former.kept, programs, groups };
    return {
      state: 'open', pid: this.claude.pid, ...(this.claudeStarted && { started: this.claudeStarted }), programs, groups,
      allowed: this.mayRun || this.allowedAt > -Infinity,
      whole: this.claude.gone() && this.readAt > this.goneAt && !this.unsure,
    };
  }

  /** Never the group of the Bridge that started it: other programs of the person may be in there. */
  private mayBeGroup(group: number) {
    return !this.former || (this.former.bridgeGroup !== undefined && this.former.bridgeGroup !== group);
  }

  /** A command was allowed. The time of the yes, not of the question: what it starts can only come after this. */
  allowed(at = performance.now()) { this.allowedAt = at; }

  private get left() { return this.known.size > 0 || this.groups.size > 0; }

  /** A command was allowed, and no read since then saw this Claude Code run: nobody knows what it left behind. */
  get unsure() {
    // Its Bridge ended before the last look, or before it could note which program it had started.
    if (this.former) return this.former.claude.unclear || this.former.kept.state === 'opening' || (this.former.kept.allowed && !this.former.kept.whole);
    return this.claude.gone() && this.allowedAt > -Infinity && this.seenAt <= this.allowedAt;
  }

  /** Nothing more to find or to end. Not the same as `ended`: it may still be unsure. */
  get settled() { return this.ended || (this.readAt > this.goneAt && !this.left); }

  /** It was looked at once more after Claude Code was gone, whatever came of it. */
  get closed() { return this.lastLook > this.goneAt; }

  get ended() {
    if (!this.claude.gone()) return false;
    if (!this.former && this.allowedAt === -Infinity && this.seenAt === -Infinity) return true;
    return !this.unsure && this.readAt > this.goneAt && !this.left;
  }

  /** Adds what one read shows. `began`: when it began. Says whether it counted. */
  note(read: ProcessesRead | undefined, began: number) {
    this.lastLook = Math.max(this.lastLook, began);
    const bridge = read?.rows.get(process.pid);
    // Without the Bridge's own row nobody can tell which group is the Bridge's: as if ps had failed.
    if (!read?.whole || !bridge || began <= this.readAt) return false;
    this.readAt = began;
    const { rows } = read;
    if (this.former?.claude.look(rows)) this.goneAt = began - 1;
    const children = new Map<number, ProcessRow[]>();
    const members = new Map<number, ProcessRow[]>();
    for (const row of rows.values()) {
      children.set(row.ppid, [...children.get(row.ppid) ?? [], row]);
      members.set(row.pgid, [...members.get(row.pgid) ?? [], row]);
    }

    const ours = new Set<number>();
    const add = (row: ProcessRow) => {
      const open = [row];
      for (let next = open.pop(); next; next = open.pop()) {
        if (ours.has(next.pid) || next.pid === process.pid || next.pid === this.claude.pid) continue;
        ours.add(next.pid);
        open.push(...children.get(next.pid) ?? []);
      }
    };
    for (const [pid, started] of this.known) {
      const row = rows.get(pid);
      if (row?.started === started) add(row);
    }
    const claude = this.claudeIn(rows);
    if (claude) {
      if (!this.claude.gone()) this.seenAt = began;
      for (const child of children.get(claude.pid) ?? []) add(child);
    }

    for (const group of this.groups) {
      if (members.has(group)) continue;
      this.groups.delete(group);
      this.asked.delete('group ' + String(group));
    }
    // A member that is new counts only with proof: in this same read, one of ours is in the group.
    for (let before = -1; before < ours.size;) {
      before = ours.size;
      for (const pid of ours) if (rows.get(pid)?.pgid === pid && pid !== bridge.pgid && this.mayBeGroup(pid)) this.groups.add(pid);
      for (const group of this.groups) {
        const all = members.get(group) ?? [];
        if (all.some(row => ours.has(row.pid))) for (const row of all) add(row);
      }
    }
    this.known.clear();
    for (const pid of ours) this.known.set(pid, rows.get(pid)?.started ?? '');
    return true;
  }

  /** The row of this Claude Code itself, and not of a program that got its number later. */
  private claudeIn(rows: Processes) {
    if (this.former) return this.former.claude.row(rows);
    const row = rows.get(this.claude.pid);
    if (row?.ppid !== process.pid) return undefined;
    if (this.claudeStarted === undefined && !this.claude.gone()) this.claudeStarted = row.started;
    return row.started === this.claudeStarted ? row : undefined;
  }

  /** The next `stop` begins with the request to end, also for those that already got one. */
  askAgain() {
    this.asked.clear();
    this.claudeAsked = undefined;
  }

  /**
   * Asks to end, and after programGraceMs makes it end. `read`: the one that was just noted, or undefined when there was
   * none. Claude Code ends its own commands, so they get this only when it is gone, or when the Bridge itself ends.
   */
  stop(read: ProcessesRead | undefined) {
    const now = performance.now();
    const user = process.getuid?.();
    // One that this Bridge did not start may be gone without a word: never a signal on what an earlier read showed.
    const there = !this.former || (read !== undefined && this.claudeIn(read.rows)?.uid === user);
    if (!this.claude.gone() && (this.direct || this.last) && there) {
      if (this.claudeAsked === undefined) {
        this.claudeAsked = now;
        this.claude.kill('SIGTERM');
      } else if (now - this.claudeAsked >= programGraceMs) this.claude.kill('SIGKILL');
    }
    if (!read || (!this.claude.gone() && !this.last)) return;
    const { rows } = read;
    const inGroup = new Set<number>();
    for (const group of this.groups) {
      const all = [...rows.values()].filter(row => row.pgid === group);
      if (!all.some(row => this.known.has(row.pid)) || all.some(row => row.uid !== user)) continue;
      for (const row of all) inGroup.add(row.pid);
      this.ask('group ' + String(group), -group, now);
    }
    for (const [pid, started] of this.known) {
      if (!inGroup.has(pid) && rows.get(pid)?.uid === user) this.ask(String(pid) + ' ' + started, pid, now);
    }
  }

  private ask(name: string, target: number, now: number) {
    const first = this.asked.get(name);
    if (first === undefined) {
      this.asked.set(name, now);
      this.send(target, 'SIGTERM');
    } else if (now - first >= programGraceMs) this.send(target, 'SIGKILL');
  }
}
