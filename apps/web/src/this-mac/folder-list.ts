// The folders of this Mac are read twice at the same time. folders_saved gives the rows at once, so each folder can be
// taken back. folders_list looks at every folder first, and that can take long or fail while a disk does not answer.
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';

import type { DesktopApi } from './desktop-api.ts';

export type Folder = DesktopOutput<'folders_list'>['items'][number];
export interface FolderList {
  /** Undefined until they are read. */
  folders?: Folder[];
  /** The rows are here, their statuses cannot be had. */
  noStatus?: boolean;
  /** Why there are no rows. */
  problem?: unknown;
}

/** `show` gets the newest list. read() starts again: an answer that was asked for before it is not shown any more. */
export function folderReader(desktop: DesktopApi, show: (list: FolderList) => void) {
  let round = 0;
  return {
    read() {
      const mine = ++round;
      const tell = (list: FolderList) => { if (mine === round) show(list); };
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
      desktop.call('folders_list', {}).then(({ items }) => {
        looked = 'here';
        tell({ folders: items });
      }, (problem: unknown) => {
        looked = 'failed';
        if (saved) showSaved(saved);
        else if (savedFailed) tell({ problem });
      });
    },
    stop() { round += 1; },
  };
}
