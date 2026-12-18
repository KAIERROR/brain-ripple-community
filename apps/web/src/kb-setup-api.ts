import { kbApiPaths, kbSpaceList, kbSpaceRecord, kbSpaceUpdate } from '@brain-ripple/contracts/kb';
import type { KbSpace } from '@brain-ripple/contracts/kb';
import { orgUnitList, orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { z } from 'zod';

import { ApiFailure, request } from './api.ts';

export type { KbSpace };
type WithoutFolder<T> = T extends unknown ? Omit<T, 'folder'> : never;
/** What the form picks; setSpace adds the folder. */
export type KbSpaceInput = WithoutFolder<z.output<typeof kbSpaceUpdate>>;
/** A channel, project or member to pick: only what the list shows. */
export interface Choice { id: string; name: string }
/** A project, with its own level: a folder bound to it cannot be set above that. `taken`: it already has its one folder. */
export interface ProjectChoice extends Choice { level: DataLevel; taken: boolean }

export const setupMessages = {
  400: '設定沒有存：請確認空間種類、對象和等級都選了。',
  403: '設定沒有存：你不能這樣改這個資料夾。可能是疑似個人的資料夾（只能設成名稱對到的那位成員的個人空間，其他設定只有主要管理員可以），或它已經是別人的個人空間。',
  404: '設定沒有存：找不到這個資料夾，或選的對象已經不在了。請重新整理後再試。',
  409: '設定沒有存：剛剛有人改過這個資料夾。請重新整理後再試。',
  422: '設定沒有存：知識空間只能綁專案，不能綁部門。',
};
/** For a project the server also answers 409 when the level is above the project's, or it already has a folder (both can
 *  change while the form is open). */
export const projectSetupMessages = {
  ...setupMessages,
  409: '設定沒有存：可能是這個專案已經有知識資料夾、選的等級高於專案的等級，或剛剛有人改過這個資料夾。請重新整理後，改選別的專案或低一點的等級。',
};

export interface KbSetupApi {
  /** Folder names and facts only, never document titles. */
  spaces(sourceId: string): Promise<KbSpace[]>;
  setSpace(sourceId: string, folder: string, input: KbSpaceInput): Promise<KbSpace>;
  /** Projects still open (a knowledge space is never bound to a department). */
  projects(): Promise<ProjectChoice[]>;
}

export const httpKbSetupApi: KbSetupApi = {
  async spaces(sourceId) {
    return kbSpaceList.parse(await request(kbApiPaths.sourceSpaces(encodeURIComponent(sourceId)))).items;
  },
  async setSpace(sourceId, folder, input) {
    return kbSpaceRecord.parse(await request(kbApiPaths.sourceSpaces(encodeURIComponent(sourceId)),
      kbSpaceUpdate.parse({ ...input, folder }), 'PUT', input.kind === 'unit' ? projectSetupMessages : setupMessages));
  },
  async projects() {
    return orgUnitList.parse(await request(orgUnitRoutes.list)).items
      .flatMap(unit => unit.kind === 'project' && !unit.archived ? [{
        id: unit.id, name: unit.name, level: unit.data_level, taken: unit.space_id !== null,
      }] : []);
  },
};

/** The folder holds something above what the person it goes to may read. Not what, nor how much: the server does not say. */
export const isAboveOwner = (problem: unknown) => problem instanceof ApiFailure && problem.code === 'ABOVE_OWNER_LEVEL';

export const setupErrorText = (problem: unknown) =>
  problem instanceof ApiFailure ? problem.message : '設定沒有存，請稍後再試。';
