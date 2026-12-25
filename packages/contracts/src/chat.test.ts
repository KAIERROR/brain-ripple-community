import { expect, test } from 'vitest';
import { chatApiError, dmMessageListQuery, extractMentions, mentionToken, messageListQuery } from './chat.ts';
import { ChannelId, DmMessageId } from './ids.ts';
import { clientEvent, serverEvent } from './realtime.ts';

test('extracts unique mention ids from message bodies', () => {
  const body = `請 ${mentionToken({ id: 'usr_alice', name: 'Alice' })} 和 @[Bob](usr_bob) 看一下，@[Alice](usr_alice)`;
  expect(extractMentions(body)).toEqual(['usr_alice', 'usr_bob']);
  expect(extractMentions('@[x](wi_123) 不是提及')).toEqual([]);
  expect(mentionToken({ id: 'usr_x', name: 'a]b\nc' })).toBe('@[abc](usr_x)');
});

test('validates chat ids and exclusive cursors', () => {
  expect(ChannelId.safeParse('chn_general').success).toBe(true);
  expect(DmMessageId.safeParse('msg_123').success).toBe(false);
  expect(messageListQuery.safeParse({ before: 'msg_aaaa', after: 'msg_bbbb' }).success).toBe(false);
  expect(messageListQuery.parse({ limit: '20' }).limit).toBe(20);
});

test('a DM is read by named messages alone: 1 to 20 DM message ids, never with a cursor', () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => 'dmm_' + String(index).padStart(4, '0'));
  expect(dmMessageListQuery.parse({ ids: ids(20).join(',') }).ids).toEqual(ids(20));
  expect(dmMessageListQuery.parse({}).ids).toBeUndefined();
  for (const refused of [ids(21).join(','), '', 'dmm_0000,', 'msg_0000', 'dmm_0000,msg_0000']) {
    expect(dmMessageListQuery.safeParse({ ids: refused }).success, refused).toBe(false);
  }
  expect(dmMessageListQuery.safeParse({ ids: 'dmm_0000', before: 'dmm_0001' }).success).toBe(false);
  expect(dmMessageListQuery.safeParse({ ids: 'dmm_0000', after: 'dmm_0001' }).success).toBe(false);
  expect(dmMessageListQuery.safeParse({ before: 'dmm_0000', after: 'dmm_0001' }).success).toBe(false);
});

test('realtime clients may only send pong', () => {
  expect(clientEvent.safeParse({ type: 'pong' }).success).toBe(true);
  expect(clientEvent.safeParse({ type: 'subscribe', channel_id: 'chn_x' }).success).toBe(false);
  expect(serverEvent.safeParse({ type: 'ping' }).success).toBe(true);
});

test('mark-read accepts an optional topic', async () => {
  const { markRead } = await import('./chat.ts');
  expect(markRead.parse({ last_read_message_id: 'msg_abcd', topic: 'S2 驗收' }).topic).toBe('S2 驗收');
  expect(markRead.parse({ last_read_message_id: 'dmm_abcd' }).topic).toBeUndefined();
  expect(markRead.safeParse({ last_read_message_id: 'msg_abcd', topic: '' }).success).toBe(false);
});

const sent = {
  id: 'dmm_1', dm_id: 'dm_1', body: '午餐吃什麼', author_id: 'usr_a', created_at: '2026-12-06T04:00:00Z', edited_at: null,
};
const file = { id: 'att_1', name: '菜單.png', mime_type: 'image/png', size: 2048 };

