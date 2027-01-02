import { z } from 'zod';

import { kbMaxFileBytes } from './kb.ts';

/** The one Google scope this connector asks for, never more. */
export const driveScope = 'https://www.googleapis.com/auth/drive.readonly';

/** Google Drive file id (letters, digits, - and _). */
export const DriveFileId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
export type DriveFileId = z.infer<typeof DriveFileId>;

// ---- Settings (session) ---------------------------------------------------
export const driveApiPaths = {
  status: '/api/drive', // GET → driveStatus
  link: '/api/drive/link', // POST driveLinkRequest → 200 driveLinkStart (open url in the browser)
  // DELETE → 204; 200 driveUnlinked when it is deleted here but Google did not confirm
} as const;
export const driveStatus = z.object({
  /** Google sign-in is configured on this server (false: the link button is disabled). */
  available: z.boolean(),
  /** The person has granted drive.readonly and a token is stored. */
  linked: z.boolean(),
  /** This server does not use Google Drive (DRIVE_ENABLED): nothing is linked or read, and a link that is still stored can be ended. */
  disabled: z.literal(true).optional(),
});
export type DriveStatus = z.infer<typeof driveStatus>;
export const driveLinkRequest = z.strictObject({
  /** Web route to return to after Google. Anything but a same-site path falls back to the settings page. */
  return_to: z.string().max(300).optional(),
});
export const driveDefaultReturn = '/#/settings';
export function driveReturnPath(value: string | undefined) {
  return value !== undefined && /^\/(?![/\\])[A-Za-z0-9/_#?=&.-]{0,200}$/.test(value) ? value : driveDefaultReturn;
}
export const driveLinkStart = z.object({ url: z.url() });
/** Unlinked here, but Google did not confirm the end of the grant: the person can end it at googleAccessPage. */
export const driveUnlinked = z.object({ google_confirmed: z.literal(false) });
/** Google's own page to take an app's access away. */
export const googleAccessPage = 'https://myaccount.google.com/permissions';

// ---- Runner tools (Bridge token; status codes as in bridge.ts) -------------
export const driveQaBridgePaths = {
  search: (taskId: string) => `/api/bridge/tasks/${taskId}/drive/search`, // POST driveSearchRequest → 200 driveSearchResult
  read: (taskId: string, fileId: string) => `/api/bridge/tasks/${taskId}/drive/files/${fileId}`, // POST {} → 200 driveReadResult
} as const;
export const driveSearchRequest = z.strictObject({
  query: z.string().trim().min(1).max(100),
  limit: z.int().min(1).max(20).default(8),
});
export const driveFile = z.object({
  id: DriveFileId,
  name: z.string().max(500),
  mime_type: z.string().max(200),
  web_view_link: z.url().max(2000).nullable(),
  modified_time: z.string().max(40).nullable(),
});
export type DriveFile = z.infer<typeof driveFile>;
export const driveUnavailableReason = z.enum([
  'channel', 'not_linked', 'tier', 'unsupported', 'too_large', 'not_found', 'rate_limited', 'drive_error', 'folder_too_deep',
  'folder_unknown',
]);
export type DriveUnavailableReason = z.infer<typeof driveUnavailableReason>;
export const driveUnavailable = z.object({
  status: z.literal('unavailable'), reason: driveUnavailableReason, message: z.string().max(200),
});
export const driveMessages: Record<DriveUnavailableReason, string> = {
  channel: '頻道裡不能用 Drive，請改私訊 Agent。',
  not_linked: '需要先在設定頁連結 Google Drive。',
  tier: '你的身分不能讀取機密資料，Drive 的內容一律視為機密，所以不能使用 Drive。',
  unsupported: '這個檔案格式不支援。只能讀 Google 文件、簡報、試算表，Word、Excel、PowerPoint、PDF，純文字和 Markdown。',
  too_large: '檔案太大，無法讀取。',
  not_found: '找不到這個檔案，或你的 Google 帳號沒有權限開啟。',
  rate_limited: 'Google Drive 目前請求太多，請過一兩分鐘再試。這次先用已經查到的資料回答。',
  drive_error: 'Google Drive 暫時無法使用。這次先用已經查到的資料回答。',
  folder_too_deep: '資料夾層數太深，無法確認是否在排除範圍，所以不讀這個檔案。',
  folder_unknown: '看不到這個檔案的來源資料夾。因為有資料夾排除規則，無法確認它是否在排除範圍，所以不讀這個檔案。',
};
/** Said while the server does not use Google Drive. It goes out with a reason from the list above, because a Bridge refuses a reason it does not know. */
export const driveOffMessage = '此環境未啟用 Google Drive。';
export const driveSearchResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), items: driveFile.array().max(20) }),
  driveUnavailable,
]);
export type DriveSearchResult = z.infer<typeof driveSearchResult>;
export const driveReadResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), file: driveFile, text: z.string().max(kbMaxFileBytes) }),
  driveUnavailable,
]);
export type DriveReadResult = z.infer<typeof driveReadResult>;

/** Citation token for a Drive file; the web app renders it as an external link that opens the file in Drive. */
export const driveCite = (file: { id: string; name: string }) =>
  `[[drive:${file.id}|${file.name.replace(/[\]|\n\r]/g, ' ').trim().slice(0, 200) || file.id}]]`;
