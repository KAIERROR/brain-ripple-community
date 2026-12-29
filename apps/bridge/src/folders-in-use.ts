// A run's commands can write to the folders it was started with until it ends, also to one that a person has taken back
// in the meantime.
const held = new Set<readonly string[]>();

/** Call it before a run starts anything, and what it gives when the run has ended. */
export function holdFolders(folders: readonly string[]) {
  const own = [...folders];
  held.add(own);
  return () => { held.delete(own); };
}
export const foldersInUse = (): readonly string[] => [...held].flat();

