import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { channelFilePaths, dmFileRefusalMessage } from '@brain-ripple/contracts/chat';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { httpChannelFiles } from './channel-files.ts';
import { Composer, FilesAudience } from './conversation.tsx';
import { createMockChat } from './mock-chat.ts';

afterEach(() => { vi.unstubAllGlobals(); });

async function setup() {
  const api = createMockChat({ id: 'usr_me', name: '我（假資料）' });
  const files = api.channelFiles;
  if (!files) throw new Error('mock has channelFiles');
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  const events: ServerEvent[] = [];
  api.connect({ onEvent: event => { events.push(event); }, onResync: vi.fn(), onStatus: vi.fn(), onUnauthorized: vi.fn() });
  return { api, files, channel, events };
}

test('fake chat: upload, refuse a type, send files only once, discard only unsent files', async () => {
  const { api, files, channel, events } = await setup();
  const note = await files.upload(channel.id, new File(['會議紀錄（假資料）'], 'notes.md', { type: 'text/markdown' }));
  const svg = await files.upload(channel.id, new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' }));
  const loose = await files.upload(channel.id, new File(['草稿'], 'draft.txt', { type: 'text/plain' }));
  expect(note).toMatchObject({ status: 'ready', name: 'notes.md', mime_type: 'text/markdown' });
  expect(svg).toMatchObject({ status: 'rejected', rejection: 'type' });
  if (note.status !== 'ready' || loose.status !== 'ready') throw new Error('not ready');

  const message = await files.send(channel.id, '附檔', '', [note.id]);
  expect(message.body).toBe('');
  expect(message.files).toEqual([{ id: note.id, name: 'notes.md', mime_type: 'text/markdown', size: note.size }]);
  expect(events).toContainEqual({ type: 'message.created', message });
  expect((await api.messages(channel.id, { topic: '附檔' })).items.at(-1)?.files).toHaveLength(1);
  await expect(files.send(channel.id, '附檔', 'again', [note.id])).rejects.toThrow(dmFileRefusalMessage);
  await expect(files.send(channel.id, '附檔', '   ', [])).rejects.toMatchObject({ status: 400 });
  await expect(files.discard(channel.id, note.id)).rejects.toMatchObject({ status: 404 });
  await files.discard(channel.id, loose.id);
  await expect(files.discard(channel.id, loose.id)).rejects.toMatchObject({ status: 404 });
  // A plain text message still has no files.
  expect((await api.sendMessage(channel.id, '附檔', '只有文字')).files).toEqual([]);
});

test('a file uploaded to one channel cannot be sent in another', async () => {
  const { api, files, channel } = await setup();
  const other = (await api.channels()).find(item => item.id !== channel.id && item.my_role);
  if (!other) throw new Error('mock has a second channel');
  const note = await files.upload(channel.id, new File(['假資料'], 'a.txt', { type: 'text/plain' }));
  if (note.status !== 'ready') throw new Error('not ready');
  await expect(files.send(other.id, '一般', '', [note.id])).rejects.toThrow(dmFileRefusalMessage);
});

test('the channel composer offers files only when the API supports them; the real API does', async () => {
  const props = { kind: 'channel' as const, draftKey: 'channel:test', members: [], defaultTopic: '一般', onSend: vi.fn() };
  expect(renderToStaticMarkup(<Composer {...props} />)).not.toContain('附加檔案');
  const html = renderToStaticMarkup(<Composer {...props} files={{ seenBy: 'public', upload: vi.fn(), discard: vi.fn() }} />);
  expect(html).toContain('aria-label="附加檔案"');
  const { httpChatApi } = await import('./chat-api.ts');
  expect(httpChatApi.channelFiles).toBe(httpChannelFiles);
});

test('before files are sent, the composer says who will see them; refused files are not sent, so nothing is said', () => {
  const said = (seenBy: 'public' | 'private' | 'group' | 'other', ...status: ('uploading' | 'ready' | 'rejected')[]) =>
    renderToStaticMarkup(<FilesAudience seenBy={seenBy} files={status.map(item => ({ status: item }))} />);
  for (const [seenBy, sentence] of [
    ['public', '送出後，看得到這個公開頻道的人都看得到這些檔案，包括還沒加入的同事。'],
    ['private', '送出後，頻道裡的人都看得到這些檔案。'],
    ['group', '送出後，群組裡的人都看得到這些檔案。'],
    ['other', '送出後，對方看得到這些檔案。'],
  ] as const) {
    expect(said(seenBy, 'uploading', 'rejected')).toContain(sentence);
    expect(said(seenBy, 'ready', 'rejected')).toContain(sentence);
    expect(said(seenBy)).toBe('');
    expect(said(seenBy, 'rejected')).toBe('');
  }
});

test('httpChannelFiles calls the contract paths', async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    if (init.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
    const message = {
      id: 'msg_1', channel_id: 'chn_1', topic: '一般', body: '', author_id: 'usr_me', mentions: [],
      created_at: '2026-12-11T00:00:00.000Z', edited_at: null, kind: 'user', via_agent_id: null,
      files: [{ id: 'att_1', name: 'a.txt', mime_type: 'text/plain', size: 3 }],
    };
    const upload = { id: 'att_1', name: 'a.txt', mime_type: 'text/plain', size: 3, status: 'ready' };
    return Promise.resolve(Response.json(url.endsWith('/files') ? upload : message, { status: 201 }));
  }));
  expect(await httpChannelFiles.upload('chn_1', new File(['abc'], 'a.txt', { type: 'text/plain' }))).toMatchObject({ status: 'ready' });
  const sent = await httpChannelFiles.send('chn_1', '一般', '', ['att_1']);
  expect(sent.files).toHaveLength(1);
  await httpChannelFiles.discard('chn_1', 'att_2');
  expect(calls.map(call => [call.method, call.url])).toEqual([
    ['POST', channelFilePaths.files('chn_1')],
    ['POST', '/api/channels/chn_1/messages'],
    ['DELETE', channelFilePaths.file('chn_1', 'att_2')],
  ]);
  expect(calls[0]?.body).toBeInstanceOf(FormData);
  expect(httpChannelFiles.fileUrl('chn_1', 'att_1')).toBe(channelFilePaths.file('chn_1', 'att_1'));
});
