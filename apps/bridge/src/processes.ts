// What runs on this computer, as /bin/ps tells it. The only place that starts it. The commands of the programs are never
// asked for: their arguments may be private.
import { execPath } from './exec.ts';

export const processesBin = '/bin/ps';
export const processesTimeoutMs = 1000;

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  /** To the second, as text; '' when it cannot be read. Compared together with the number of the program: a number is
   *  used again later. */
  started: string;
}
export type Processes = ReadonlyMap<number, ProcessRow>;

export interface ProcessesRead {
  rows: Processes;
  /** False when a line or a start time could not be read. A program may then be missing from `rows` although it runs, or
   *  be taken for another one. */
  whole: boolean;
}
export type ReadProcesses = () => Promise<ProcessesRead>;

/** It took longer than processesTimeoutMs and was stopped. */
export class ProcessesTooSlow extends Error {}

// One -o for each column: macOS takes the rest of a list after an empty heading as the heading.
const columns = ['pid', 'ppid', 'pgid', 'uid', 'lstart'].flatMap(name => ['-o', name + '=']);
const line = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s(.*)$/;
const startTime = /^(?=.*\b\d{2}:\d{2}:\d{2}\b)(?=.*\b\d{4}\b)/;

export function parseProcesses(text: string): ProcessesRead {
  const rows = new Map<number, ProcessRow>();
  let whole = true;
  for (const each of text.split('\n')) {
    if (each.trim() === '') continue;
    const [found, pid, ppid, pgid, uid, started = ''] = line.exec(each) ?? [];
    if (found === undefined) {
      whole = false;
      continue;
    }
    const since = startTime.test(started) ? started.trim().replace(/\s+/g, ' ') : '';
    // Without it, nobody can tell this program from another one that gets its number later.
    if (since === '') whole = false;
    rows.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), started: since });
  }
  return { rows, whole };
}

/** `bin` is for tests only, which hand over a program of their own. Nothing from outside can change it. */
export async function readProcesses(bin = processesBin): Promise<ProcessesRead> {
  try {
    const { stdout } = await execPath(bin, ['-A', ...columns], {
      // The same words and the same clock every time: a start time is only compared, never shown.
      env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: processesTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
    });
    return parseProcesses(stdout);
  } catch (problem) {
    if ((problem as { killed?: unknown }).killed === true) throw new ProcessesTooSlow('ps took too long');
    // Not its own words, and no `cause`: they are not needed, and nobody may log them.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('ps failed');
  }
}
