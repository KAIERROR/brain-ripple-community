// The folders of this Mac are read twice at the same time. folders_saved gives the rows at once, so each folder can be
// taken back. folders_list looks at every folder first, and that can take long or fail while a disk does not answer.
import type { DesktopOutput, LocalWorkWithdrawn } from '@brain-ripple/contracts/desktop';

import type { DesktopApi } from './desktop-api.ts';
import type { Stopping } from './folder-words.ts';

export type Folder = DesktopOutput<'folders_list'>['items'][number];
export interface FolderList {
  /** Undefined until they are read. */
  folders?: Folder[];
  /** The rows are here, their statuses cannot be had. */
  noStatus?: boolean;
  /** Why there are no rows. */
  problem?: unknown;
}

/** `show` gets the newest list, and with an answer of folders_list also the folders that a task may still be using, and
 *  what became of the work of a person who may not use this Mac.
 *  read() starts again: an answer that was asked for before it is not shown any more. */
export function folderReader(desktop: DesktopApi, show: (list: FolderList, stopping?: Stopping[], right?: LocalWorkWithdrawn) => void) {
  let round = 0;
  /** The round of a read() that folders_list has not answered. */
  let reading = 0;
  return {
    /** `then` gets those folders too, or undefined when they cannot be had. */
    read(then?: (stopping: Stopping[] | undefined) => void) {
      const mine = ++round;
      reading = mine;
      const listed = (stopping?: Stopping[]) => {
        if (reading === mine) reading = 0;
        then?.(stopping);
      };
      const tell: typeof show = (...now) => { if (mine === round) show(...now); };
      let saved: Folder[] | undefined;
      let savedFailed = false;
      let looked: 'waiting' | 'here' | 'failed' = 'waiting';
      const showSaved = (folders: Folder[]) => {
        if (looked === 'failed') tell({ folders: folders.map(folder => ({ ...folder, status: 'unreadable' })), noStatus: folders.length > 0 });
        else tell({ folders });
      };
      desktop.call('folders_saved', {}).then(({ items }) => {
        saved = items;
        if (looked !== 'here') showSaved(items);
      }, (problem: unknown) => {
        savedFailed = true;
        if (looked === 'failed') tell({ problem });
      });
      desktop.call('folders_list', {}).then(({ items, stopping = [], ...right }) => {
        looked = 'here';
        tell({ folders: items }, stopping, right);
        listed(stopping);
      }, (problem: unknown) => {
        looked = 'failed';
        if (saved) showSaved(saved);
        else if (savedFailed) tell({ problem });
        listed();
      });
    },
    /** Only asks again what is known of the folders: one that fails, or that a read() is ahead of, changes nothing. */
    look() {
      if (reading !== 0) return;
      const mine = ++round;
      desktop.call('folders_list', {}).then(({ items, stopping = [], ...right }) => {
        if (mine === round) show({ folders: items }, stopping, right);
      }, () => undefined);
    },
    stop() { round += 1; },
  };
}
