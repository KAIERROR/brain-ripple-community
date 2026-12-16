import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { attachmentRetentionDefaultDays } from '@brain-ripple/contracts/attachments';
import { dmFileKeepDays, dmFilesExpiredLabel } from '@brain-ripple/contracts/chat';

import { AttachmentRetentionView, httpAttachmentRetention, retentionUnavailable } from './attachment-retention.tsx';
import { httpChatApi } from './chat-api.ts';
import { FilesExpiredNote } from './conversation.tsx';
import { createMockChat } from './mock-chat.ts';

afterEach(() => { vi.unstubAllGlobals(); });

test('a DM message whose files were deleted for retention says so; none deleted says nothing', () => {
  expect(renderToStaticMarkup(<FilesExpiredNote count={2} />)).toBe(`<p class="files-expired" role="note">${dmFilesExpiredLabel}</p>`);
  expect(renderToStaticMarkup(<FilesExpiredNote count={0} />)).toBe('');
  expect(renderToStaticMarkup(<FilesExpiredNote count={undefined} />)).toBe('');
});

test('the settings page shows the server\'s days for Agent DM files, the fixed days for people\'s DMs, and unsent hours', () => {
  const html = renderToStaticMarkup(<AttachmentRetentionView retention={{ sent_days: 30, unsent_hours: 24 }} />);
  expect(html).toContain('附檔保存期限');
  expect(html).toContain('Agent 私訊附檔：工作結束後 30 天刪除。');
  expect(html).toContain(`人與人私訊附檔：送出後 ${String(dmFileKeepDays)} 天刪除。`);
  expect(html).toContain('還沒送出的附檔：上傳後 24 小時刪除。');
  expect(renderToStaticMarkup(<AttachmentRetentionView retention="failed" />)).toContain(retentionUnavailable);
  expect(renderToStaticMarkup(<AttachmentRetentionView retention={undefined} />)).not.toContain('<li>');
});

test('the real API reads GET /api/attachment-retention and refuses a shape outside the contract', async () => {
  const calls: string[] = [];
  let body: unknown = { sent_days: 90, unsent_hours: 24 };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    calls.push(url);
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }));
  expect(httpChatApi.attachmentRetention).toBe(httpAttachmentRetention);
  await expect(httpAttachmentRetention()).resolves.toEqual({ sent_days: 90, unsent_hours: 24 });
  expect(calls).toEqual(['/api/attachment-retention']);
  body = { sent_days: 0, unsent_hours: 24 };
  await expect(httpAttachmentRetention()).rejects.toThrow();
});

test('FAKE DATA: the mock DM has a message whose file expired, and the mock settings show the defaults', async () => {
  const api = createMockChat({ id: 'usr_me', name: '我' });
  const [dm] = await api.dms();
  if (!dm || !api.attachmentRetention) throw new Error('mock has a DM and retention');
  const page = await api.dmMessages(dm.id, {});
  expect(page.items.filter(item => item.files_expired > 0).map(item => item.body)).toEqual(['去年的合約（假資料）。']);
  await expect(api.attachmentRetention()).resolves.toEqual({ sent_days: attachmentRetentionDefaultDays, unsent_hours: 24 });
});
