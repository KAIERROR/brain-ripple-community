import {
  kbApiPaths, kbDocDetail, kbDocSaved, kbRevision, kbRevisionList, kbSearchResult, kbShareConflict,
  kbShareLevelSuggestion, kbShareSpaceList, kbShareToCompanyResult, kbSourceList, kbSyncRun, kbSyncRunList, kbTree,
} from '@brain-ripple/contracts/kb';
import type {
  KbDocDetail, KbDocSummary, KbRevision, KbRevisionSummary, KbShareSpaceList, KbSource,
} from '@brain-ripple/contracts/kb';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { z } from 'zod';

import { ApiFailure, request } from './api.ts';

export type KbTree = z.infer<typeof kbTree>;
export type KbSearchResult = z.infer<typeof kbSearchResult>;
export type KbSyncRun = z.infer<typeof kbSyncRun>;
export type KbDocSaved = z.infer<typeof kbDocSaved>;
export type KbShareSuggestion = z.infer<typeof kbShareLevelSuggestion>;
export type KbShareResult = z.infer<typeof kbShareToCompanyResult>;
export type KbShareSpace = KbShareSpaceList['items'][number];
export type { DataLevel, KbDocDetail, KbDocSummary, KbRevision, KbRevisionSummary, KbSource };

export const kbUnavailableText = '暫時無法確認權限，所以先不列出文件。請稍後再試。';

const messages = {
  404: '找不到這份文件，或你沒有權限閱讀。',
  409: '這個來源正在同步，等它結束再試。',
  503: kbUnavailableText,
};
const shareMessages = { ...messages, 403: '不能分享到這個空間或這個等級。請換一個空間或等級。' };

export class ShareConflict extends Error {
  constructor(readonly revision: number, readonly modifiedAt: string) {
    super('公司那份在你上次分享後有人改過。');
    this.name = 'ShareConflict';
  }
}

export interface KbApi {
  tree(): Promise<KbTree>;
  doc(docId: string): Promise<KbDocDetail>;
  search(q: string): Promise<KbSearchResult>;
  /** null: the caller does not manage knowledge sources (core tier only); the panel is not shown. */
  sources(): Promise<KbSource[] | null>;
  runs(sourceId: string): Promise<KbSyncRun[]>;
  syncNow(sourceId: string): Promise<KbSyncRun>;
  revisions(docId: string): Promise<KbRevisionSummary[]>;
  revision(docId: string, rev: number): Promise<KbRevision>;
  restore(docId: string, rev: number, baseRev: number): Promise<KbDocSaved>;
  shareSpaces(docId: string): Promise<KbShareSpace[]>;
  suggestShareLevel(docId: string): Promise<KbShareSuggestion>;
  /** replaceRevision: 「仍要分享」, replace the copy although somebody edited it, only that version of it.
   *  Throws ShareConflict when the copy was edited since it was last shared (nothing was written). */
  shareToCompany(docId: string, spaceId: string, level: DataLevel, replaceRevision?: number): Promise<KbShareResult>;
}

const editMessages = {
  ...messages,
  403: '你可以閱讀這份文件，但不能修改。',
  409: '這份文件剛有人存了新版本，請重新載入後再試。',
};

const id = (value: string) => encodeURIComponent(value);

/** A refusal for lack of room comes in the server's words (kbLimitMessages). */
const worded = [422] as const;

export const httpKbApi: KbApi = {
  async tree() { return kbTree.parse(await request(kbApiPaths.tree, undefined, 'GET', messages)); },
  async doc(docId) { return kbDocDetail.parse(await request(kbApiPaths.doc(id(docId)), undefined, 'GET', messages)); },
  async search(q) {
    const query = new URLSearchParams({ q: q.trim().slice(0, 100), limit: '20' });
    return kbSearchResult.parse(await request(kbApiPaths.search + '?' + query.toString(), undefined, 'GET', messages));
  },
  async sources() {
    try {
      return kbSourceList.parse(await request(kbApiPaths.sources)).items;
    } catch (problem) {
      if (problem instanceof ApiFailure && problem.status === 403) return null;
      throw problem;
    }
  },
  async runs(sourceId) { return kbSyncRunList.parse(await request(kbApiPaths.sourceRuns(id(sourceId)))).items; },
  async syncNow(sourceId) {
    return kbSyncRun.parse(await request(kbApiPaths.sourceSync(id(sourceId)), {}, 'POST', messages));
  },
  async revisions(docId) {
    return kbRevisionList.parse(await request(kbApiPaths.docRevisions(id(docId)), undefined, 'GET', messages)).items;
  },
  async revision(docId, rev) {
    return kbRevision.parse(await request(kbApiPaths.docRevision(id(docId), rev), undefined, 'GET', messages));
  },
  async restore(docId, rev, baseRev) {
    return kbDocSaved.parse(await request(kbApiPaths.docRestore(id(docId)), { rev, base_rev: baseRev }, 'POST', editMessages, worded));
  },
  async shareSpaces(docId) {
    return kbShareSpaceList.parse(await request(kbApiPaths.shareSpaces(id(docId)), undefined, 'GET', messages)).items;
  },
  async suggestShareLevel(docId) {
    return kbShareLevelSuggestion.parse(await request(kbApiPaths.shareSuggestLevel(id(docId)), {}, 'POST', messages));
  },
  async shareToCompany(docId, spaceId, level, replaceRevision) {
    try {
      return kbShareToCompanyResult.parse(await request(kbApiPaths.shareToCompany(id(docId)), {
        space_id: spaceId, data_level: level,
        ...(replaceRevision !== undefined && { expected_revision: replaceRevision, force: true }),
      }, 'POST', shareMessages, worded));
    } catch (problem) {
      const conflict = problem instanceof ApiFailure && problem.status === 409
        ? kbShareConflict.safeParse(problem.body) : undefined;
      if (conflict?.success) throw new ShareConflict(conflict.data.copy.revision, conflict.data.copy.modified_at);
      throw problem;
    }
  },
};

export const levelNames = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' } as const;
export const spaceName = (folder: string) => folder === '' ? '共用' : folder;