test('a DM message may be files only, but not empty, at most 5 distinct files', async () => {
  const { dmMessageCreate, dmMessageEdit } = await import('./chat.ts');
  expect(dmMessageCreate.parse({ body: 'hi' })).toEqual({ body: 'hi', file_ids: [], refs: [] });
  expect(dmMessageCreate.parse({ file_ids: ['att_1'] })).toEqual({ body: '', file_ids: ['att_1'], refs: [] });
  expect(dmMessageCreate.safeParse({ body: '  ' }).success).toBe(false);
  expect(dmMessageCreate.safeParse({ body: 'x', file_ids: ['att_1', 'att_1'] }).success).toBe(false);
  expect(dmMessageCreate.safeParse({ body: 'x', file_ids: ['att_1', 'att_2', 'att_3', 'att_4', 'att_5', 'att_6'] }).success).toBe(false);
  expect(dmMessageCreate.safeParse({ body: 'x', attachment_ids: ['att_1'] }).success).toBe(false);
  // Empty edits are checked by the server (allowed only when the message has files).
  expect(dmMessageEdit.parse({ body: ' ' })).toEqual({ body: '' });
});

test('DM message records: older payloads still parse; a tombstone carries no text and no files', async () => {
  const { dmMessageRecord } = await import('./chat.ts');
  expect(dmMessageRecord.parse(sent)).toMatchObject({ deleted_at: null, deleted_by: null, files: [] });
  expect(dmMessageRecord.parse({ ...sent, files: [file] }).files).toHaveLength(1);
  const tombstone = { ...sent, body: '', deleted_at: '2026-12-06T05:00:00Z', deleted_by: 'author' };
  expect(dmMessageRecord.safeParse(tombstone).success).toBe(true);
  expect(dmMessageRecord.safeParse({ ...tombstone, deleted_by: 'admin' }).success).toBe(true);
  expect(dmMessageRecord.safeParse({ ...tombstone, body: '午餐吃什麼' }).success).toBe(false);
  expect(dmMessageRecord.safeParse({ ...tombstone, files: [file] }).success).toBe(false);
  expect(dmMessageRecord.safeParse({ ...tombstone, deleted_by: null }).success).toBe(false);
  expect(dmMessageRecord.safeParse({ ...sent, files: [{ ...file, mime_type: 'image/svg+xml' }] }).success).toBe(false);
  expect(dmMessageRecord.safeParse({ ...sent, files: [{ ...file, name: '../x.png' }] }).success).toBe(false);
});

test('file uploads are ready (detected type) or rejected with a reason', async () => {
  const { dmFileUpload } = await import('./chat.ts');
  expect(dmFileUpload.parse({ ...file, status: 'ready' }).status).toBe('ready');
  expect(dmFileUpload.parse({ status: 'rejected', name: 'a.svg', mime_type: 'image/svg+xml', size: 10, rejection: 'type' }).status)
    .toBe('rejected');
  expect(dmFileUpload.safeParse({ ...file, status: 'ready', size: 0 }).success).toBe(false);
  expect(dmFileUpload.safeParse({ status: 'rejected', name: 'a', mime_type: 'x', size: 1, rejection: 'data_level' }).success).toBe(false);
});

test('realtime carries DM edits and deletions as whole messages', () => {
  expect(serverEvent.parse({ type: 'dm_message.edited', message: { ...sent, edited_at: '2026-12-06T04:10:00Z' } }).type)
    .toBe('dm_message.edited');
  const tombstone = { ...sent, body: '', deleted_at: '2026-12-06T05:00:00Z', deleted_by: 'author' };
  expect(serverEvent.parse({ type: 'dm_message.deleted', message: tombstone }).type).toBe('dm_message.deleted');
  expect(serverEvent.safeParse({ type: 'dm_message.deleted', message: { ...tombstone, body: '午餐吃什麼' } }).success).toBe(false);
  expect(serverEvent.safeParse({ type: 'dm_message.deleted', message: sent }).success).toBe(false);
});

test('an export whose documents changed is refused by a code of its own', () => {
  const changed = { error: { code: 'EXPORT_CHANGED', message: '文件有變動，請從第 1 份重新下載', retryable: false } };
  expect(chatApiError.parse(changed)).toEqual(changed);
});

