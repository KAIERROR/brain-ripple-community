import { z } from 'zod';

import { agentKind } from './agents.ts';
import { AttachmentId, attachmentMaxBytes, attachmentName, attachmentType } from './attachments.ts';
import { agentAskCode } from './bridge.ts';
import {
  AgentId, ChannelId, ClientKey, DmId, DmMessageId, MessageId, OrgUnitId, TaskId, TenantId, UserId, WorkItemId,
} from './ids.ts';
import { dataLevel } from './policy.ts';
import { promotionMaxMessages } from './promotions.ts';
import { messageRef, refInputs, refMaxPerMessage } from './refs.ts';

const timestamp = z.iso.datetime({ offset: true });

export const limits = {
  channelName: 60,
  topic: 60,
  body: 10000,
  pageSize: 100,
} as const;

// ---- Members -------------------------------------------------------------

export const memberRecord = z.object({
  id: UserId,
  name: z.string(),
  image: z.string().nullable(),
});
export type Member = z.infer<typeof memberRecord>;
export const memberList = z.object({ items: memberRecord.array() });

// ---- Mentions ------------------------------------------------------------
// Message bodies are plain text with inline mention tokens: @[顯示名稱](usr_xxx).
// The server extracts mentions from the body; clients never send a separate mention list.
// Mentions of users who cannot read the conversation are kept as text but do not notify.

export const mentionPattern = /@\[([^\]\n]{1,80})\]\((usr_[A-Za-z0-9_-]{1,64})\)/g;

export function extractMentions(body: string): string[] {
  const ids = new Set<string>();
  for (const match of body.matchAll(mentionPattern)) {
    if (match[2]) ids.add(match[2]);
  }
  return [...ids];
}

export function mentionToken(member: Pick<Member, 'id' | 'name'>): string {
  return `@[${member.name.replace(/[\]\n]/g, '')}](${member.id})`;
}

// ---- Channels ------------------------------------------------------------

export const channelVisibility = z.enum(['public', 'private']);
export const channelRole = z.enum(['owner', 'member']);

export const channelCreate = z.strictObject({
  name: z.string().trim().min(1).max(limits.channelName),
  description: z.string().max(2000).default(''),
  visibility: channelVisibility.default('public'),
  data_level: dataLevel.default('internal'),
  // The creator is always added as owner; extra members are optional.
  member_ids: UserId.array().max(200).default([]),
});
export const channelAgentAutoSpeakUpdate = z.strictObject({ enabled: z.boolean() });

export const channelRecord = z.object({
  id: ChannelId,
  tenant_id: TenantId,
  name: z.string(),
  description: z.string(),
  visibility: channelVisibility,
  data_level: dataLevel,
  agent_auto_speak: z.boolean().optional(),
  // Only owners need to know why they cannot enable the setting.
  agent_auto_speak_blocked: z.boolean().optional(),
  archived: z.boolean(),
  created_by: UserId,
  created_at: timestamp,
  updated_at: timestamp,
  // Present when the caller is a member.
  my_role: channelRole.nullable(),
  member_count: z.number().int().nonnegative(),
  unit: z.object({ id: OrgUnitId, kind: z.enum(['department', 'project']) }).nullable(),
});
export type Channel = z.infer<typeof channelRecord>;
export const channelList = z.object({ items: channelRecord.array() });

export const channelMemberAdd = z.strictObject({ user_id: UserId });
export const channelMemberRecord = z.object({
  channel_id: ChannelId,
  user_id: UserId,
  role: channelRole,
  joined_at: timestamp,
});
export const channelMemberList = z.object({ items: channelMemberRecord.array() });

// ---- Messages (channels) -------------------------------------------------

const body = z.string().trim().min(1).max(limits.body);
const topic = z.string().trim().min(1).max(limits.topic);

export const messageMaxFiles = 5;

/** A file on a message between people (channel messages; DMs use the same shape as dmFile). */
export const messageFile = z.object({
  id: AttachmentId,
  name: attachmentName,
  mime_type: attachmentType,
  size: z.number().int().positive().max(attachmentMaxBytes),
});
export type MessageFile = z.infer<typeof messageFile>;

export const messageFilesOnly = (count: number) => `傳送了 ${String(count)} 個附檔`;
export const messageFilesForAgent = (count: number) => `附檔 ${String(count)} 個（沒有交給 Agent）`;

export const channelFilePaths = {
  files: (channelId: string) => `/api/channels/${channelId}/files`, // POST multipart `file` → 201 dmFileUpload
  // GET → bytes with attachmentDownloadHeaders (readers of the channel); DELETE (unsent, uploader) → 204
  file: (channelId: string, fileId: string) => `/api/channels/${channelId}/files/${fileId}`,
} as const;

