import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { kbApiPaths, kbImportPreview, kbImportPreviewApply, kbImportPreviewCreate, kbImportSetting, kbImportStale, kbSpaceList,
  kbSpaceRecord, kbSpaceUpdate } from '@brain-ripple/contracts/kb';
import type { KbImportPreview, KbSpace } from '@brain-ripple/contracts/kb';
import { orgUnitList, orgUnitRoutes } from '@brain-ripple/contracts/org-units';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { z } from 'zod';

import { ApiFailure, request } from './api.ts';

export type { KbImportPreview, KbSpace };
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

/** Its own sentence: the shared one speaks of posting. */
export const previewTooOften = '預覽太頻繁了，請等一分鐘再試。設定還沒有套用。';
/** The first setting of a waiting folder: a preview of who would read it, then applying that preview. */
export const importMessages = { ...setupMessages, 429: previewTooOften };
const importMessagesFor = (input: { kind: KbSpaceInput['kind'] }) => input.kind === 'unit' ? { ...projectSetupMessages, 429: previewTooOften } : importMessages;

export interface KbImportApi {
  /** Who would newly read the folder with this setting, and what the server wants confirmed. Nothing is set yet. */
  preview(sourceId: string, folder: string, input: KbSpaceInput): Promise<KbImportPreview>;
  /** Sets the folder as previewed. `confirmed`: the ids of the server's items, nothing else. */
  apply(sourceId: string, preview: KbImportPreview, confirmed: readonly string[]): Promise<KbSpace[]>;
}

export const httpKbImportApi: KbImportApi = {
  async preview(sourceId, folder, input) {
    const body = kbImportPreviewCreate.parse({ folders: [{ folder, setting: kbImportSetting.parse(input) }] });
    return kbImportPreview.parse(await request(kbApiPaths.importPreviews(encodeURIComponent(sourceId)), body, 'POST',
      importMessagesFor(input)));
  },
  async apply(sourceId, preview, confirmed) {
    const [first] = preview.folders;
    const body = kbImportPreviewApply.parse({ preview_version: preview.preview_version, confirmed });
    return kbSpaceList.parse(await request(kbApiPaths.importPreviewApply(encodeURIComponent(sourceId), preview.preview_id), body,
      'POST', first ? importMessagesFor(first.setting) : importMessages)).items;
  },
};

/** The folder holds something above what the person it goes to may read. Not what, nor how much: the server does not say. */
export const isAboveOwner = (problem: unknown) => problem instanceof ApiFailure && problem.code === 'ABOVE_OWNER_LEVEL';

export const setupErrorText = (problem: unknown) =>
  problem instanceof ApiFailure ? problem.message : '設定沒有存，請稍後再試。';

/** Why a preview could not be made or applied, for the reader. Nothing they chose is cleared. */
export const importRefusalTexts = {
  stale: '設定沒有套用：預覽之後成員、文件或分享有了變動。請重新預覽，看過再確認。',
  tierChanged: '設定沒有套用：你的權限在預覽之後變了，這份預覽不能再用。請重新整理再看。',
  expired: '設定沒有套用：這份預覽已經超過 24 小時。請重新預覽，看過再確認。',
  unconfirmed: '設定沒有套用：還有項目沒有確認。請重新預覽，看過每一項再套用。',
  notAwaiting: '設定沒有套用：這個資料夾已經不在等設定了，可能剛剛有人設好。請重新整理再看。',
  tooOften: previewTooOften,
  unavailable: '現在算不出誰會讀到（可能是權限還在同步），設定還沒有套用。請稍後再試。',
};

/** The server refused only while Computer Use may still be on: the preview is as good as before, and can be applied after the wait. */
export const waitsForComputerUse = (problem: unknown) => problem instanceof ApiFailure && problem.message === computerUseRunningText;

/** `again`: a new preview may go through, so the page offers one. */
export function previewRefusal(problem: unknown): { error: string; again: boolean } {
  if (problem instanceof ApiFailure) {
    if (problem.code === 'PREVIEW_STALE') {
      return kbImportStale.safeParse(problem.body).data?.reason === 'tier_changed'
        ? { error: importRefusalTexts.tierChanged, again: false } : { error: importRefusalTexts.stale, again: true };
    }
    if (problem.code === 'PREVIEW_EXPIRED') return { error: importRefusalTexts.expired, again: true };
    if (problem.code === 'UNCONFIRMED') return { error: importRefusalTexts.unconfirmed, again: true };
    if (problem.code === 'NOT_AWAITING') return { error: importRefusalTexts.notAwaiting, again: false };
    if (problem.status === 429) return { error: importRefusalTexts.tooOften, again: true };
    if (problem.status === 503) return { error: importRefusalTexts.unavailable, again: true };
  }
  return { error: problem instanceof Error && problem.message === setupMessages[409] ? problem.message : setupErrorText(problem), again: false };
}

