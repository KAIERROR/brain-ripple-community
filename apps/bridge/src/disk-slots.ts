// A read of a disk that went away can stay open for minutes, and nothing can end it. Each one holds one of the four
// threads that Node has for files, and with all four gone the Bridge cannot even save a small file. So the reads here
// wait in line: one at a time for each disk, two at most for all disks that can be pulled out or lose their network.
import { sameName } from './launch-paths.ts';
import { CannotWalk, realDisk, type Disk } from './path-walk.ts';

const mostExternal = 2;
const local = '';

/** The disk of a path without links. Every folder in /Volumes is one, and all the rest is the Mac's own. */
const diskOf = (path: string) => /^\/volumes\/([^/]+)/.exec(sameName(path))?.[1] ?? local;

interface Waiting { disk: string; start: () => void; giveUp: () => void }

/** Runs `work`, which reads at `path`, when it is its turn. Throws CannotWalk when `until` ends first, or when the disk
 *  is stuck: a read on it was given up and has not come back. What comes back later is dropped. */
export type InTurn = <T>(path: string, until: AbortSignal, work: () => Promise<T>) => Promise<T>;

export function diskSlots(): InTurn {
  const reading = new Map<string, { stuck: boolean }>();
  let waiting: Waiting[] = [];
  const externals = () => [...reading].filter(([disk]) => disk !== local).map(([, state]) => state);

  const isStuck = (disk: string) => {
    const own = reading.get(disk);
    if (own) return own.stuck;
    return disk !== local && externals().filter(({ stuck }) => stuck).length >= mostExternal;
  };
  const isFree = (disk: string) => !reading.has(disk) && (disk === local || externals().length < mostExternal);
  /** Starts what can start now, first come, first served. What waits for a stuck disk does not wait any longer. */
  const goOn = () => {
    const line = waiting;
    waiting = [];
    for (const one of line) {
      if (isStuck(one.disk)) one.giveUp();
      else if (isFree(one.disk)) one.start();
      else waiting.push(one);
    }
  };

  return (path, until, work) => new Promise((resolve, reject) => {
    const disk = diskOf(path);
    const state = { stuck: false };
    const giveUp = () => {
      until.removeEventListener('abort', timeIsUp);
      reject(new CannotWalk('a disk does not answer'));
    };
    const start = () => {
      reading.set(disk, state);
      void work().then(resolve, reject).finally(() => {
        until.removeEventListener('abort', timeIsUp);
        reading.delete(disk);
        goOn();
      });
    };
    const one = { disk, start, giveUp };
    function timeIsUp() {
      if (reading.get(disk) === state) state.stuck = true;
      waiting = waiting.filter(other => other !== one);
      giveUp();
      goOn();
    }
    if (until.aborted) {
      giveUp();
      return;
    }
    until.addEventListener('abort', timeIsUp, { once: true });
    waiting.push(one);
    goOn();
  });
}

const inTurn = diskSlots();
/** The disk, with every read in turn. `until` is asked at each read for the time limit that holds then. */
export const diskInTime = (until: () => AbortSignal, disk: Disk = realDisk): Disk => ({
  lstat: path => inTurn(path, until(), () => disk.lstat(path)),
  readlink: path => inTurn(path, until(), () => disk.readlink(path)),
  head: path => inTurn(path, until(), () => disk.head(path)),
  mayRun: path => inTurn(path, until(), () => disk.mayRun(path)),
});