export const messageCreate = z.strictObject({
  topic,
  body: z.string().trim().max(limits.body).default(''),
  /** Uploaded to this channel by the sender with channelFilePaths.files, status ready, not yet sent. */
  file_ids: AttachmentId.array().max(messageMaxFiles).default([]),
  refs: refInputs.default([]),
  /** The same key again: the message already received comes back (200), or 409 SENT_DIFFERENTLY when it is not the
   *  same. One that was edited or deleted since is not compared, and comes back. */
  client_key: ClientKey.optional(),
}).refine((message) => message.body.length > 0 || message.file_ids.length > 0, { message: 'body or files required' })
  .refine((message) => new Set(message.file_ids).size === message.file_ids.length, { message: 'duplicate file' });
export type MessageCreate = z.input<typeof messageCreate>;
export const messageEdit = z.strictObject({ body, refs: refInputs.optional() });

export const agentMessageLock = z.enum(['account', 'money', 'permission', 'commitment', 'people_and_legal', 'unclassified']);
export type AgentMessageLock = z.infer<typeof agentMessageLock>;

export const messageRecord = z.object({
  id: MessageId,
  channel_id: ChannelId,
  topic: z.string(),
  body: z.string(),
  author_id: UserId,
  mentions: UserId.array(),
  created_at: timestamp,
  edited_at: timestamp.nullable(),
  kind: z.enum(['user', 'agent_summary', 'agent_message']).default('user'),
  via_agent_id: AgentId.nullable().default(null),
  // agent_message only: an Agent speaking in the channel on its own (author_id is the person whose task it
  // is). agent_owner_id is stamped by the server from the Agent. reply_to is the Agent message it answers, depth its
  // place in the chain (1 to policy.ts a2aMaxDepth); ask_summary is 「N 個裡 M 個回覆」 when it asked several Agents.
  // Absent on every other message and from older servers.
  agent_id: AgentId.optional(),
  agent_owner_id: UserId.optional(),
  expects_reply: z.boolean().optional(),
  reply_to: MessageId.optional(),
  depth: z.number().int().min(1).max(3).optional(),
  // agent_name and agent_kind are stamped by the server when the message is read: a channel member may not be able to
  // read another person's personal Agent or 幕僚 (agent_read), so the label 「公司 Agent」「X 的個人 Agent」「X 的幕僚」
  // comes from these and agent_owner_id. agent_name is the Agent's current name (a renamed Agent shows its new name).
  agent_name: z.string().optional(),
  agent_kind: agentKind.optional(),
  locked: agentMessageLock.optional(),
  ask_summary: z.object({
    expected: z.number().int().min(1).max(5), replied: z.number().int().min(0).max(5),
    held: z.number().int().min(0).max(5).default(0), deadline_at: timestamp,
    // Merged or stopped before the deadline: nobody is waited for any more. Older servers omit it.
    closed: z.boolean().optional(),
  }).optional(),
  // agent_message only: a fixed question about a work item, or the server's own answer to one (「系統依工作項目
  // 資料回覆」). Written by the server's function, never from a request. owner_id only on an ask_owner answer, and only
  // for a reader who may read the item now; null when the owner is not a current member.
  work_item_fact: z.object({
    role: z.enum(['question', 'answer']), ask: agentAskCode, work_item_id: WorkItemId,
    owner_id: UserId.nullable().optional(),
  }).optional(),
  origin: z.enum(['staff', 'direct']).optional(),
  offers_takeover: z.literal(true).optional(),
  deleted_at: timestamp.nullable().default(null),
  deleted_by: z.enum(['author', 'admin']).nullable().default(null),
  files: messageFile.array().max(messageMaxFiles).default([]),
  refs: messageRef.array().max(refMaxPerMessage).default([]),
}).refine((message) => (message.deleted_at === null) === (message.deleted_by === null)
  && (message.deleted_at === null || (message.body === '' && message.mentions.length === 0 && message.origin === undefined
    && message.offers_takeover === undefined
    && message.files.length === 0 && message.refs.length === 0)),
{ message: 'a tombstone has deleted_at and deleted_by, no text, no mentions, no origin, no takeover, no files and no refs' });
export type Message = z.infer<typeof messageRecord>;

