import { desktopCommands, folderAdd, folderPick } from '@brain-ripple/contracts/desktop';
import type { desktopError } from '@brain-ripple/contracts/desktop';
import { z } from 'zod';

import { checkFolder, FolderFailure, type FolderLog, type FolderPlaces, type FolderStore } from './folders.ts';

export const folderCommandNames = ['folders_list', 'folders_saved', 'folder_check', 'folder_add', 'folder_update', 'folder_revoke', 'folder_log'] as const;
export type FolderCommand = (typeof folderCommandNames)[number];
export type DesktopErrorCode = z.infer<typeof desktopError>;
export type FolderCommandResult = { ok: true; output: unknown } | { ok: false; error: DesktopErrorCode };

export interface FolderCommandDeps {
  store: FolderStore;
  log: FolderLog;
  places?: FolderPlaces | undefined;
  running?: ((folderIds: readonly string[]) => readonly string[]) | undefined;
}

/** folder_check: the path the native picker returned. Same output as the contract's folder_pick. */
const folderCheck = z.strictObject({ path: z.string().min(1).max(4096) });

const isCommand = (name: string): name is FolderCommand => (folderCommandNames as readonly string[]).includes(name);

async function run(command: FolderCommand, input: unknown, deps: FolderCommandDeps): Promise<unknown> {
  switch (command) {
    case 'folders_list':
      desktopCommands.folders_list.input.parse(input ?? {});
      return { items: await deps.store.list() };
    case 'folders_saved':
      desktopCommands.folders_saved.input.parse(input ?? {});
      return { items: await deps.store.saved() };
    case 'folder_check': {
      const { path } = folderCheck.parse(input);
      const checked = await checkFolder(path, deps.places);
      // A folder already on the list is refused here too, so the page can say so before the person picks settings.
      const refusal = checked.refusal
        ?? ((await deps.store.load()).some(folder => folder.path === checked.real) ? 'already_added' as const : null);
      return folderPick.parse({ picked: { path: checked.real, synced_cloud: checked.synced_cloud, refusal } });
    }
    case 'folder_add':
      return deps.store.add(folderAdd.parse(input));
    case 'folder_update':
      return deps.store.update(desktopCommands.folder_update.input.parse(input));
    case 'folder_revoke':
      return deps.store.revoke(desktopCommands.folder_revoke.input.parse(input), deps.running);
    case 'folder_log':
      return deps.log.read(desktopCommands.folder_log.input.parse(input ?? {}));
  }
}

/** One folder command from the App. Unknown command or bad input → invalid; refusals keep their contract code. */
export async function folderCommand(command: string, input: unknown, deps: FolderCommandDeps): Promise<FolderCommandResult> {
  if (!isCommand(command)) return { ok: false, error: 'invalid' };
  let output: unknown;
  try {
    output = await run(command, input, deps);
  } catch (problem) {
    if (problem instanceof FolderFailure) return { ok: false, error: problem.code };
    if (problem instanceof z.ZodError) return { ok: false, error: 'invalid' };
    const code = (problem as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: 'no_permission' };
    throw problem;
  }
  // The answer must match the contract the page parses; a mismatch is our bug, not the person's input.
  const shape = command === 'folder_check' ? folderPick : desktopCommands[command].output;
  return { ok: true, output: shape.parse(output) };
}
