import { attachmentLimitMessages } from '@brain-ripple/contracts/attachments';
import { channelArchivedMessage, dmPeerLeftMessage, keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { kbLimitMessages } from '@brain-ripple/contracts/kb';
import type { ChatErrorCode } from '@brain-ripple/contracts/chat';
import type { MiddlewareHandler } from 'hono';

// One error envelope for Work Graph and chat routes (chat adds FORBIDDEN and RATE_LIMITED).
export const errors = {
  BAD_REQUEST: [400, '請確認請求欄位。'],
  UNAUTHORIZED: [401, '請先登入。'],
  FORBIDDEN: [403, '你沒有權限執行此操作。'],
  NOT_FOUND: [404, '找不到這筆記錄。'],
  CONFLICT: [409, '目前狀態或關聯無法接受此變更。'],
  PAYLOAD_TOO_LARGE: [413, '請求內容過大。'],
  RATE_LIMITED: [429, '發文太頻繁，請稍後再試。'],
  INTERNAL: [500, '服務暫時無法處理請求。'],
  UNAVAILABLE: [503, '服務暫時無法使用，請稍後再試。'],
  SUCCESSOR_CHANGED: [409, '接手的主要管理員已經換人，請重新確認後再離開。'],
  DM_PEER_LEFT: [409, dmPeerLeftMessage],
  CHANNEL_ARCHIVED: [409, channelArchivedMessage],
  guest_present: [409, '頻道有訪客，無法開啟 Agent 自動發言。'],
  NO_TARGET: [422, '你目前不能用這些 Agent，沒有派出。'],
  INVITATION_CHANNEL_LEVEL: [400, '有頻道的等級高過受邀者的身分，請拿掉後再邀請；對方加入後，請主要管理員用例外加入這個頻道。'],
  NAME_TAKEN: [409, '已有同名的部門。'],
  UNIT_ARCHIVED: [409, '這個部門或專案已封存，不能再加成員。'],
  LAST_LEAD: [409, '這是最後一位負責人，請先指定新的負責人。'],
  UNIT_NOT_PROJECT: [422, '知識空間只能綁專案，部門不設知識空間。'],
  UNIT_CHANNEL: [409, '部門或專案頻道的成員，請從部門或專案那邊管理。'],
  NOT_COMPANY_AGENT: [422, '只有公司 Agent 可以加入部門或專案。'],
  CARD_CHANGED: [409, '這項工作已經變了，請重新載入。'],
  TRANSFER_PENDING: [409, '這張卡已經有一個等待同意的轉交申請。'],
  TRANSFER_CAP: [409, '這張卡已經轉交 3 次，不能再轉交。'],
  HANDLED_BEFORE: [409, '這張卡經手過這個對象，不能再交回去。'],
  TARGET_CANNOT_READ: [422, '這個對象不能接這張卡。'],
  CARD_WORDS_LIMITED: [422, '這件工作用過只有部分人看得到的內容，也可能來自 Agent 的記憶，只能派給你自己的 Agent。要請別人做，請自己把交代內容傳給對方。'],
  REASON_REQUIRED: [422, '請寫下原因。'],
  RETURNED_BY_TARGET: [409, '這個對象退回過這張卡，請改派別人。'],
  NOT_ALLOWED_NOW: [409, '這張卡現在不能做這個動作。'],
  NOT_SUBMITTED: [409, '這張卡現在沒有在等驗收。'],
  LOCAL_CONTENT_CONFIRM: [409, '這張卡含你的本機內容，收回後會交回派工的人。請先確認再收回。'],
  TAKEOVER_NOT_ALLOWED: [409, '請交辦的人停止或等交辦的人。'],
  EXPORT_CHANGED: [409, '文件有變動，請從第 1 份重新下載'],
  ABOVE_OWNER_LEVEL: [409, '裡面有超過對方上限的內容。'],
  UPLOAD_LIMIT_MEMBER: [422, attachmentLimitMessages.UPLOAD_LIMIT_MEMBER],
  UPLOAD_LIMIT_WORKSPACE: [422, attachmentLimitMessages.UPLOAD_LIMIT_WORKSPACE],
  DOCUMENT_LIMIT_MEMBER: [422, kbLimitMessages.DOCUMENT_LIMIT_MEMBER],
  NOT_AWAITING: [409, '有資料夾已經不在等設定了，請重新整理再看。'],
  PREVIEW_REQUIRED: [409, '這個資料夾還沒設定過，請先預覽誰會讀得到，確認後再套用。'],
  PREVIEW_STALE: [409, '預覽之後有東西變了，請重新預覽再確認。'],
  PREVIEW_EXPIRED: [409, '這份預覽已經超過 24 小時，請重新預覽。'],
  UNCONFIRMED: [422, '還有項目沒有確認，沒有套用任何設定。'],
  KEY_IN_TEXT: [400, keyRefusalMessages.sent],
  SENT_DIFFERENTLY: [409, '這則訊息之前可能已經送到，系統無法確認是不是同一則，這次沒有再送。請先看對話裡有沒有；確定要再送一次，再按送出。'],
  BATCH_MISMATCH: [409, '這個批次編號已經用在另一批事件。'],
} as const satisfies Record<ChatErrorCode, readonly [number, string]>;

export class ApiError extends Error {
  readonly code: ChatErrorCode;
  readonly channelIds: string[] | undefined;

  constructor(code: ChatErrorCode, message?: string, channelIds?: string[]) {
    super(message ?? errors[code][1]);
    this.code = code;
    this.channelIds = channelIds;
  }
}

export function errorBody(code: ChatErrorCode, message: string = errors[code][1], channelIds?: string[]) {
  return { error: { code, message, retryable: code === 'RATE_LIMITED' || code === 'UNAVAILABLE',
    ...(channelIds ? { channel_ids: channelIds } : {}) } };
}

/** The envelope for an error thrown in a route: an ApiError keeps its own message and ids, anything else the code's. */
export function errorBodyOf(code: ChatErrorCode, error: unknown) {
  return error instanceof ApiError ? errorBody(code, error.message, error.channelIds) : errorBody(code);
}

export async function readBody(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new ApiError('BAD_REQUEST');
  }
  try {
    return await request.json();
  } catch {
    throw new ApiError('BAD_REQUEST');
  }
}

export const closeAfterTooLarge: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.status === 413) c.header('connection', 'close');
};