test('an invitation refused for channel levels names them by a fixed code and an id list', () => {
  const refused = { error: { code: 'INVITATION_CHANNEL_LEVEL', message: '有頻道的等級高過受邀者的身分，請拿掉後再邀請；對方加入後，請主要管理員用例外加入這個頻道。',
    retryable: false, channel_ids: ['chn_secret'] } };
  expect(chatApiError.parse(refused).error.channel_ids).toEqual(['chn_secret']);
  // Every other error keeps the plain envelope; channel_ids is optional and bounded like the invitation's own list.
  expect(chatApiError.safeParse({ error: { code: 'BAD_REQUEST', message: 'x', retryable: false } }).success).toBe(true);
  expect(chatApiError.safeParse({ error: { ...refused.error, channel_ids: Array.from({ length: 51 }, (_, i) => 'chn_' + String(i)) } })
    .success).toBe(false);
  expect(chatApiError.safeParse({ error: { ...refused.error, code: 'invitation_channel_level' } }).success).toBe(false);
});

test('a channel message may be files only, but not empty, at most 5 distinct files', async () => {
  const { messageCreate } = await import('./chat.ts');
  expect(messageCreate.parse({ topic: '一般', body: '看附檔' })).toEqual({ topic: '一般', body: '看附檔', file_ids: [], refs: [] });
  expect(messageCreate.parse({ topic: '一般', file_ids: ['att_a'] })).toEqual({ topic: '一般', body: '', file_ids: ['att_a'], refs: [] });
  expect(messageCreate.safeParse({ topic: '一般', body: '   ' }).success).toBe(false);
  expect(messageCreate.safeParse({ topic: '一般', body: 'x', file_ids: ['att_a', 'att_a'] }).success).toBe(false);
  expect(messageCreate.safeParse({ topic: '一般', body: 'x', file_ids: ['att_1', 'att_2', 'att_3', 'att_4', 'att_5', 'att_6'] }).success).toBe(false);
  expect(messageCreate.safeParse({ topic: '一般', body: 'x', file_ids: ['dmf_1'] }).success).toBe(false);
  const both = { topic: '一般', body: '看這個', file_ids: ['att_a'], refs: [{ type: 'work', id: 'wi_1' }] };
  expect(messageCreate.parse(both)).toEqual(both);
});

test('channel message records: older payloads get no files; a tombstone carries none', async () => {
  const { messageRecord, messageFilesOnly, messageFilesForAgent, channelFilePaths } = await import('./chat.ts');
  const base = { id: 'msg_1', channel_id: 'chn_1', topic: '一般', body: 'hi', author_id: 'usr_a', mentions: [],
    created_at: '2026-12-07T00:00:00Z', edited_at: null };
  expect(messageRecord.parse(base).files).toEqual([]);
  const file = { id: 'att_a', name: 'a.png', mime_type: 'image/png', size: 10 };
  expect(messageRecord.parse({ ...base, body: '', files: [file] }).files).toEqual([file]);
  const tombstone = { ...base, body: '', deleted_at: '2026-12-07T01:00:00Z', deleted_by: 'admin' };
  expect(messageRecord.safeParse(tombstone).success).toBe(true);
  expect(messageRecord.safeParse({ ...tombstone, files: [file] }).success).toBe(false);
  const ref = { visible: true, type: 'work', id: 'wi_1', title: '假資料', status: 'open' };
  expect(messageRecord.parse({ ...base, refs: [ref] }).refs).toEqual([ref]);
  expect(messageRecord.safeParse({ ...tombstone, refs: [ref] }).success).toBe(false);
  expect(messageFilesOnly(2)).toBe('傳送了 2 個附檔');
  expect(messageFilesForAgent(1)).toBe('附檔 1 個（沒有交給 Agent）');
  expect(channelFilePaths.file('chn_1', 'att_a')).toBe('/api/channels/chn_1/files/att_a');
});