// Cursor pagination by message id. Results are ordered oldest → newest.
// before: older page; after: catch-up after reconnect. Only one of the two may be set.
export const messageListQuery = z.strictObject({
  topic: topic.optional(),
  before: MessageId.optional(),
  after: MessageId.optional(),
  limit: z.coerce.number().int().min(1).max(limits.pageSize).default(50),
}).refine((q) => !(q.before && q.after), { message: 'before and after are exclusive' });

export const messagePage = z.object({
  items: messageRecord.array(),
  has_more: z.boolean(),
});

export const topicSummary = z.object({
  topic: z.string(),
  message_count: z.number().int().nonnegative(),
  unread_count: z.number().int().nonnegative(),
  last_message_at: timestamp,
});
export const topicList = z.object({ items: topicSummary.array() });


export const dmGroupMinPeople = 3;
export const dmGroupMaxPeople = 9;

export const dmOpen = z.union([
  z.strictObject({ user_id: UserId }),
  z.strictObject({ user_ids: UserId.array().min(dmGroupMinPeople - 1).max(dmGroupMaxPeople - 1) }),
]);

export const dmRecord = z.object({
  id: DmId,
  tenant_id: TenantId,
  kind: z.enum(['pair', 'group']).optional(),
  member_ids: UserId.array().min(2).max(dmGroupMaxPeople),
  created_at: timestamp,
  last_message_at: timestamp.nullable(),
  peer_left: z.boolean().optional(),
});
export type Dm = z.infer<typeof dmRecord>;
export const dmPeerLeftMessage = '對方已離開工作區，這則私訊只能讀，不能再發訊息。';
export const dmList = z.object({ items: dmRecord.array() });
/** 409 CHANNEL_ARCHIVED: a member posts, uploads or edits in an archived channel. */
export const channelArchivedMessage = '頻道已封存，只能讀，不能再發言、上傳檔案或編輯訊息。';
/** The step on a task's page, for its asker, when its channel is archived and takes no line of it. */
export const channelArchivedStep = '頻道封存期間，這項工作的狀態和結果不會貼到頻道，請在這裡看。';
/**
 * 400 KEY_IN_TEXT: the text of this request holds what looks like a key or a password; nothing is stored. Each sentence
 * says what did not happen. Neither the text nor the kind of key is ever part of an answer or a record.
 */
export const keyRefusalMessages = {
  sent: '這段文字裡有像金鑰或密碼的字，沒有送出。請先刪掉那一段。',
  edited: '這段文字裡有像金鑰或密碼的字，沒有儲存。請先刪掉那一段。',
  schedule: '排程的標題或指示裡有像金鑰或密碼的字，沒有儲存。請先刪掉那一段。',
  cardStop: '停止的原因裡有像金鑰或密碼的字，這張卡還沒有停止。請先刪掉那一段。',
} as const;

export const dmPersonMaxFiles = 5;

export const dmFile = messageFile;
export type DmFile = z.infer<typeof dmFile>;

export const dmFileRejection = z.enum(['too_large', 'type', 'empty']);
/** The upload result: ready (type detected from the content) or rejected (not stored, with the reason). */
export const dmFileUpload = z.discriminatedUnion('status', [
  dmFile.extend({ status: z.literal('ready') }),
  z.object({
    status: z.literal('rejected'),
    name: attachmentName,
    /** The declared type, as received. */
    mime_type: z.string().max(100),
    size: z.number().int().nonnegative(),
    rejection: dmFileRejection,
  }),
]);
export type DmFileUpload = z.infer<typeof dmFileUpload>;

/** 400 on send when a file id is not usable; the text is safe to show. */
export const dmFileRefusal = 'file_not_ready';
export const dmFileRefusalMessage = '有附檔還沒上傳完成、已被拒或已經送出，請移除後再送。';

export const dmMessageCreate = z.strictObject({
  body: z.string().trim().max(limits.body).default(''),
  /** Uploaded to this DM by the sender with dmPersonPaths.files, status ready, not yet sent. */
  file_ids: AttachmentId.array().max(dmPersonMaxFiles).default([]),
  refs: refInputs.default([]),
  /** The same key again: the message already received comes back (200), or 409 SENT_DIFFERENTLY when it is not the
   *  same. One that was edited or deleted since is not compared, and comes back. */
  client_key: ClientKey.optional(),
}).refine((message) => message.body.length > 0 || message.file_ids.length > 0, { message: 'body or files required' })
  .refine((message) => new Set(message.file_ids).size === message.file_ids.length, { message: 'duplicate file' });
export type DmMessageCreate = z.input<typeof dmMessageCreate>;
/** The server answers 400 when the result would be empty (no text and no files). */
export const dmMessageEdit = z.strictObject({ body: z.string().trim().max(limits.body), refs: refInputs.optional() });

