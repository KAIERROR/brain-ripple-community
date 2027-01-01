// A run's commands can write to the folders it was started with until it ends, also to one that a person has taken back
// in the meantime.
const held = new Set<readonly string[]>();
let started = 0;

/** Call it before a run starts anything, and what it gives when the run has ended. */
export function holdFolders(folders: readonly string[]) {
  const own = [...folders];
  held.add(own);
  if (own.length > 0) started += 1;
  return () => { held.delete(own); };
}
export const foldersInUse = (): readonly string[] => [...held].flat();
/** Says later whether no run that can write went on at any time since now. */
export function noRunSince() {
  const before = started;
  const quiet = foldersInUse().length === 0;
  return () => quiet && started === before;
}

/** For all of a run, also when it tries one engine after another: what it holds is let go when it ends, however that is. */
export async function whileHolding<T>(run: (hold: (folders: readonly string[]) => void) => Promise<T>): Promise<T> {
  const releases: (() => void)[] = [];
  try {
    return await run(folders => { releases.push(holdFolders(folders)); });
  } finally {
    for (const release of releases) release();
  }
}

