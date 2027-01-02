// A folder is given to the agent only while no server of the user's own runs: one that goes on could load a file later
// that the agent has changed by then, and nothing checks that. A server says that it starts before its check reads which
// folders are given, and a folder is given at one moment, so one of the two always sees the other.

/** `group`: its process group, once it was started. */
interface Going { group: number | undefined }
const going = new Set<Going>();
let given = 0;

/** Only when the system says that nothing of it is left. One that was told to end and did not still runs. */
function isGone({ group }: Going) {
  if (group === undefined) return false;
  try {
    process.kill(-group, 0);
    return false;
  } catch (problem) {
    return (problem as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Call it before the check of a server's start. */
export function serverStarts() {
  const one: Going = { group: undefined };
  going.add(one);
  return {
    /** Undefined: there is no process. */
    started: (group: number | undefined) => { one.group = group; },
    /** Counts only when nothing of the server is left, or it never started. Else it is looked at again before a folder is given. */
    ended: () => { if (one.group === undefined || isGone(one)) going.delete(one); },
  };
}
export type StartLock = ReturnType<typeof serverStarts>;

/** Right before a folder is given to write, with no waiting in between. False: a server starts, runs or has not surely
 *  ended, so the folder must not be given. */
export function mayGive() {
  for (const one of going) if (isGone(one)) going.delete(one);
  if (going.size > 0) return false;
  given += 1;
  return true;
}

/** Says later whether no folder was given since now. */
export function noneGivenSince() {
  const before = given;
  return () => given === before;
}
