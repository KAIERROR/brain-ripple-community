import { afterEach, expect, test, vi } from 'vitest';
import { channelArchivedMessage } from '@brain-ripple/contracts/chat';

import { httpChannelFiles } from './channel-files.ts';
import { httpChatApi } from './chat-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

test('posting, uploading and editing in an archived channel say that it is archived', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(
    { error: { code: 'CHANNEL_ARCHIVED', message: channelArchivedMessage, retryable: false } }, { status: 409 }))));
  const refused = { status: 409, code: 'CHANNEL_ARCHIVED', message: channelArchivedMessage };
  await expect(httpChannelFiles.upload('chn_1', new File(['abc'], 'a.txt', { type: 'text/plain' }))).rejects.toMatchObject(refused);
  await expect(httpChannelFiles.send('chn_1', '一般', '', ['att_1'])).rejects.toMatchObject(refused);
  await expect(httpChatApi.sendMessage('chn_1', '一般', '早安')).rejects.toMatchObject(refused);
  await expect(httpChatApi.editMessage('msg_1', '早安')).rejects.toMatchObject(refused);
});
