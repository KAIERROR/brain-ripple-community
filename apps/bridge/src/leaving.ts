// What happens on this computer when the service says that the person is no longer a member of the workspace.
import type { FolderUse } from './folder-use.ts';

export interface LeavingDeps {
  use: FolderUse;
  /** Of the folder commands (memberGate). */
  commands: { leave: () => Promise<void> };
  extensions?: { stop: () => Promise<unknown>; forget: (key: string, forget: () => Promise<void>) => Promise<void> } | undefined;
  /** Deletes what this key has here. */
  forget: (key: string) => Promise<void>;
}

export async function leaveWorkspace(key: string, { use, commands, extensions, forget }: LeavingDeps) {
  // What stays when a task was not seen to end; then its files go with the rest, with nothing in between.
  const forgetFiles = () => {
    use.leaving(key);
    return forget(key);
  };
  // A command that already started may still write in the folder: it ends first, then everything is deleted.
  // A server that is being turned on is closed first: it would hold the command for up to 15 seconds.
  await Promise.all([extensions?.stop(), commands.leave()]);
  await (extensions ? extensions.forget(key, forgetFiles) : forgetFiles());
}

/** Whether a task of this key may start here. `now`: the key from the latest heartbeat. */
export function mayRunHere(key: string, now: string | null | undefined, left: boolean) {
  // Before the first heartbeat nobody knows the key: the service has just given the task, so it runs.
  return !left && (now === undefined || now === key);
}
