import {
  channelCreate, channelList, channelMemberAdd, channelMemberList, channelRecord, dmList, dmMessageCreate, dmMessagePage,
  dmMessageRecord, dmOpen, dmRecord, markRead, memberList, messageCreate, messageEdit, messagePage,
  messageRecord, topicList, unreadEntry, unreadSummary,
} from '@brain-ripple/contracts/chat';
import type { Channel, Dm, DmMessage, Member, Message, UnreadEntry } from '@brain-ripple/contracts/chat';
import { takeoverPath, takeoverRequest, takeoverResult } from '@brain-ripple/contracts/a2a';
import type { AttachmentRetention } from '@brain-ripple/contracts/attachments';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { messageSearchResult } from '@brain-ripple/contracts/search';
import type { MessageSearchResult } from '@brain-ripple/contracts/search';

import { request } from './api.ts';
import { httpAttachmentRetention } from './attachment-retention.tsx';
import { httpChannelFiles } from './channel-files.ts';
import type { ChannelFilesApi } from './channel-files.ts';
import { httpDmChanges } from './dm-changes.ts';
import type { DmChangesApi } from './dm-changes.ts';
import { httpPromotions } from './promotions-api.ts';
import type { PromotionsApi } from './promotions-api.ts';
import { connectRealtime } from './realtime.ts';
import type { ConnectionStatus } from './realtime.ts';
import type { ChannelAgentSettingsApi } from './channel-agent-settings.tsx';

export type Topic = ReturnType<typeof topicList.parse>['items'][number];
export interface Page<Item> { items: Item[]; has_more: boolean }
export interface Cursor { topic?: string | undefined; before?: string | undefined; after?: string | undefined }
export interface ChannelInput { name: string; description?: string; visibility?: 'public' | 'private'; data_level?: DataLevel }

export interface RealtimeHandlers {
  onEvent: (event: ServerEvent) => void;
  // Called after a reconnect so the caller can catch up through REST.
  onResync: () => void;
  onStatus: (status: ConnectionStatus) => void;
  onUnauthorized: () => void;
}

export interface ChatApi {
  members(): Promise<Member[]>;
  channels(): Promise<Channel[]>;
  createChannel(input: ChannelInput): Promise<Channel>;
  joinChannel(channelId: string, userId: string): Promise<void>;
  // User ids in the channel (GET /api/channels/:id/members); a private channel's @ menu lists only these.
  channelMembers(channelId: string): Promise<string[]>;
  topics(channelId: string): Promise<Topic[]>;
  messages(channelId: string, cursor: Cursor): Promise<Page<Message>>;
  /** `key`: the message's number (sent-once.ts), here and in every other send. */
  sendMessage(channelId: string, topic: string, body: string, key?: string): Promise<Message>;
  editMessage(messageId: string, body: string): Promise<Message>;
  // topic: mark only that topic read (contract dd7d004); omit for the 「全部主題」 view.
  markChannelRead(channelId: string, messageId: string, topic?: string): Promise<UnreadEntry>;
  dms(): Promise<Dm[]>;
  openDm(userId: string): Promise<Dm>;
  openGroupDm(userIds: readonly string[]): Promise<Dm>;
  dmMessages(dmId: string, cursor: Cursor): Promise<Page<DmMessage>>;
  sendDm(dmId: string, body: string, key?: string): Promise<DmMessage>;
  markDmRead(dmId: string, messageId: string): Promise<UnreadEntry>;
  unread(): Promise<UnreadEntry[]>;
  searchMessages(params: URLSearchParams): Promise<MessageSearchResult>;
  connect(handlers: RealtimeHandlers): () => void;
  dmChanges?: DmChangesApi | undefined;
  promotions?: PromotionsApi | undefined;
  channelFiles?: ChannelFilesApi | undefined;
  // A channel's member list with roles, 「移出」 and 「退出頻道」. Without it, the count beside the title is only a count.
  channelPeople?: ChannelPeopleApi | undefined;
  attachmentRetention?: (() => Promise<AttachmentRetention>) | undefined;
  // 「允許 Agent 自動發言」 and the channel's paused Agents. Only the made-up data has it; without it a channel has no
  // 「頻道設定」.
  channelAgentSettings?: ChannelAgentSettingsApi | undefined;
  takeOver?: ((channelId: string, messageId: string) => Promise<{ id: string }>) | undefined;
}

export interface ChannelPerson { user_id: string; role: 'owner' | 'member' }
export interface ChannelPeopleApi {
  list(channelId: string): Promise<ChannelPerson[]>;
  // The person leaves (their own id) or the owner takes out a plain member. A 403 or 409 is the server's own sentence.
  remove(channelId: string, userId: string): Promise<void>;
}