export const dmMessageRecord = z.object({
  id: DmMessageId,
  dm_id: DmId,
  /** '' when deleted, or for a files-only message. */
  body: z.string(),
  author_id: UserId,
  created_at: timestamp,
  /** Set by every edit (「已編輯」). */
  edited_at: timestamp.nullable(),
  /** Set on the tombstone (「已刪除」, or 「已由管理員移除」 when deleted_by is admin). */
  deleted_at: timestamp.nullable().default(null),
  deleted_by: z.enum(['author', 'admin']).nullable().default(null),
  files: dmFile.array().max(dmPersonMaxFiles).default([]),
  files_expired: z.number().int().min(0).max(dmPersonMaxFiles).default(0),
  refs: messageRef.array().max(refMaxPerMessage).default([]),
}).refine((message) => (message.deleted_at === null) === (message.deleted_by === null)
  && (message.deleted_at === null || (message.body === '' && message.files.length === 0 && message.files_expired === 0
    && message.refs.length === 0)),
{ message: 'a tombstone has deleted_at and deleted_by, no text and no files' });
export type DmMessage = z.infer<typeof dmMessageRecord>;

export const dmFileDepartedKeepDays = 365;
export const dmFileKeepDays = 365;
/** Shown under a message whose files_expired is above 0. */
export const dmFilesExpiredLabel = '附檔已過保存期限';

/** What the screens show in place of a deleted message, and where a task or reference used one. */
export const dmDeletedLabels = {
  author: '已刪除',
  admin: '已由管理員移除',
  quoted: '引用的訊息已刪除',
  taskContext: '引用的訊息之後被刪除',
} as const;

export const dmPersonPaths = {
  // GET dmMessageListQuery → dmMessagePage; POST dmMessageCreate → 201 dmMessageRecord
  messages: (dmId: string) => `/api/dms/${dmId}/messages`,
  // PATCH dmMessageEdit → dmMessageRecord; DELETE → dmMessageRecord (tombstone)
  message: (messageId: string) => `/api/dm-messages/${messageId}`,
  files: (dmId: string) => `/api/dms/${dmId}/files`, // POST multipart `file` → 201 dmFileUpload
  // GET → bytes with attachmentDownloadHeaders (both people); DELETE (unsent, uploader) → 204
  file: (dmId: string, fileId: string) => `/api/dms/${dmId}/files/${fileId}`,
} as const;

export const dmMessageListQuery = z.strictObject({
  before: DmMessageId.optional(),
  after: DmMessageId.optional(),
  ids: z.string().max(2000).transform((value) => value.split(',')).pipe(z.array(DmMessageId).min(1).max(promotionMaxMessages)).optional(),
  limit: z.coerce.number().int().min(1).max(limits.pageSize).default(50),
}).refine((q) => [q.before, q.after, q.ids].filter(Boolean).length <= 1, { message: 'before, after and ids are exclusive' });
export const dmMessagePage = z.object({ items: dmMessageRecord.array(), has_more: z.boolean() });


export const messageRemovalReason = z.enum(['credential', 'personal_data', 'confidential', 'other']);
export type MessageRemovalReason = z.infer<typeof messageRemovalReason>;
export const messageRemovalReasonLabels: Record<MessageRemovalReason, string> = {
  credential: '金鑰、密碼或權杖',
  personal_data: '個人資料',
  confidential: '機密內容',
  other: '其他',
};
export const messageRemovedStoredLabel = '已由管理員移除';
/** What a removed message reads as. Workspace-wide and the same as the stored text: it does not follow renamed tiers. */
export const messageRemovedLabel = messageRemovedStoredLabel;

export const MessageRemovalId = z.string().regex(/^mrm_[a-f0-9]{32}$/);
export const messageRemovalCreate = z.strictObject({ reason: messageRemovalReason });
export const messageRemovalDecision = z.strictObject({
  // confirm: a second core member removes the message; reject: a second core member declines; withdraw: the
  // requester takes the request back.
  decision: z.enum(['confirm', 'reject', 'withdraw']),
});
export const messageRemovalStatus = z.enum(['pending', 'removed', 'rejected', 'withdrawn', 'expired']);
export const messageRemovalRecord = z.object({
  id: MessageRemovalId,
  message_id: MessageId,
  channel_id: ChannelId,
  author_id: UserId,
  requested_by: UserId,
  reason: messageRemovalReason,
  status: messageRemovalStatus,
  /** Removed at once by the workspace's single core member. */
  sole_core: z.boolean(),
  created_at: timestamp,
  /** A pending request expires after 7 days. */
  expires_at: timestamp,
  decided_by: UserId.nullable(),
  decided_at: timestamp.nullable(),
  sent_task_ids: TaskId.array().default([]),
  summary_ids_to_check: MessageId.array().default([]),
  topic_to_check: z.literal(true).optional(),
});
export type MessageRemoval = z.infer<typeof messageRemovalRecord>;
export const messageRemovalList = z.object({ items: messageRemovalRecord.array() });

