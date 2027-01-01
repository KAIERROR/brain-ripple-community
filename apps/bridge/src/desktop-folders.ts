import { desktopCommands, folderAdd, folderPick } from '@brain-ripple/contracts/desktop';
import type { desktopError } from '@brain-ripple/contracts/desktop';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import { z } from 'zod';

import type { CommandMoment } from './desktop-channel.ts';
import type { FolderUse, Using } from './folder-use.ts';
import { checkFolder, FolderFailure, outerWider, type FolderChange, type FolderHooks, type FolderLog, type FolderPlaces, type FolderStore, type StoredFolder } from './folders.ts';

export const folderCommandNames = ['folders_list', 'folders_saved', 'folder_check', 'folder_add', 'folder_update', 'folder_revoke', 'folder_log'] as const;
export type FolderCommand = (typeof folderCommandNames)[number];
export type DesktopErrorCode = z.infer<typeof desktopError>;
export type FolderCommandResult = { ok: true; output: unknown } | { ok: false; error: DesktopErrorCode };

export interface FolderCommandDeps {
  store: FolderStore;
  log: FolderLog;
  places?: FolderPlaces | undefined;
  /** The local_key of `store`, with `use`: who has which folder now. */
  key?: string | undefined;
  use?: FolderUse | undefined;
  moment?: CommandMoment | undefined;
  /** False: the person may not use local work any more. Asked for what gives a folder, right before it is saved. */
  allowed?: (() => boolean) | undefined;
}

/** The change is saved. A task that it is about, or a program that the task left behind, may still use the folder. */
class StillStopping extends Error {
  readonly notNoted: boolean;
  constructor(notNoted: boolean) {
    super();
    this.notNoted = notNoted;
  }
}

/** Runs a change of the list, then waits for the tasks that `use` names. Gives their ids, or throws when time is up. */
async function changed<T extends object>({ use, key = '', moment }: FolderCommandDeps, confirm: boolean, change: (hooks: FolderHooks) => Promise<T>) {
  const readAt = moment?.readAt ?? performance.now();
  const told: { using?: Using } = {};
  const hooks = use?.hooks(key, confirm, using => { told.using = using; });
  const result = await change({ ...hooks, saved: saved => { hooks?.saved?.(saved); moment?.saved?.(); } });
  const tasks = [...new Set([...told.using ?? []].map(held => held.taskId))];
  if (use && told.using && !await use.ended(told.using, readAt)) throw new StillStopping('not_noted' in result);
  return { result, tasks };
}

/** Revoked before, and a task still has it: nothing is left to save. */
const again = (id: string, saved: FolderChange['saved']): FolderChange =>
  ({ targets: [], ids: [id], all: false, saved, narrower: false, revoked: true, read_only: false, staff_only: false });

/** folder_check: the path the native picker returned. Same output as the contract's folder_pick. */
const folderCheck = z.strictObject({ path: z.string().min(1).max(4096) });

const isCommand = (name: string): name is FolderCommand => (folderCommandNames as readonly string[]).includes(name);

/** Whether this may only begin when it is known which tasks still have folders: the list says so, and a folder that can
 *  be written in must not be given while an earlier task may still be told to stop. Taking away never waits. */
export async function waitsForUse(command: string, input: unknown, load: () => Promise<StoredFolder[]>): Promise<boolean> {
  if (command === 'folders_list') return true;
  if (command === 'folder_add') return folderAdd.safeParse(input).data?.access === 'read_write';
  if (command !== 'folder_update') return false;
  const { data } = desktopCommands.folder_update.input.safeParse(input);
  const now = data && (await load().catch(() => [])).find(folder => folder.id === data.id);
  if (!now || (data.access ?? now.access) !== 'read_write') return false;
  return now.access === 'read' || (now.agents === 'staff' && data.agents === 'staff_and_personal')
    || (data.max_data_level !== undefined && dataLevelRank[data.max_data_level] > dataLevelRank[now.max_data_level]);
}

async function listed({ store, use, key = '' }: FolderCommandDeps) {
  const stopping = await use?.stillStopping(key, await store.load());
  // The list last: what was taken away while `stopping` was asked is not shown as authorized.
  const items = await store.list();
  return { items, ...(stopping?.length && { stopping }), ...use?.withdrawn() };
}

async function run(command: FolderCommand, input: unknown, deps: FolderCommandDeps): Promise<unknown> {
  switch (command) {
    case 'folders_list':
      desktopCommands.folders_list.input.parse(input ?? {});
      return listed(deps);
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
    case 'folder_add': {
      const { result } = await changed(deps, true, hooks => deps.store.add(folderAdd.parse(input), { ...hooks, allowed: deps.allowed }));
      const inUse = deps.use?.widerInUse(result) === true;
      return { ...result, ...((inUse || outerWider(await deps.store.load(), result)) && { outer_wider: inUse ? 'in_use' : 'unused' }) };
    }
    case 'folder_update': {
      const { confirm = false, ...settings } = desktopCommands.folder_update.input.parse(input);
      return (await changed(deps, confirm, hooks => deps.store.update(settings, { ...hooks, allowed: deps.allowed }))).result;
    }
    case 'folder_revoke': {
      const asked = desktopCommands.folder_revoke.input.parse(input);
      const { result, tasks } = await changed(deps, asked.confirm, async hooks => {
        const saved = await deps.store.load();
        if (asked.id === undefined || saved.some(folder => folder.id === asked.id) || !deps.use?.remembers(deps.key ?? '', asked.id)) {
          return deps.store.revoke(asked, hooks);
        }
        const change = again(asked.id, saved);
        await hooks.check?.(change);
        hooks.saved?.(change);
        return { revoked: 0 };
      });
      return { ...result, stopped_task_ids: tasks };
    }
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
    if (problem instanceof StillStopping) return { ok: false, error: problem.notNoted ? 'still_stopping_not_noted' : 'still_stopping' };
    if (problem instanceof z.ZodError) return { ok: false, error: 'invalid' };
    const code = (problem as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: 'no_permission' };
    throw problem;
  }
  // The answer must match the contract the page parses; a mismatch is our bug, not the person's input.
  const shape = command === 'folder_check' ? folderPick : desktopCommands[command].output;
  return { ok: true, output: shape.parse(output) };
}