// Unreadable conversations answer 404 by design, so say so without revealing that they exist.
const chatMessages = { 404: '找不到這個對話，或你沒有權限。', 429: '發太快了，請稍等幾秒。' };
const send = (path: string, body?: object, method?: string) => request(path, body, method, chatMessages);
// A channel's 409 is the server's own sentence, e.g. that the channel is archived.
const write = (path: string, body: object, method = 'POST') => request(path, body, method, chatMessages, [409]);
const groupMessages = { ...chatMessages, 400: '群組私訊要 3 到 9 人（含你）。', 404: '名單裡有人不能加進群組私訊（可能已離開工作區），請重新選。' };
const id = (value: string) => encodeURIComponent(value);

function query(cursor: Cursor) {
  const search = new URLSearchParams({ limit: '50' });
  for (const key of ['topic', 'before', 'after'] as const) {
    const value = cursor[key];
    if (value) search.set(key, value);
  }
  return '?' + search.toString();
}

export const httpChatApi: ChatApi = {
  async members() { return memberList.parse(await send('/api/members')).items; },
  async channels() { return channelList.parse(await send('/api/channels')).items; },
  async createChannel(input) {
    const body = channelCreate.parse(input);
    return channelRecord.parse(await request('/api/channels', body, 'POST', {
      ...chatMessages, 409: '已經有同名的頻道，請換一個名稱。',
    }));
  },
  async joinChannel(channelId, userId) {
    await send(`/api/channels/${id(channelId)}/members`, channelMemberAdd.parse({ user_id: userId }));
  },
  async channelMembers(channelId) {
    return channelMemberList.parse(await send(`/api/channels/${id(channelId)}/members`)).items.map(member => member.user_id);
  },
  async topics(channelId) { return topicList.parse(await send(`/api/channels/${id(channelId)}/topics`)).items; },
  async messages(channelId, cursor) {
    return messagePage.parse(await send(`/api/channels/${id(channelId)}/messages${query(cursor)}`));
  },
  async sendMessage(channelId, topic, body, key) {
    return messageRecord.parse(await write(`/api/channels/${id(channelId)}/messages`, messageCreate.parse({ topic, body, client_key: key })));
  },
  async editMessage(messageId, body) {
    return messageRecord.parse(await write(`/api/messages/${id(messageId)}`, messageEdit.parse({ body }), 'PATCH'));
  },
  async markChannelRead(channelId, messageId, topic) {
    // The server answers with the conversation's new unread entry; the UI shows exactly that.
    return unreadEntry.parse(await send(`/api/channels/${id(channelId)}/read`,
      markRead.parse({ last_read_message_id: messageId, ...(topic && { topic }) })));
  },
  async dms() { return dmList.parse(await send('/api/dms')).items; },
  async openDm(userId) { return dmRecord.parse(await send('/api/dms', dmOpen.parse({ user_id: userId }))); },
  async openGroupDm(userIds) {
    return dmRecord.parse(await request('/api/dms', dmOpen.parse({ user_ids: [...userIds] }), undefined, groupMessages));
  },
  async dmMessages(dmId, cursor) {
    const { before, after } = cursor;
    return dmMessagePage.parse(await send(`/api/dms/${id(dmId)}/messages${query({ before, after })}`));
  },
  async sendDm(dmId, body, key) {
    return dmMessageRecord.parse(await send(`/api/dms/${id(dmId)}/messages`, dmMessageCreate.parse({ body, client_key: key })));
  },
  async markDmRead(dmId, messageId) {
    return unreadEntry.parse(await send(`/api/dms/${id(dmId)}/read`, markRead.parse({ last_read_message_id: messageId })));
  },
  async unread() { return unreadSummary.parse(await send('/api/unread')).items; },
  async searchMessages(params) {
    return messageSearchResult.parse(await request('/api/search/messages?' + params.toString(), undefined, undefined,
      { ...chatMessages, 400: '請確認搜尋條件。', 429: '搜尋太頻繁了，請稍等一下。' }));
  },
  async takeOver(channelId, messageId) {
    return takeoverResult.parse(await send(takeoverPath(channelId, messageId), takeoverRequest.parse({}))).task;
  },
  dmChanges: httpDmChanges,
  promotions: httpPromotions,
  channelFiles: httpChannelFiles,
  channelPeople: {
    async list(channelId) {
      return channelMemberList.parse(await send(`/api/channels/${id(channelId)}/members`)).items
        .map(({ user_id: userId, role }) => ({ user_id: userId, role }));
    },
    async remove(channelId, userId) {
      await request(`/api/channels/${id(channelId)}/members/${id(userId)}`, undefined, 'DELETE', chatMessages, [403, 409]);
    },
  },
  attachmentRetention: httpAttachmentRetention,
  connect(handlers) {
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return connectRealtime({ url: `${scheme}//${window.location.host}/api/realtime`, ...handlers });
  },
};