export const messageRemovalPaths = {
  // POST messageRemovalCreate → 201 messageRemovalRecord (pending, or removed when sole_core).
  // 404: no such message. 409: already removed, or a request is already open.
  request: (messageId: string) => `/api/messages/${messageId}/removal`,
  // GET → messageRemovalList: the open (pending) requests of the workspace.
  list: '/api/message-removals',
  // POST messageRemovalDecision → messageRemovalRecord. 403: confirming or rejecting your own request (unless you
  // are now the single core member: then a confirm takes effect at once, with sole_core), or withdrawing someone
  // else's. 409: no longer pending (decided or expired).
  decide: (requestId: string) => `/api/message-removals/${requestId}/decision`,
} as const;

// ---- Unread --------------------------------------------------------------

// Read positions only move forward.
// - Channel, no topic: marks every message of the channel up to last_read_message_id (「全部主題」view).
// - Channel with topic: marks only that topic's messages up to last_read_message_id; other topics keep
//   their unread state. last_read_message_id must belong to that topic (400 otherwise).
// - DM: topic must be absent (400 otherwise).
// A channel message counts as read when its seq ≤ max(channel position, its topic's position).
export const markRead = z.strictObject({
  last_read_message_id: z.union([MessageId, DmMessageId]),
  topic: topic.optional(),
});

export const unreadEntry = z.object({
  scope: z.enum(['channel', 'dm']),
  conversation_id: z.union([ChannelId, DmId]),
  unread_count: z.number().int().nonnegative(),
  mention_count: z.number().int().nonnegative(),
  last_read_message_id: z.union([MessageId, DmMessageId]).nullable(),
});
export type UnreadEntry = z.infer<typeof unreadEntry>;
export const unreadSummary = z.object({ items: unreadEntry.array() });

// ---- Errors --------------------------------------------------------------
// Same envelope as Work Graph errors, plus RATE_LIMITED (429) and FORBIDDEN (403).
// Conversations the caller cannot read return 404, never 403, so their existence is not revealed.
// UNAVAILABLE (503, retryable: true): a dependency such as the authorization service is down or timed out
// on a write that cannot fail closed silently (e.g. creating a team agent). Reads keep failing closed.

export const chatApiError = z.strictObject({
  error: z.strictObject({
    code: z.enum([
      'BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT',
      'PAYLOAD_TOO_LARGE', 'RATE_LIMITED', 'INTERNAL', 'UNAVAILABLE',
      'SUCCESSOR_CHANGED',
      'DM_PEER_LEFT',
      'CHANNEL_ARCHIVED',
      'guest_present',
      'NO_TARGET',
      'INVITATION_CHANNEL_LEVEL',
      'NAME_TAKEN', 'UNIT_ARCHIVED', 'LAST_LEAD', 'UNIT_CHANNEL', 'UNIT_NOT_PROJECT', 'NOT_COMPANY_AGENT',
      'CARD_CHANGED', 'TRANSFER_PENDING', 'TRANSFER_CAP', 'HANDLED_BEFORE', 'TARGET_CANNOT_READ', 'CARD_WORDS_LIMITED', 'REASON_REQUIRED',
      'RETURNED_BY_TARGET', 'NOT_ALLOWED_NOW',
      'NOT_SUBMITTED', 'LOCAL_CONTENT_CONFIRM',
      'TAKEOVER_NOT_ALLOWED',
      'EXPORT_CHANGED',
      'BATCH_MISMATCH',
      'ABOVE_OWNER_LEVEL',
      'UPLOAD_LIMIT_MEMBER', 'UPLOAD_LIMIT_WORKSPACE', 'DOCUMENT_LIMIT_MEMBER',
      'NOT_AWAITING', 'PREVIEW_REQUIRED', 'PREVIEW_STALE', 'PREVIEW_EXPIRED', 'UNCONFIRMED',
      'KEY_IN_TEXT',
      'SENT_DIFFERENTLY',
    ]),
    message: z.string(),
    retryable: z.boolean(),
    channel_ids: z.string().array().max(50).optional(),
  }),
});
export type ChatErrorCode = z.infer<typeof chatApiError>['error']['code'];
