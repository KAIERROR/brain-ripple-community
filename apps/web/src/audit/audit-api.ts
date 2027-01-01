// The client of the audit records. Shapes and paths come from @brain-ripple/contracts/audit-records; the server alone
// decides who may read them and what a page holds.
import { auditRecordApiPaths, auditRecordPage, auditRecordView } from '@brain-ripple/contracts/audit-records';
import type { AuditRecordQuery } from '@brain-ripple/contracts/audit-records';
import { z } from 'zod';

import { ApiFailure, request } from '../api.ts';

/** As in the contract, except that a kind or a detail this screen does not know yet stays readable. */
const readablePage = auditRecordPage.extend({
  items: auditRecordView.extend({
    object: z.object({ kind: z.string(), id: z.string() }).nullable(),
    details: z.record(z.string(), z.unknown()),
  }).array().max(100),
});
export type AuditPageOfRecords = z.infer<typeof readablePage>;
export type AuditRecord = AuditPageOfRecords['items'][number];
export type AuditSearch = Partial<AuditRecordQuery>;

export interface AuditRecordsApi {
  /** Newest first. The next page needs the same search with the `cursor` of the page before. `signal` gives the read up. */
  list(search: AuditSearch, signal?: AbortSignal): Promise<AuditPageOfRecords>;
}

const words: Readonly<Record<number, string>> = {
  400: '這組條件查不了，請改一下篩選條件。',
  401: '登入已經失效，請重新登入。',
  403: '你現在不能看稽核紀錄。只有工作區的主要管理員可以看。',
  503: '現在查不了，或查太久。請縮小時間範圍再試一次。',
};

/** The address of a search. A list becomes a repeated name: `action=a.b&action=c.d`. */
export function auditAddress(search: AuditSearch): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(search)) {
    for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) query.append(name, String(one));
  }
  const text = query.toString();
  return auditRecordApiPaths.list + (text && '?' + text);
}

export const parseAuditPage = (value: unknown): AuditPageOfRecords => readablePage.parse(value);

export const httpAuditRecordsApi: AuditRecordsApi = {
  async list(search, signal) { return parseAuditPage(await request(auditAddress(search), undefined, 'GET', words, [], signal)); },
};

/** What to show for a failed read. */
export const auditProblem = (error: unknown): string =>
  error instanceof ApiFailure && (error.status === 429 || error.status in words) ? error.message : '讀不到稽核紀錄，請再試一次。';

/** After these answers the screen keeps no records, not even those that it has listed already. */
export const clearsRecords = (error: unknown): boolean =>
  error instanceof ApiFailure && [401, 403, 503].includes(error.status);

