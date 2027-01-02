import { attachmentMaxBytes } from '@brain-ripple/contracts/attachments';
import {
  dmDeletedLabels, dmFileRefusalMessage, dmFileUpload, dmMessageCreate, dmMessageEdit, dmMessageRecord, dmPeerLeftMessage,
  dmPersonMaxFiles, dmPersonPaths,
} from '@brain-ripple/contracts/chat';
import type { DmFile, DmFileUpload, DmMessage } from '@brain-ripple/contracts/chat';
import { attachmentRejectionMessages } from '@brain-ripple/contracts/dm';

import { request, uploadFailure } from './api.ts';

export interface DmChangesApi {
  /** Author only, no time limit (the other person → 403; a deleted message → 409). */
  edit(messageId: string, body: string): Promise<DmMessage>;
  /** Author only; returns the tombstone and its files are deleted. Deleting again returns the same tombstone. */
  remove(messageId: string): Promise<DmMessage>;
  /** One file for this DM: ready, or rejected with the reason (not stored). */
  upload(dmId: string, file: File): Promise<DmFileUpload>;
  /** Drops an uploaded file that was not sent. */
  discard(dmId: string, fileId: string): Promise<void>;
  /** A message may be files only (body ''), never empty. */
  send(dmId: string, body: string, fileIds: readonly string[], key?: string): Promise<DmMessage>;
  /** Download address (attachment headers, nosniff, sandbox; both people only). */
  fileUrl(dmId: string, fileId: string): string;
}

const id = (value: string) => encodeURIComponent(value);
const dmMessages = {
  400: dmFileRefusalMessage, 403: '只能改或刪自己的訊息。', 404: '找不到這則訊息，或你沒有權限。',
  409: '這則訊息已刪除，不能再編輯。', 413: '檔案超過單檔上限。', 429: '發太快了，請稍等幾秒。',
};
const dmWriteMessages = { ...dmMessages, 409: dmPeerLeftMessage };

export const httpDmChanges: DmChangesApi = {
  async edit(messageId, body) {
    return dmMessageRecord.parse(await request(dmPersonPaths.message(id(messageId)), dmMessageEdit.parse({ body }), 'PATCH', dmMessages));
  },
  async remove(messageId) {
    return dmMessageRecord.parse(await request(dmPersonPaths.message(id(messageId)), undefined, 'DELETE', dmMessages));
  },
  async upload(dmId, file) {
    const form = new FormData();
    form.set('file', file);
    const response = await fetch(dmPersonPaths.files(id(dmId)), { method: 'POST', body: form, credentials: 'include' });
    if (!response.ok) throw await uploadFailure(response, dmWriteMessages);
    return dmFileUpload.parse(await response.json());
  },
  async discard(dmId, fileId) {
    await request(dmPersonPaths.file(id(dmId), id(fileId)), undefined, 'DELETE', dmMessages);
  },
  async send(dmId, body, fileIds, key) {
    return dmMessageRecord.parse(await request(dmPersonPaths.messages(id(dmId)),
      dmMessageCreate.parse({ body, file_ids: [...fileIds], client_key: key }), 'POST', dmWriteMessages));
  },
  fileUrl: (dmId, fileId) => dmPersonPaths.file(id(dmId), id(fileId)),
};

export const dmDeleteQuestion = '刪除這則訊息？對方可能已經看過。刪除後對方看不到內容，附檔會一起刪除，不能復原。';
export const dmChangeLimit = '已經發出的通知和 Agent 回答不會跟著改。';
export const dmTooManyFiles = `一則訊息最多附 ${String(dmPersonMaxFiles)} 個檔案。`;

export const deletedLabel = (message: Pick<DmMessage, 'deleted_by'>) =>
  message.deleted_by === 'admin' ? dmDeletedLabels.admin : dmDeletedLabels.author;

const imageTypes = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const isImage = (file: Pick<DmFile, 'mime_type'>) => imageTypes.has(file.mime_type);

/** What the browser can check before uploading; the server checks the content type again. */
export function fileProblem(file: { size: number }): string | null {
  if (file.size === 0) return attachmentRejectionMessages.empty;
  if (file.size > attachmentMaxBytes) return attachmentRejectionMessages.too_large;
  return null;
}

export const rejectionText = (upload: Extract<DmFileUpload, { status: 'rejected' }>) => attachmentRejectionMessages[upload.rejection];

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const isDeleted = (line: { deleted_at?: string | null | undefined }) => Boolean(line.deleted_at);
