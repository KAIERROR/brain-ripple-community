import { kbApiPaths, kbSpaceList, kbSpaceRecord, kbSpaceUpdate } from '@brain-ripple/contracts/kb';
import type { KbSpace } from '@brain-ripple/contracts/kb';
import { orgUnitList, orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import type { z } from 'zod';

import { ApiFailure, request } from './api.ts';

export type { KbSpace };
export type KbSpaceInput = z.output<typeof kbSpaceUpdate>;
/** A channel, project or member to pick: only what the list shows. */
export interface Choice { id: string; name: string }

export const setupMessages = {
  400: '設定沒有存：請確認空間種類、對象和等級都選了。',
  403: '設定沒有存：你不能這樣改這個資料夾。可能是疑似個人的資料夾（只能設成名稱對到的那位成員的個人空間，其他設定只有管理員可以），或它已經是別人的個人空間。',
  404: '設定沒有存：找不到這個資料夾，或選的對象已經不在了。請重新整理後再試。',
  409: '設定沒有存：剛剛有人改過這個資料夾。請重新整理後再試。',
  422: '設定沒有存：知識空間只能綁專案，不能綁部門。',
};

export interface KbSetupApi {
  /** Folder names and facts only, never document titles. */
  spaces(sourceId: string): Promise<KbSpace[]>;
  setSpace(sourceId: string, folder: string, input: KbSpaceInput): Promise<KbSpace>;
  /** Projects still open (a knowledge space is never bound to a department). */
  projects(): Promise<Choice[]>;
}

export const httpKbSetupApi: KbSetupApi = {
  async spaces(sourceId) {
    return kbSpaceList.parse(await request(kbApiPaths.sourceSpaces(encodeURIComponent(sourceId)))).items;
  },
  async setSpace(sourceId, folder, input) {
    return kbSpaceRecord.parse(await request(kbApiPaths.sourceSpace(encodeURIComponent(sourceId), folder),
      kbSpaceUpdate.parse(input), 'PUT', setupMessages));
  },
  async projects() {
    return orgUnitList.parse(await request(orgUnitRoutes.list)).items
      .filter(unit => unit.kind === 'project' && !unit.archived).map(unit => ({ id: unit.id, name: unit.name }));
  },
};

export const setupErrorText = (problem: unknown) =>
  problem instanceof ApiFailure ? problem.message : '設定沒有存，請稍後再試。';
