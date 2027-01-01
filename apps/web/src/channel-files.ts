import {
  channelArchivedMessage, channelFilePaths, dmFileRefusalMessage, dmFileUpload, messageCreate, messageRecord,
} from '@brain-ripple/contracts/chat';
import type { DmFileUpload, Message } from '@brain-ripple/contracts/chat';

import { request, uploadFailure } from './api.ts';

export interface ChannelFilesApi {
  /** One file for this channel: ready, or rejected with the reason (not stored). Someone who cannot post → 404. */
  upload(channelId: string, file: File): Promise<DmFileUpload>;
  /** Drops your own uploaded file that was not sent. */
  discard(channelId: string, fileId: string): Promise<void>;
  /** A message may be files only (body ''), never empty. A file that is not yours, not ready or sent → 400. */
  send(channelId: string, topic: string, body: string, fileIds: readonly string[], key?: string): Promise<Message>;
  /** Download address (readers of the channel; removed from a private channel → 404). */
  fileUrl(channelId: string, fileId: string): string;
}

const id = (value: string) => encodeURIComponent(value);
const channelFileMessages = {
  400: dmFileRefusalMessage, 404: '找不到這個對話，或你沒有權限。', 413: '檔案超過單檔上限。', 429: '發太快了，請稍等幾秒。',
};

export const httpChannelFiles: ChannelFilesApi = {
  async upload(channelId, file) {
    const form = new FormData();
    form.set('file', file);
    const response = await fetch(channelFilePaths.files(id(channelId)), { method: 'POST', body: form, credentials: 'include' });
    if (!response.ok) throw await uploadFailure(response, { ...channelFileMessages, 409: channelArchivedMessage });
    return dmFileUpload.parse(await response.json());
  },
  async discard(channelId, fileId) {
    await request(channelFilePaths.file(id(channelId), id(fileId)), undefined, 'DELETE', channelFileMessages);
  },
  async send(channelId, topic, body, fileIds, key) {
    return messageRecord.parse(await request(`/api/channels/${id(channelId)}/messages`,
      messageCreate.parse({ topic, body, file_ids: [...fileIds], client_key: key }), 'POST', channelFileMessages, [409]));
  },
  fileUrl: (channelId, fileId) => channelFilePaths.file(id(channelId), id(fileId)),
};
