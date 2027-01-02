import { createHmac, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  channelAgentAutoSpeakUpdate, channelCreate, channelList, channelMemberAdd, channelMemberList, channelMemberRecord, channelRecord,
  dmFile, dmFileRefusalMessage, dmFileUpload, dmList, dmMessageCreate, dmMessageEdit, dmMessageListQuery, dmMessagePage,
  dmGroupMaxPeople, dmGroupMinPeople, dmMessageRecord, dmOpen, dmRecord,
  extractMentions, keyRefusalMessages, markRead, messageCreate, messageEdit, messageFilesForAgent, messageListQuery, messagePage,
  messageRemovedStoredLabel,
  messageRecord, topicList, unreadEntry, unreadSummary,
} from '@brain-ripple/contracts/chat';
import type { AgentAskCode } from '@brain-ripple/contracts/bridge';
import type { AgentMessageLock, Channel, Dm, DmFile, DmFileUpload, DmMessage, Message, UnreadEntry } from '@brain-ripple/contracts/chat';
import type { AgentKind } from '@brain-ripple/contracts/agents';
import { ChannelId, DmId } from '@brain-ripple/contracts';
import {
  AttachmentId, attachmentDownloadHeaders, attachmentMaxBytes, attachmentName, attachmentTypeOf, attachmentUploadMaxBytes,
} from '@brain-ripple/contracts/attachments';
import type { AttachmentType } from '@brain-ripple/contracts/attachments';
import type { Audit } from './audit-port.ts';
import type { WithDenialAudit } from './access-denial-audit.ts';
import { agentMentionPattern } from './agents.ts';
import { defaultActionCeiling, maxFanOut, type DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { Orchestrator } from './orchestration.ts';
import type { routeStaffRequest, staffTargets } from './staff.ts';
import type { AgentAccess } from './agents.ts';
import type { AuthzSync } from './authz-sync.ts';
import { checkUploadRoom } from './attachment-limits.ts';
import { channelArchivedFor } from './channel-archived.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import { notifyPeople, staffNoticePlain } from './members.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import { checkRefs, withRefs, writeRefs } from './refs.ts';
import type { RefScope } from './refs.ts';
import { lockSent, sameList, sameSet, sentDifferently } from './sent-once.ts';
import type { RateLimiter } from './rate-limit.ts';
import { lineOffersTakeover } from './takeover-lines.ts';

type Db = ReturnType<typeof openDb>;
export type RateBucket = 'post' | 'upload' | 'document' | 'create' | 'member' | 'read' | 'agent' | 'search' | 'webhook' | 'invitation' | 'badToken'
  | 'importPreview' | 'levelSuggest' | 'share';
export interface ChatOptions { rateLimits?: Partial<Record<RateBucket, RateLimiter>> }

export function defaultRateLimits(): Record<RateBucket, RateLimiter> {
  return {
    post: slidingWindowLimiter(20, 10_000),
    upload: slidingWindowLimiter(20, 60_000),
    document: slidingWindowLimiter(30, 60_000),
    create: slidingWindowLimiter(10, 60_000),
    member: slidingWindowLimiter(30, 60_000),
    read: slidingWindowLimiter(120, 60_000),
    agent: slidingWindowLimiter(30, 60_000),
    search: slidingWindowLimiter(60, 60_000),
    webhook: slidingWindowLimiter(60, 60_000),
    invitation: slidingWindowLimiter(60, 60_000),
    badToken: slidingWindowLimiter(30, 60_000),
    importPreview: slidingWindowLimiter(10, 60_000),
    // Each ask can reach the person's AI model.
    levelSuggest: slidingWindowLimiter(10, 60_000),
    // The share check before sending and the share by @: one message has at most 10 documents.
    share: slidingWindowLimiter(20, 60_000),
  };
}

export const realtimeChannel = 'br_realtime';
export type RealtimeKind =
  | 'message.created' | 'message.edited' | 'message.deleted' | 'topic.renamed' | 'dm.created' | 'dm_message.created'
  | 'channel.member_added'
  | 'channel.agent_auto_speak_changed'
  | 'channel.member_removed'
  | 'dm_message.edited' | 'dm_message.deleted'
  // The reader's own read position moved; only the reader's sockets receive unread.changed.
  | 'read.changed'
  | 'staff_message.created' | 'task.updated' | 'approval.requested' | 'approval.decided' | 'agent.status'
  | 'task.stream' | 'level_raise.requested' | 'level_raise.decided' | 'decision_card.requested' | 'decision_card.decided'
  | 'staff_plan.updated'
  | 'promotion.requested' | 'promotion.decided'
  | 'agent_conversation.changed';
export interface RealtimeNotice {
  tenant_id: string;
  scope: 'channel' | 'dm' | 'agent';
  conversation_id: string;
  kind: RealtimeKind;
  message_id?: string;
  user_id?: string;
  seq?: number;
}

const iso = (value: Date | string | null) => value === null ? null : new Date(value).toISOString();

async function parse<T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
}

// Postgres sends the notification only when the surrounding transaction commits.
export async function notify(tx: DbTransaction, notice: RealtimeNotice) {
  await sql`select pg_notify(${realtimeChannel}, ${JSON.stringify(notice)})`.execute(tx);
}

async function recordEvent(
  tx: DbTransaction, session: DbSession, objectType: string, objectId: string,
  type: 'created' | 'updated', payload: Record<string, string | number | null>,
) {
  await tx.insertInto('events').values({
    id: 'evt_' + randomUUID(), tenant_id: session.tenantId, object_type: objectType, object_id: objectId,
    actor_id: session.userId, type, payload,
  }).execute();
}

async function tenantMembers(tx: DbTransaction, tenantId: string, userIds: readonly string[]) {
  if (userIds.length === 0) return new Set<string>();
  const rows = await tx.selectFrom('member').select('userId').where('organizationId', '=', tenantId)
    .where('userId', 'in', [...userIds]).execute();
  return new Set(rows.map((row) => row.userId));
}

// ---- Records ------------------------------------------------------------------

interface ChannelRow {
  id: string; tenant_id: string; name: string; description: string; visibility: 'public' | 'private';
  data_level: DataLevel; agent_auto_speak: boolean; archived: boolean; created_by: string; created_at: Date; updated_at: Date;
  agent_auto_speak_blocked: boolean | null;
  my_role: 'owner' | 'member' | null; member_count: number; unit_id: string | null; unit_kind: 'department' | 'project' | null;
}

export async function readChannels(tx: DbTransaction, session: DbSession, channelId?: string): Promise<Channel[]> {
  const rows = await sql<ChannelRow>`select c.id, c.tenant_id, c.name, c.description, c.visibility, c.data_level,
      c.agent_auto_speak, c.archived,
      case when br_channel_role(c.tenant_id, c.id) = 'owner' then br_channel_has_guest(c.id) end as agent_auto_speak_blocked,
      c.created_by, c.created_at, c.updated_at, br_channel_role(c.tenant_id, c.id) as my_role,
      (select count(*)::int from channel_members m where m.tenant_id = c.tenant_id and m.channel_id = c.id) as member_count,
      c.unit_id, (select u.kind from org_units u where u.tenant_id = c.tenant_id and u.id = c.unit_id) as unit_kind
    from channels c where c.tenant_id = ${session.tenantId}
      -- Core also sees a unit's channel row (to rename or archive it) without being in it; the sidebar stays what the reader may read.
      and br_can_read_channel(c.tenant_id, c.id)
      ${channelId ? sql`and c.id = ${channelId}` : sql``}
    order by lower(c.name), c.id`.execute(tx);
  return rows.rows.map(({ unit_id: unitId, unit_kind: unitKind, ...row }) => channelRecord.parse({
    ...row, agent_auto_speak_blocked: row.agent_auto_speak_blocked ?? undefined,
    created_at: iso(row.created_at), updated_at: iso(row.updated_at),
    unit: unitId !== null && unitKind !== null ? { id: unitId, kind: unitKind } : null,
  }));
}

interface MessageRow {
  id: string; channel_id: string; seq: string; topic: string; body: string; author_id: string;
  mentions: string[]; created_at: Date; edited_at: Date | null; kind: 'user' | 'agent_summary' | 'agent_message'; via_agent_id: string | null; agent_summary_body: string | null;
  origin: 'staff' | 'direct' | null;
  agent_id: string | null; agent_owner_id: string | null; expects_reply: boolean | null; reply_to: string | null;
  depth: number | null; agent_lock: AgentMessageLock | null; agent_name: string | null; agent_kind: AgentKind | null;
  ask_summary: { expected: number; replied: number; held: number; deadline_at: string; closed: boolean } | null;
  deleted_at: Date | null; deleted_by: 'author' | 'admin' | null;
  files: { id: string; name: string; mime_type: string; size: number }[];
  agent_ask: AgentAskCode | null; work_item_id: string | null; agent_ask_owner_id: string | null; ask_owner_readable: boolean | null;
}
const messageColumns = sql`m.id, m.channel_id, m.seq, m.topic, m.body, m.author_id, m.created_at, m.edited_at,
  m.deleted_at, m.deleted_by,
  case when m.deleted_at is null then coalesce((select json_agg(json_build_object('id', f.id, 'name', f.name,
    'mime_type', f.mime_type, 'size', f.size) order by f.created_at, f.id) from channel_files f
    where f.tenant_id = m.tenant_id and f.message_id = m.id), '[]'::json) else '[]'::json end as files,
  m.kind, m.origin, coalesce(s.agent_id, m.via_agent_id) as via_agent_id, s.body as agent_summary_body,
  m.agent_id, m.agent_owner_id, m.expects_reply, m.reply_to, m.depth, m.agent_lock,
  -- An Agent message carries its Agent's current name and kind, read by br_a2a_target (definer) because a
  -- member may not read another person's personal Agent or 幕僚; m is already a row this reader may read (RLS).
  case when m.kind = 'agent_message' then (select t.name from br_a2a_target(m.agent_id, m.channel_id) t) end as agent_name,
  case when m.kind = 'agent_message' then (select t.kind from br_a2a_target(m.agent_id, m.channel_id) t) end as agent_kind,
  -- How many answered a question, for every member of its channel (br_ask_summary checks that the reader is one); never
  -- which Agents were asked.
  case when m.ask_group_id is not null then br_ask_summary(m.id) end as ask_summary,
  -- The owner an answer names is for a reader who may read the item now, by the link's own rule
  -- (refs.ts: row security and the level), not for everyone who reads the message.
  m.agent_ask, m.work_item_id, m.agent_ask_owner_id,
  case when m.agent_ask = 'ask_owner' and m.reply_to is not null then exists (select from work_items w
    where w.tenant_id = m.tenant_id and w.id = m.work_item_id and br_work_level_readable(w.data_level)) end as ask_owner_readable,
  case when m.kind = 'agent_summary' then '{}'::text[] else coalesce((select array_agg(mm.user_id order by mm.user_id) from message_mentions mm
    where mm.tenant_id = m.tenant_id and mm.message_id = m.id), '{}') end as mentions`;

export const channelMessageSource = sql`messages m left join agent_summary_details s
  on s.tenant_id = m.tenant_id and s.message_id = m.id`;

function toMessage(row: MessageRow) {
  return { ...messageRecord.parse({
    id: row.id, channel_id: row.channel_id, topic: row.topic, body: row.body, author_id: row.author_id,
    mentions: row.mentions, created_at: iso(row.created_at), edited_at: iso(row.edited_at),
    kind: row.kind, via_agent_id: row.via_agent_id, deleted_at: iso(row.deleted_at), deleted_by: row.deleted_by,
    ...(row.origin && row.deleted_at === null && { origin: row.origin }),
    ...(lineOffersTakeover(row) && { offers_takeover: true }),
    // The Agent fields of an Agent message; a tombstone keeps none of them either.
    ...(row.kind === 'agent_message' && row.deleted_at === null && {
      agent_id: row.agent_id ?? undefined, agent_owner_id: row.agent_owner_id ?? undefined,
      expects_reply: row.expects_reply ?? undefined, reply_to: row.reply_to ?? undefined, depth: row.depth ?? undefined,
      agent_name: row.agent_name ?? undefined, agent_kind: row.agent_kind ?? undefined, locked: row.agent_lock ?? undefined,
      ...(row.ask_summary !== null && { ask_summary: { expected: row.ask_summary.expected, replied: row.ask_summary.replied,
        held: row.ask_summary.held, deadline_at: new Date(row.ask_summary.deadline_at).toISOString(),
        closed: row.ask_summary.closed } }),
      ...(row.agent_ask !== null && row.work_item_id !== null && { work_item_fact: {
        role: row.reply_to === null ? 'question' : 'answer', ask: row.agent_ask, work_item_id: row.work_item_id,
        ...(row.ask_owner_readable === true && { owner_id: row.agent_ask_owner_id }) } }),
    }),
    files: row.files,
  }), agent_summary_body: row.deleted_at === null ? row.agent_summary_body : null };
}

export async function readMessage(tx: DbTransaction, session: DbSession, messageId: string, agents: AgentAccess) {
  // br-allow-summary-details: 回給這位讀者自己（API 回應、即時推送），agents.redact 依他能不能用該 Agent 決定給不給詳情
  const row = (await sql<MessageRow>`select ${messageColumns} from ${channelMessageSource}
    where m.tenant_id = ${session.tenantId} and m.id = ${messageId}`.execute(tx)).rows.at(0);
  return row ? (await agents.redact(tx, session, await withRefs(tx, session, 'channel', [toMessage(row)])))[0] ?? null : null;
}

export async function readMessagesById(tx: DbTransaction, session: DbSession, agents: AgentAccess, ids: string[]) {
  if (ids.length === 0) return [];
  // br-allow-summary-details: 搜尋結果只回給搜尋的人，agents.redact 依他能不能用該 Agent 決定給不給詳情
  const rows = (await sql<MessageRow>`select ${messageColumns} from ${channelMessageSource}
    where m.tenant_id = ${session.tenantId} and m.id = any(${ids}::text[])`.execute(tx)).rows;
  return agents.redact(tx, session, rows.map(toMessage));
}

interface DmRow {
  id: string; tenant_id: string; kind: 'pair' | 'group'; user_a: string | null; user_b: string | null;
  group_members: string[]; created_at: Date; last_message_at: Date | null; peer_left: boolean;
}
const dmColumns = sql`id, tenant_id, kind, user_a, user_b, created_at, last_message_at,
  coalesce((select array_agg(m.user_id order by m.user_id) from dm_members m
    where m.tenant_id = dm_conversations.tenant_id and m.dm_id = dm_conversations.id), '{}') as group_members,
  not br_dm_peer_present(tenant_id, id) as peer_left`;

function toDm(row: DmRow): Dm {
  return dmRecord.parse({
    id: row.id, tenant_id: row.tenant_id, kind: row.kind,
    member_ids: row.kind === 'group' ? row.group_members : [row.user_a, row.user_b],
    created_at: iso(row.created_at), last_message_at: iso(row.last_message_at), peer_left: row.peer_left,
  });
}

export async function readDms(tx: DbTransaction, session: DbSession, dmId?: string): Promise<Dm[]> {
  const rows = await sql<DmRow>`select ${dmColumns} from dm_conversations
    where tenant_id = ${session.tenantId} ${dmId ? sql`and id = ${dmId}` : sql``}
    order by coalesce(last_message_at, created_at) desc, id`.execute(tx);
  return rows.rows.map(toDm);
}

interface DmMessageRow {
  id: string; dm_id: string; seq: string; body: string; author_id: string; created_at: Date; edited_at: Date | null;
  deleted_at: Date | null; deleted_by: 'author' | 'admin' | null; files_expired: number;
}
const dmMessageColumns = sql`id, dm_id, seq, body, author_id, created_at, edited_at, deleted_at, deleted_by, files_expired`;

function toDmMessage(row: DmMessageRow, files: DmFile[] = []): DmMessage {
  return dmMessageRecord.parse({
    id: row.id, dm_id: row.dm_id, body: row.body, author_id: row.author_id,
    created_at: iso(row.created_at), edited_at: iso(row.edited_at),
    deleted_at: iso(row.deleted_at), deleted_by: row.deleted_by, files,
    files_expired: row.deleted_at ? 0 : row.files_expired,
  });
}

interface DmFileRow { id: string; message_id: string | null; name: string; mime_type: AttachmentType; size: number }
const dmFileColumns = sql`id, message_id, name, mime_type, size`;
const toDmFile = (row: DmFileRow): DmFile => dmFile.parse({ id: row.id, name: row.name, mime_type: row.mime_type, size: row.size });

async function dmFilesOf(tx: DbTransaction, session: DbSession, messageIds: string[]) {
  const byMessage = new Map<string, DmFile[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = (await sql<DmFileRow>`select ${dmFileColumns} from dm_files
    where tenant_id = ${session.tenantId} and message_id = any(${messageIds}::text[]) order by created_at, id`.execute(tx)).rows;
  for (const row of rows) {
    if (!row.message_id) continue;
    byMessage.set(row.message_id, [...(byMessage.get(row.message_id) ?? []), toDmFile(row)]);
  }
  return byMessage;
}

async function toDmMessages(tx: DbTransaction, session: DbSession, rows: DmMessageRow[]) {
  const files = await dmFilesOf(tx, session, rows.filter((row) => !row.deleted_at).map((row) => row.id));
  return withRefs(tx, session, 'dm', rows.map((row) => toDmMessage(row, files.get(row.id))));
}

export function previousBodyHmac(pepper: string, tenantId: string, body: string) {
  const key = createHmac('sha256', pepper).update('s6p-09a dm edit\0' + tenantId).digest();
  return createHmac('sha256', key).update(body).digest('hex');
}

export async function redactDm(tx: DbTransaction, session: DbSession, agents: AgentAccess, messages: DmMessage[]) {
  const redacted = await agents.redact(tx, session, messages.map((message) => ({ ...message, via_agent_id: null })));
  return redacted.map((message) => dmMessageRecord.parse(message));
}

export async function readDmMessagesById(tx: DbTransaction, session: DbSession, agents: AgentAccess, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = (await sql<DmMessageRow>`select ${dmMessageColumns} from dm_messages
    where tenant_id = ${session.tenantId} and id = any(${ids}::text[])`.execute(tx)).rows;
  return redactDm(tx, session, agents, rows.map(row => toDmMessage(row)));
}

export async function readDmMessage(tx: DbTransaction, session: DbSession, messageId: string, agents: AgentAccess) {
  const row = (await sql<DmMessageRow>`select ${dmMessageColumns} from dm_messages
    where tenant_id = ${session.tenantId} and id = ${messageId}`.execute(tx)).rows.at(0);
  return row ? (await redactDm(tx, session, agents, await toDmMessages(tx, session, [row])))[0] ?? null : null;
}

interface UnreadRow {
  scope: 'channel' | 'dm'; conversation_id: string; unread_count: number; mention_count: number;
  last_read_message_id: string | null;
}

// Unread counts exclude the caller's own messages. Mentions count only for channel members.
// Without a conversation id: every channel the caller belongs to and every direct message.
// A channel message m is unread for the caller when its seq is past both the channel position (rp) and the
// position of m's own topic. Requires aliases m (messages) and rp (read_positions, scope channel).
const channelUnread = sql`m.seq > greatest(coalesce(rp.last_read_seq, 0), coalesce((select t.last_read_seq
    from topic_read_positions t where t.tenant_id = m.tenant_id and t.user_id = br_user()
      and t.channel_id = m.channel_id and t.topic = m.topic), 0))
  and m.author_id <> br_user() and m.deleted_at is null`;

export async function readUnread(
  tx: DbTransaction, session: DbSession, only?: { scope: 'channel' | 'dm'; id: string },
): Promise<UnreadEntry[]> {
  const tenant = session.tenantId;
  const channels = only?.scope === 'dm' ? [] : (await sql<UnreadRow>`select 'channel' as scope, c.id as conversation_id,
      rp.last_read_message_id,
      (select count(*)::int from messages m where m.tenant_id = c.tenant_id and m.channel_id = c.id
        and ${channelUnread}) as unread_count,
      (select count(*)::int from message_mentions mm join messages m
          on m.tenant_id = mm.tenant_id and m.id = mm.message_id
        where mm.tenant_id = c.tenant_id and mm.channel_id = c.id and mm.user_id = br_user()
          and m.kind = 'user' and ${channelUnread}) as mention_count
    from channels c
    left join read_positions rp on rp.tenant_id = c.tenant_id and rp.user_id = br_user()
      and rp.scope = 'channel' and rp.conversation_id = c.id
    where c.tenant_id = ${tenant}
      and ${only ? sql`c.id = ${only.id}` : sql`br_channel_role(c.tenant_id, c.id) is not null`}
    order by c.id`.execute(tx)).rows;
  const dms = only?.scope === 'channel' ? [] : (await sql<UnreadRow>`select 'dm' as scope, d.id as conversation_id,
      rp.last_read_message_id,
      (select count(*)::int from dm_messages m where m.tenant_id = d.tenant_id and m.dm_id = d.id
        and m.seq > coalesce(rp.last_read_seq, 0) and m.author_id <> br_user() and m.deleted_at is null) as unread_count,
      0 as mention_count
    from dm_conversations d
    left join read_positions rp on rp.tenant_id = d.tenant_id and rp.user_id = br_user()
      and rp.scope = 'dm' and rp.conversation_id = d.id
    where d.tenant_id = ${tenant} ${only ? sql`and d.id = ${only.id}` : sql``}
    order by d.id`.execute(tx)).rows;
  return [...channels, ...dms].map((row) => unreadEntry.parse(row));
}

// ---- Access -------------------------------------------------------------------

/** The channel's visibility and the caller's role in it, or undefined when the caller cannot see it. */
async function channelSeen(tx: DbTransaction, session: DbSession, channelId: string) {
  return (await sql<{ visibility: 'public' | 'private'; role: 'owner' | 'member' | null }>`select visibility,
      br_channel_role(tenant_id, id) as role from channels
    where tenant_id = ${session.tenantId} and id = ${channelId} and br_can_read_channel(tenant_id, id)`.execute(tx)).rows.at(0);
}

async function channelAccess(tx: DbTransaction, session: DbSession, channelId: string) {
  const row = await channelSeen(tx, session, channelId);
  if (!row) throw new ApiError('NOT_FOUND');
  return row;
}

async function dmAccess(tx: DbTransaction, session: DbSession, dmId: string) {
  const dm = (await readDms(tx, session, dmId)).at(0);
  if (!dm) throw new ApiError('NOT_FOUND');
  return dm;
}

async function dmWritable(tx: DbTransaction, session: DbSession, dmId: string) {
  const dm = await dmAccess(tx, session, dmId);
  if (dm.peer_left) throw new ApiError('DM_PEER_LEFT');
  return dm;
}

async function openGroupDm(tx: DbTransaction, session: DbSession, audit: Audit, userIds: readonly string[]) {
  const others = [...new Set(userIds)].filter((userId) => userId !== session.userId);
  if (others.length < dmGroupMinPeople - 1 || others.length > dmGroupMaxPeople - 1) throw new ApiError('BAD_REQUEST');
  const known = await tenantMembers(tx, session.tenantId, others);
  if (others.some((userId) => !known.has(userId))) throw new ApiError('NOT_FOUND');
  const opened = (await sql<{ dm_id: string; created: boolean }>`select dm_id, created
    from br_dm_group_open(${others}::text[])`.execute(tx)).rows.at(0);
  if (!opened) throw new Error('Group DM was not opened');
  // The same rule as a new channel: a new conversation with others in it waits while the caller's Computer Use may run.
  // The refusal rolls back the rows just written; one that existed already opens nothing new.
  if (opened.created) await refuseWhileComputerUse(tx, session);
  if (opened.created) {
    await recordEvent(tx, session, 'dm', opened.dm_id, 'created', {});
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dm.created', objectId: opened.dm_id });
    await notify(tx, { tenant_id: session.tenantId, scope: 'dm', conversation_id: opened.dm_id, kind: 'dm.created' });
  }
  const dm = (await readDms(tx, session, opened.dm_id)).at(0);
  if (!dm) throw new Error('Group DM is not readable by its person');
  return [opened.created ? 201 : 200, dm] as const;
}

async function cursorSeq(tx: DbTransaction, session: DbSession, table: 'messages' | 'dm_messages', column: 'channel_id' | 'dm_id', conversationId: string, messageId: string | undefined) {
  if (!messageId) return undefined;
  const row = (await sql<{ seq: string }>`select seq from ${sql.table(table)} where tenant_id = ${session.tenantId}
    and ${sql.ref(column)} = ${conversationId} and id = ${messageId}`.execute(tx)).rows.at(0);
  if (!row) throw new ApiError('BAD_REQUEST');
  return row.seq;
}

// Pages are returned oldest → newest. Without a cursor the newest page is returned.
function pageQuery(before: string | undefined, after: string | undefined, limit: number) {
  const fetch = limit + 1;
  if (after !== undefined) return { where: sql`and seq > ${after}`, order: sql`seq asc`, fetch, reverse: false };
  return { where: before !== undefined ? sql`and seq < ${before}` : sql``, order: sql`seq desc`, fetch, reverse: true };
}

function finishPage<T>(rows: T[], limit: number, reverse: boolean) {
  const has_more = rows.length > limit;
  const page = rows.slice(0, limit);
  return { items: reverse ? page.reverse() : page, has_more };
}

async function markPosition(
  tx: DbTransaction, session: DbSession, scope: 'channel' | 'dm', conversationId: string, messageId: string, seq: string,
) {
  // The position only moves forward; an older message id leaves it unchanged.
  await sql`insert into read_positions (tenant_id, user_id, scope, conversation_id, last_read_seq, last_read_message_id)
    values (${session.tenantId}, ${session.userId}, ${scope}, ${conversationId}, ${seq}, ${messageId})
    on conflict (tenant_id, user_id, scope, conversation_id) do update
      set last_read_seq = excluded.last_read_seq, last_read_message_id = excluded.last_read_message_id, updated_at = now()
      where read_positions.last_read_seq < excluded.last_read_seq`.execute(tx);
}

// ---- Routes -------------------------------------------------------------------

export interface ChatServices {
  agents: AgentAccess; sync: AuthzSync; orchestrator?: Orchestrator; pepper: string;
  readLimiter: RateLimiter;
  uploadLimiter: RateLimiter;
  withDenialAudit: WithDenialAudit;
  staff?: typeof routeStaffRequest;
  staffTargets?: typeof staffTargets;
}

export async function memberException(tx: DbTransaction, session: DbSession, channelId: string, userId: string,
  refusal = '對方的身分讀不到這個頻道的等級；要加入，請主要管理員用例外加入。') {
  const fits = (await sql<{ ok: boolean }>`select br_channel_member_level_ok(${session.tenantId}, ${channelId},
    ${userId}, false) as ok`.execute(tx)).rows.at(0)?.ok === true;
  if (fits) return false;
  const admin = (await sql<{ ok: boolean }>`select br_is_workspace_admin() as ok`.execute(tx)).rows.at(0)?.ok === true;
  if (!admin) throw new ApiError('FORBIDDEN', refusal);
  return true;
}

/**
 * The channel's owner adds somebody whose tier reads its level, who is not in it yet. Nothing else: no exception, no
 * adding through the workspace admin. A channel the caller may not see answers like one that does not exist.
 */
export async function requirePlainAdd(tx: DbTransaction, session: DbSession, channelId: string, userId: string) {
  const access = await channelAccess(tx, session, channelId);
  const unit = (await sql<{ unit_id: string | null }>`select unit_id from channels
    where tenant_id = ${session.tenantId} and id = ${channelId}`.execute(tx)).rows.at(0)?.unit_id;
  if (unit) throw new ApiError('UNIT_CHANNEL');
  if (access.role !== 'owner') throw new ApiError('FORBIDDEN', '只有頻道擁有者可以把人加進這個頻道。');
  if (!(await tenantMembers(tx, session.tenantId, [userId])).has(userId)) throw new ApiError('CONFLICT');
  if ((await sql`select 1 from channel_members where tenant_id = ${session.tenantId} and channel_id = ${channelId}
    and user_id = ${userId}`.execute(tx)).rows.length > 0) throw new ApiError('CONFLICT', '對方已經在這個頻道裡。');
  const fits = (await sql<{ ok: boolean }>`select br_channel_member_level_ok(${session.tenantId}, ${channelId},
    ${userId}, false) as ok`.execute(tx)).rows.at(0)?.ok === true;
  if (!fits) throw new ApiError('FORBIDDEN', '對方的身分讀不到這個頻道的等級。');
}

/** Adds one person to a channel. 201 when they are new: the caller then flushes the channel after the commit. */
export async function addChannelMember(tx: DbTransaction, session: DbSession, { audit, sync }: { audit: Audit; sync: AuthzSync },
  channelId: string, userId: string, { plain = false }: { plain?: boolean } = {}) {
  if (userId !== session.userId) await refuseWhileComputerUse(tx, session);
  const access = await channelSeen(tx, session, channelId);
  const unitChannel = access && (await sql<{ unit_id: string | null }>`select unit_id from channels
    where tenant_id = ${session.tenantId} and id = ${channelId}`.execute(tx)).rows.at(0);
  if (unitChannel?.unit_id) throw new ApiError('UNIT_CHANNEL');
  if (plain) await requirePlainAdd(tx, session, channelId, userId);
  const self = userId === session.userId;
  const canJoin = access !== undefined && self && (access.role !== null ||
    (access.visibility === 'public' && await sync.canJoinPublic(tx, session, channelId)));
  let inserted: { joined_at: Date; role: 'owner' | 'member' } | undefined;
  let row: typeof inserted;
  let exception = false;
  if (access?.role !== 'owner' && !canJoin) {
    const viaAdmin = !self && (await tenantMembers(tx, session.tenantId, [userId])).has(userId)
      ? (await sql<{ member_role: 'owner' | 'member'; member_joined_at: Date; inserted: boolean }>`select member_role,
          member_joined_at, inserted from br_admin_add_channel_exception(${channelId}, ${userId})`.execute(tx)).rows.at(0)
      : undefined;
    if (!viaAdmin) throw new ApiError(access ? 'FORBIDDEN' : 'NOT_FOUND');
    row = { role: viaAdmin.member_role, joined_at: viaAdmin.member_joined_at };
    if (viaAdmin.inserted) [inserted, exception] = [row, true];
  } else {
    if (!(await tenantMembers(tx, session.tenantId, [userId])).has(userId)) throw new ApiError('BAD_REQUEST');
    // Already in (an exception row too): answered as before, 200, without asking again.
    const already = (await sql`select 1 from channel_members where tenant_id = ${session.tenantId}
      and channel_id = ${channelId} and user_id = ${userId}`.execute(tx)).rows.length > 0;
    exception = !already && !plain && await memberException(tx, session, channelId, userId);
    inserted = (await sql<{ joined_at: Date; role: 'owner' | 'member' }>`insert into channel_members
        (tenant_id, channel_id, user_id, role, exception)
        values (${session.tenantId}, ${channelId}, ${userId}, 'member', ${exception})
      on conflict do nothing returning role, joined_at`.execute(tx)).rows.at(0);
    row = inserted ?? (await sql<{ joined_at: Date; role: 'owner' | 'member' }>`select role, joined_at
      from channel_members where tenant_id = ${session.tenantId} and channel_id = ${channelId} and user_id = ${userId}`
      .execute(tx)).rows.at(0);
  }
  if (inserted) {
    await recordEvent(tx, session, 'channel_member', channelId, 'created', { user_id: userId, role: 'member' });
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'channel.member_added', objectId: channelId,
      metadata: { conversation_id: channelId, member_id: userId, ...(exception ? { exception: true as const } : {}) },
    });
    await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'channel.member_added', user_id: userId });
    await sync.markPending(tx, session.tenantId, [{ type: 'channel', id: channelId }]);
  }
  if (!row) throw new Error('Channel member is not readable after insert');
  return [inserted ? 201 : 200, channelMemberRecord.parse({
    channel_id: channelId, user_id: userId, role: row.role, joined_at: iso(row.joined_at),
  })] as const;
}

/**
 * Takes one person out of a plain channel: the person leaves, or the owner takes out a plain member. A department or
 * project channel changes through its unit (UNIT_CHANNEL). The last owner cannot leave. Policy channel_member_leave
 * (203) holds the same rule in the database: a delete it refuses removes no row, which is a 403 here. The caller
 * flushes the channel after the commit, so the person's reads end with it.
 */
export async function removeChannelMember(tx: DbTransaction, session: DbSession,
  { audit, sync, orchestrator }: { audit: Audit; sync: AuthzSync; orchestrator?: Orchestrator },
  channelId: string, userId: string) {
  const access = await channelAccess(tx, session, channelId);
  const channel = (await sql<{ name: string; unit_id: string | null }>`select name, unit_id from channels
    where tenant_id = ${session.tenantId} and id = ${channelId}`.execute(tx)).rows.at(0);
  if (!channel) throw new ApiError('NOT_FOUND');
  if (channel.unit_id) throw new ApiError('UNIT_CHANNEL');
  const self = userId === session.userId;
  // Removal only narrows access, so it does not wait for Computer Use (refuseWhileComputerUse guards changes that open it).
  if (!self && access.role !== 'owner') throw new ApiError('FORBIDDEN', '只有頻道擁有者可以把人移出這個頻道。');
  // One change to a channel's members at a time, so two owners leaving together cannot leave it without one.
  await sql`select pg_advisory_xact_lock(hashtextextended(${'channel-members:' + session.tenantId + ':' + channelId}, 0))`
    .execute(tx);
  const target = (await sql<{ role: 'owner' | 'member' }>`select role from channel_members
    where tenant_id = ${session.tenantId} and channel_id = ${channelId} and user_id = ${userId}`.execute(tx)).rows.at(0);
  if (!target) throw new ApiError('NOT_FOUND');
  if (!self && target.role !== 'member') throw new ApiError('FORBIDDEN', '頻道擁有者不能被別人移出。');
  if (self && target.role === 'owner') {
    const owners = (await sql<{ n: string }>`select count(*) as n from channel_members where tenant_id = ${session.tenantId}
      and channel_id = ${channelId} and role = 'owner'`.execute(tx)).rows.at(0);
    if (Number(owners?.n ?? 0) <= 1) {
      throw new ApiError('CONFLICT', '你是這個頻道唯一的擁有者，不能直接退出。頻道要先有另一位擁有者，你才能退出。');
    }
  }
  const removed = (await sql<{ user_id: string }>`delete from channel_members where tenant_id = ${session.tenantId}
    and channel_id = ${channelId} and user_id = ${userId} returning user_id`.execute(tx)).rows.at(0);
  if (!removed) throw new ApiError('FORBIDDEN');
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'channel.member_removed', objectId: channelId,
    metadata: { conversation_id: channelId, member_id: userId },
  });
  await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'channel.member_removed', user_id: userId });
  if (!self) {
    const text = `你已被移出頻道「${channel.name}」，之後不會再收到這個頻道的訊息。`;
    if (orchestrator) await notifyPeople(tx, orchestrator, session, [userId], text);
    else await staffNoticePlain(tx, session.tenantId, [userId], text, session.userId);
  }
  await sync.markPending(tx, session.tenantId, [{ type: 'channel', id: channelId }]);
}

export function chatRoutes(db: Db, audit: Audit, {
  agents, sync, orchestrator, pepper, staff, staffTargets: targetsOf, readLimiter, uploadLimiter, withDenialAudit,
}: ChatServices, options: ChatOptions = {}) {
  const limiters = { ...defaultRateLimits(), ...options.rateLimits };
  limiters.read = readLimiter;
  limiters.upload = uploadLimiter;
  const chat = new Hono<{ Variables: { session: DbSession } }>();
  const run = <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) => withSession(db, session, operation);
  const param = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };
  const takeSlot = (bucket: RateBucket, session: DbSession) => {
    if (!limiters[bucket].take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };

  // ---- Channels

  chat.get('/channels', async (c) => {
    const items = await run(c.get('session'), (tx) => readChannels(tx, c.get('session')));
    return c.json(channelList.parse({ items }));
  });

  chat.post('/channels', async (c) => {
    const input = await parse(c.req.raw, channelCreate);
    const session = c.get('session');
    takeSlot('create', session);
    const id = 'chn_' + randomUUID();
    const channel = await run(session, async (tx) => {
      await sync.require(tx, session, 'create_channel');
      if (!await sync.check(tx, session, `read_${input.data_level}`)) {
        throw new ApiError('FORBIDDEN', '你不能建立比自己等級高的頻道。');
      }
      const extra = [...new Set(input.member_ids)].filter((userId) => userId !== session.userId);
      const known = await tenantMembers(tx, session.tenantId, extra);
      if (extra.some((userId) => !known.has(userId))) throw new ApiError('BAD_REQUEST');
      // The same rule as addChannelMember: someone else put in waits while the caller's Computer Use may run.
      if (extra.length > 0) await refuseWhileComputerUse(tx, session);
      await sql`insert into channels (id, tenant_id, name, description, visibility, data_level, created_by)
        values (${id}, ${session.tenantId}, ${input.name}, ${input.description}, ${input.visibility}, ${input.data_level},
          ${session.userId})`
        .execute(tx);
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${session.tenantId}, ${id}, ${session.userId}, 'owner')`.execute(tx);
      await recordEvent(tx, session, 'channel', id, 'created', { visibility: input.visibility, data_level: input.data_level, member_count: extra.length + 1 });
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'channel.created', objectId: id });
      for (const userId of extra) {
        const exception = await memberException(tx, session, id, userId);
        await sql`insert into channel_members (tenant_id, channel_id, user_id, role, exception)
          values (${session.tenantId}, ${id}, ${userId}, 'member', ${exception})`.execute(tx);
        await recordEvent(tx, session, 'channel_member', id, 'created', { user_id: userId, role: 'member' });
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'channel.member_added', objectId: id,
          metadata: { conversation_id: id, member_id: userId, ...(exception ? { exception: true as const } : {}) },
        });
        await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: id, kind: 'channel.member_added', user_id: userId });
      }
      // Channel members are OpenFGA subjects of team agent use lists.
      await sync.markPending(tx, session.tenantId, [{ type: 'channel', id }]);
      const created = (await readChannels(tx, session, id)).at(0);
      if (!created) throw new Error('Created channel is not readable by its creator');
      return created;
    });
    await sync.flush(session.tenantId, [{ type: 'channel', id }]);
    return c.json(channel, 201);
  });

  chat.get('/channels/:id', async (c) => {
    const session = c.get('session');
    const channel = (await run(session, (tx) => readChannels(tx, session, param(c.req.param('id'))))).at(0);
    if (!channel) throw new ApiError('NOT_FOUND');
    return c.json(channel);
  });

  // This route uses the web session router. Bearer credentials are reserved for separate Bridge routes.
  chat.patch('/channels/:id/agent-auto-speak', async (c) => {
    if (/^Bearer\s/i.test(c.req.header('authorization') ?? '')) throw new ApiError('UNAUTHORIZED');
    const session = c.get('session');
    takeSlot('member', session);
    const channelId = param(c.req.param('id'));
    const { enabled } = await parse(c.req.raw, channelAgentAutoSpeakUpdate);
    const channel = await run(session, async (tx) => {
      const access = await channelAccess(tx, session, channelId);
      if (access.role !== 'owner') throw new ApiError('FORBIDDEN');
      if (enabled) await refuseWhileComputerUse(tx, session);
      const { outcome } = (await sql<{ outcome: string }>`select br_set_channel_agent_auto_speak(${channelId}, ${enabled}) as outcome`
        .execute(tx)).rows[0];
      if (outcome === 'forbidden') throw new ApiError('FORBIDDEN');
      if (outcome === 'guest_present') throw new ApiError('guest_present');
      if (outcome === 'changed') {
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'channel.agent_auto_speak_changed', objectId: channelId,
          metadata: { from: enabled ? 'off' : 'on', to: enabled ? 'on' : 'off' },
        });
        await notify(tx, {
          tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'channel.agent_auto_speak_changed',
        });
      } else if (outcome !== 'unchanged') {
        throw new Error('Unknown channel automatic speech update outcome');
      }
      const updated = (await readChannels(tx, session, channelId)).at(0);
      if (!updated) throw new ApiError('NOT_FOUND');
      return updated;
    });
    return c.json(channel);
  });

  chat.get('/channels/:id/members', async (c) => {
    const session = c.get('session');
    const channelId = param(c.req.param('id'));
    const rows = await run(session, async (tx) => {
      await channelAccess(tx, session, channelId);
      return (await sql<{ channel_id: string; user_id: string; role: 'owner' | 'member'; joined_at: Date }>`select
          channel_id, user_id, role, joined_at from channel_members
        where tenant_id = ${session.tenantId} and channel_id = ${channelId} order by joined_at, user_id`.execute(tx)).rows;
    });
    return c.json(channelMemberList.parse({ items: rows.map((row) => ({ ...row, joined_at: iso(row.joined_at) })) }));
  });

  chat.post('/channels/:id/members', async (c) => {
    const session = c.get('session');
    takeSlot('member', session);
    const channelId = param(c.req.param('id'));
    const { user_id: userId } = await parse(c.req.raw, channelMemberAdd);
    // When Postgres ends the transaction for a deadlock, nothing of it is left: it runs once more from the start.
    const [status, member] = await retryDeadlockOnce(() =>
      run(session, (tx) => addChannelMember(tx, session, { audit, sync }, channelId, userId)));
    if (status === 201) await sync.flush(session.tenantId, [{ type: 'channel', id: channelId }]);
    return c.json(member, status);
  });

  chat.delete('/channels/:id/members/:userId', async (c) => {
    const session = c.get('session');
    takeSlot('member', session);
    const channelId = param(c.req.param('id'));
    const userId = param(c.req.param('userId'));
    await run(session, (tx) => removeChannelMember(tx, session, { audit, sync, orchestrator }, channelId, userId));
    await sync.flush(session.tenantId, [{ type: 'channel', id: channelId }]);
    return c.body(null, 204);
  });

  chat.get('/channels/:id/topics', async (c) => {
    const session = c.get('session');
    const channelId = param(c.req.param('id'));
    const rows = await run(session, async (tx) => {
      await channelAccess(tx, session, channelId);
      return (await sql<{ topic: string; message_count: number; unread_count: number; last_message_at: Date }>`select
          m.topic, count(*)::int as message_count,
          (count(*) filter (where ${channelUnread}))::int as unread_count,
          max(m.created_at) as last_message_at
        from messages m
        left join read_positions rp on rp.tenant_id = m.tenant_id and rp.user_id = br_user()
          and rp.scope = 'channel' and rp.conversation_id = m.channel_id
        where m.tenant_id = ${session.tenantId} and m.channel_id = ${channelId}
        group by m.topic order by max(m.seq) desc`.execute(tx)).rows;
    });
    return c.json(topicList.parse({ items: rows.map((row) => ({ ...row, last_message_at: iso(row.last_message_at) })) }));
  });

  chat.get('/channels/:id/messages', async (c) => {
    const query = messageListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const channelId = param(c.req.param('id'));
    const { topic, before, after, limit } = query.data;
    const page = await run(session, async (tx) => {
      await channelAccess(tx, session, channelId);
      const shape = pageQuery(
        await cursorSeq(tx, session, 'messages', 'channel_id', channelId, before),
        await cursorSeq(tx, session, 'messages', 'channel_id', channelId, after), limit);
      // br-allow-summary-details: 頻道訊息分頁只回給讀的人，agents.redact 依他能不能用該 Agent 決定給不給詳情
      const rows = (await sql<MessageRow>`select ${messageColumns} from ${channelMessageSource}
        where m.tenant_id = ${session.tenantId} and m.channel_id = ${channelId}
          ${topic === undefined ? sql`` : sql`and m.topic = ${topic}`} ${shape.where}
        order by ${shape.order} limit ${shape.fetch}`.execute(tx)).rows;
      return finishPage(await agents.redact(tx, session, await withRefs(tx, session, 'channel', rows.map(toMessage))), limit,
        shape.reverse);
    });
    return c.json(messagePage.parse(page));
  });

  chat.post('/channels/:id/messages', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const channelId = param(c.req.param('id'));
    const input = await parse(c.req.raw, messageCreate);
    const fileIds = input.file_ids;
    const cloudStarts: string[] = [];
    const answer: { status: 200 | 201 } = { status: 201 };
    const message = await run(session, async (tx) => {
      const access = await channelAccess(tx, session, channelId);
      if (!access.role) throw new ApiError('FORBIDDEN');
      if (input.topic.startsWith(messageRemovedStoredLabel) && (await sql`select 1 from messages where tenant_id = ${session.tenantId}
        and channel_id = ${channelId} and topic = ${input.topic} limit 1`.execute(tx)).rows.length === 0) {
        throw new ApiError('BAD_REQUEST', '主題名稱不能以「' + messageRemovedStoredLabel + '」開頭。');
      }
      const mentionedIds = [...new Set([...input.body.matchAll(agentMentionPattern)].flatMap(match => match.slice(2, 3)))];
      // Only text that goes to an Agent; what people write to each other is theirs.
      if (mentionedIds.length > 0) orchestrator?.refuseSecret(input.body, keyRefusalMessages.sent);
      const sentId = input.client_key ? await sentBefore(tx, session, 'channel', channelId, input.client_key, input) : undefined;
      if (sentId) {
        const sent = await readMessage(tx, session, sentId, agents);
        if (!sent) throw new Error('A sent message is not readable by its author');
        // Started only after the first send was stored, so a server that stopped in between never did.
        if (orchestrator) cloudStarts.push(...await queuedCloudTasks(tx, session, sentId));
        answer.status = 200;
        return sent;
      }
      await checkRefs(tx, session, input.refs);
      const ownStaff = orchestrator && staff && mentionedIds.length > 0 ? (await sql<{ id: string }>`select id from agents
        where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and kind = 'staff'
          and id = any(${mentionedIds}::text[])`.execute(tx)).rows.at(0)?.id : undefined;
      if (orchestrator && mentionedIds.length > 0) {
        await lockChannels(tx, session, [channelId]);
        const looked = new Set(mentionedIds.slice(0, 50));
        await orchestrator.lockDependents(tx, session, [], ownStaff && targetsOf
          ? await targetsOf(orchestrator, tx, session, { body: input.body, actionLevel: defaultActionCeiling.channel, channel: true })
          : (await agents.usable(tx, session, 'team')).filter((agent) => looked.has(agent.id)).map((agent) => agent.id));
      }
      if (fileIds.length > 0) {
        const ready = (await sql<{ id: string }>`select id from channel_files where tenant_id = ${session.tenantId}
          and channel_id = ${channelId} and owner_id = ${session.userId} and message_id is null
          and id = any(${fileIds}::text[]) for update`.execute(tx)).rows;
        if (ready.length !== fileIds.length) throw new ApiError('BAD_REQUEST', dmFileRefusalMessage);
      }
      const id = await insertChannelMessage(tx, session, audit, {
        channelId, topic: input.topic, body: input.body, fileCount: fileIds.length, clientKey: input.client_key,
      });
      await writeRefs(tx, session, 'channel', id, input.refs);
      if (fileIds.length > 0) {
        await sql`update channel_files set message_id = ${id} where tenant_id = ${session.tenantId}
          and channel_id = ${channelId} and id = any(${fileIds}::text[])`.execute(tx);
      }
      const agentBody = fileIds.length > 0 ? input.body + '\n\n' + messageFilesForAgent(fileIds.length) : input.body;
      const thread = orchestrator && mentionedIds.length > 0
        ? await orchestrator.channelThread(tx, session, channelId, input.topic, id) : undefined;
      if (orchestrator && staff && ownStaff) {
        const routed = await staff(orchestrator, tx, session, {
          body: agentBody, actionLevel: defaultActionCeiling.channel, context: { message_ids: [], source_ids: [] }, thread,
          requestId: 'req_' + randomUUID(), channel: { channel_id: channelId, topic: input.topic, message_id: id },
        });
        cloudStarts.push(...routed.cloudStarts);
        // Mention dispatches already post their own thread summary; everything else the 幕僚 said (including every
        // auto pick) goes back to the thread, readable in full only by the author (via their 幕僚, agents.redact).
        const loose = routed.replies.filter((reply) => reply.thread).map((reply) => reply.body);
        if (loose.length > 0) {
          const asker = (await tx.selectFrom('user').select('name').where('id', '=', session.userId).executeTakeFirst())?.name ?? '';
          await insertChannelMessage(tx, session, audit, {
            channelId, topic: input.topic, body: asker + ' 的幕僚已回覆。', kind: 'agent_summary',
            agentSummary: { agentId: ownStaff, body: cutText(loose.join('\n'), 10000) },
          });
        }
      } else if (orchestrator) {
        const ids = mentionedIds.slice(0, 50);
        const requestId = 'req_' + randomUUID();
        let dispatched = 0;
        for (const agentId of ids) {
          if (dispatched >= maxFanOut) break;
          const found = await agents.levelOf(tx, session, agentId);
          if (found?.row.kind !== 'team') continue;
          dispatched += 1;
          const task = await orchestrator.dispatchDirect(tx, session, {
            agentId, body: agentBody, requestId,
            entry: { kind: 'channel', channel_id: channelId, topic: input.topic, message_id: id },
            actionLevel: defaultActionCeiling.channel,
            context: { message_ids: [], source_ids: [] }, thread, workOrigin: 'channel',
          });
          if (task.runtime === 'cloud' && task.status === 'queued') cloudStarts.push(task.id);
          await orchestrator.staffSay(tx, session, 'staff', '已收到一項頻道 Agent 工作。',
            { request_id: requestId, task_id: task.id }, { receipt: true });
        }
      }
      const created = await readMessage(tx, session, id, agents);
      if (!created) throw new Error('Created message is not readable by its author');
      return created;
    });
    for (const taskId of cloudStarts) orchestrator?.cloud.start(session, taskId);
    return c.json(message, answer.status);
  });

  chat.patch('/messages/:id', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const messageId = param(c.req.param('id'));
    const { body, refs } = await parse(c.req.raw, messageEdit);
    const message = await run(session, async (tx) => {
      const before = (await sql<{ channel_id: string; author_id: string; body: string; kind: Message['kind']; deleted_at: Date | null }>`select
          channel_id, author_id, body, kind, deleted_at
        from messages where tenant_id = ${session.tenantId} and id = ${messageId}`.execute(tx)).rows.at(0);
      if (!before) throw new ApiError('NOT_FOUND');
      if (before.author_id !== session.userId || before.kind !== 'user') throw new ApiError('FORBIDDEN');
      if (before.deleted_at !== null) throw new ApiError('CONFLICT', '這則訊息已由管理員移除，不能再編輯。');
      const locked = (await sql<{ body: string }>`select body from messages
        where tenant_id = ${session.tenantId} and id = ${messageId} for update`.execute(tx)).rows.at(0);
      if (!locked) throw new ApiError('NOT_FOUND');
      before.body = locked.body;
      const access = await channelAccess(tx, session, before.channel_id);
      if (!access.role) throw new ApiError('FORBIDDEN');
      if (await channelArchivedFor(tx, session, before.channel_id)) throw new ApiError('CHANNEL_ARCHIVED');
      // For an Agent: it is named in the new text, or this message gave one a task. The text is looked at first: most
      // edits hold no key, and the handoffs have no index for this.
      if (orchestrator?.holdsSecret(body) && (body.search(agentMentionPattern) >= 0 || (await sql`select 1 from handoffs
        where tenant_id = ${session.tenantId} and origin_user_id = ${session.userId} and body->'entry'->>'kind' = 'channel'
          and body->'entry'->>'message_id' = ${messageId} limit 1`.execute(tx)).rows.length > 0)) {
        throw new ApiError('KEY_IN_TEXT', keyRefusalMessages.edited);
      }
      await sql`insert into message_edits (tenant_id, message_id, channel_id, previous_body, editor_id)
        values (${session.tenantId}, ${messageId}, ${before.channel_id}, ${before.body}, ${session.userId})`.execute(tx);
      await sql`update messages set body = ${body}, edited_at = now()
        where tenant_id = ${session.tenantId} and id = ${messageId}`.execute(tx);
      if (refs !== undefined) {
        await checkRefs(tx, session, refs);
        await writeRefs(tx, session, 'channel', messageId, refs, true);
      }
      const mentioned = await addMentions(tx, session, before.channel_id, messageId, body);
      await recordEvent(tx, session, 'message', messageId, 'updated', {
        channel_id: before.channel_id, body_length: body.length, mention_count: mentioned,
      });
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'message.edited', objectId: messageId,
        metadata: { conversation_id: before.channel_id, mention_count: mentioned },
      });
      await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: before.channel_id, kind: 'message.edited', message_id: messageId });
      const edited = await readMessage(tx, session, messageId, agents);
      if (!edited) throw new Error('Edited message is not readable by its author');
      return edited;
    });
    return c.json(message);
  });

  chat.post('/channels/:id/read', async (c) => {
    const session = c.get('session');
    takeSlot('read', session);
    const channelId = param(c.req.param('id'));
    const { last_read_message_id: messageId, topic } = await parse(c.req.raw, markRead);
    const entry = await run(session, async (tx) => {
      await channelAccess(tx, session, channelId);
      const target = (await sql<{ seq: string; topic: string }>`select seq, topic from messages
        where tenant_id = ${session.tenantId} and channel_id = ${channelId} and id = ${messageId}`.execute(tx)).rows.at(0);
      if (!target) throw new ApiError('BAD_REQUEST');
      if (topic === undefined) {
        await markPosition(tx, session, 'channel', channelId, messageId, target.seq);
      } else {
        // Topic view: only this topic moves; the message must belong to it.
        if (target.topic !== topic) throw new ApiError('BAD_REQUEST');
        await sql`insert into topic_read_positions (tenant_id, user_id, channel_id, topic, last_read_seq, last_read_message_id)
          values (${session.tenantId}, ${session.userId}, ${channelId}, ${topic}, ${target.seq}, ${messageId})
          on conflict (tenant_id, user_id, channel_id, topic) do update
            set last_read_seq = excluded.last_read_seq, last_read_message_id = excluded.last_read_message_id, updated_at = now()
            where topic_read_positions.last_read_seq < excluded.last_read_seq`.execute(tx);
      }
      await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'read.changed', user_id: session.userId });
      return (await readUnread(tx, session, { scope: 'channel', id: channelId }))[0];
    });
    return c.json(entry);
  });

  // ---- Direct messages

  chat.get('/dms', async (c) => {
    const session = c.get('session');
    return c.json(dmList.parse({ items: await run(session, (tx) => readDms(tx, session)) }));
  });

  chat.post('/dms', async (c) => {
    const session = c.get('session');
    takeSlot('create', session);
    const input = await parse(c.req.raw, dmOpen);
    if ('user_ids' in input) {
      const [status, dm] = await run(session, (tx) => openGroupDm(tx, session, audit, input.user_ids));
      return c.json(dm, status);
    }
    const other = input.user_id;
    if (other === session.userId) throw new ApiError('BAD_REQUEST');
    const [status, dm] = await run(session, async (tx) => {
      if (!(await tenantMembers(tx, session.tenantId, [other])).has(other)) throw new ApiError('NOT_FOUND');
      const [userA, userB] = [session.userId, other].sort() as [string, string];
      const id = 'dm_' + randomUUID();
      // No RETURNING: dm_read checks dm_members, which the AFTER INSERT trigger fills only once the row is in (087).
      const inserted = (await sql`insert into dm_conversations (id, tenant_id, user_a, user_b)
        values (${id}, ${session.tenantId}, ${userA}, ${userB}) on conflict do nothing`.execute(tx)).numAffectedRows === 1n;
      // As for a group DM: a new one waits while the caller's Computer Use may run, and the refusal rolls back the insert.
      if (inserted) await refuseWhileComputerUse(tx, session);
      if (inserted) {
        await recordEvent(tx, session, 'dm', id, 'created', {});
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dm.created', objectId: id });
        await notify(tx, { tenant_id: session.tenantId, scope: 'dm', conversation_id: id, kind: 'dm.created' });
      }
      const row = (await sql<DmRow>`select ${dmColumns} from dm_conversations
        where tenant_id = ${session.tenantId} and user_a = ${userA} and user_b = ${userB}`.execute(tx)).rows.at(0);
      if (!row) throw new Error('Direct message is not readable by its participant');
      return [inserted ? 201 : 200, toDm(row)] as const;
    });
    return c.json(dm, status);
  });

  chat.get('/dms/:id/messages', async (c) => {
    const query = dmMessageListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    const dmId = param(c.req.param('id'));
    const { before, after, ids, limit } = query.data;
    const page = await run(session, async (tx) => {
      await dmAccess(tx, session, dmId);
      if (ids) {
        const chosen = (await sql<DmMessageRow>`select ${dmMessageColumns} from dm_messages
          where tenant_id = ${session.tenantId} and dm_id = ${dmId} and id = any(${ids}::text[]) order by seq`.execute(tx)).rows;
        return { items: await redactDm(tx, session, agents, await toDmMessages(tx, session, chosen)), has_more: false };
      }
      const shape = pageQuery(
        await cursorSeq(tx, session, 'dm_messages', 'dm_id', dmId, before),
        await cursorSeq(tx, session, 'dm_messages', 'dm_id', dmId, after), limit);
      const rows = (await sql<DmMessageRow>`select ${dmMessageColumns} from dm_messages
        where tenant_id = ${session.tenantId} and dm_id = ${dmId} ${shape.where}
        order by ${shape.order} limit ${shape.fetch}`.execute(tx)).rows;
      return finishPage(await redactDm(tx, session, agents, await toDmMessages(tx, session, rows)), limit, shape.reverse);
    });
    return c.json(dmMessagePage.parse(page));
  });

  chat.post('/dms/:id/messages', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const dmId = param(c.req.param('id'));
    const input = await parse(c.req.raw, dmMessageCreate);
    const { body, file_ids: fileIds, refs, client_key: clientKey } = input;
    const answer: { status: 200 | 201 } = { status: 201 };
    const id = 'dmm_' + randomUUID();
    const message = await run(session, async (tx) => {
      await dmWritable(tx, session, dmId);
      const sentId = clientKey ? await sentBefore(tx, session, 'dm', dmId, clientKey, input) : undefined;
      if (sentId) {
        const sent = await readDmMessage(tx, session, sentId, agents);
        if (!sent) throw new Error('A sent direct message is not readable by its author');
        answer.status = 200;
        return sent;
      }
      await checkRefs(tx, session, refs);
      if (fileIds.length > 0) {
        const ready = (await sql<{ id: string }>`select id from dm_files where tenant_id = ${session.tenantId}
          and dm_id = ${dmId} and owner_id = ${session.userId} and message_id is null and id = any(${fileIds}::text[])
          for update`.execute(tx)).rows;
        if (ready.length !== fileIds.length) throw new ApiError('BAD_REQUEST', dmFileRefusalMessage);
      }
      const { seq } = (await sql<{ seq: string }>`update dm_conversations set last_seq = last_seq + 1, last_message_at = now()
        where tenant_id = ${session.tenantId} and id = ${dmId} returning last_seq as seq`.execute(tx)).rows[0] ?? {};
      if (!seq) throw new ApiError('NOT_FOUND');
      await sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id, client_key)
        values (${id}, ${session.tenantId}, ${dmId}, ${seq}, ${body}, ${session.userId}, ${clientKey ?? null})`.execute(tx);
      await writeRefs(tx, session, 'dm', id, refs);
      if (fileIds.length > 0) {
        await sql`update dm_files set message_id = ${id} where tenant_id = ${session.tenantId} and dm_id = ${dmId}
          and id = any(${fileIds}::text[])`.execute(tx);
      }
      await recordEvent(tx, session, 'dm_message', id, 'created', {
        dm_id: dmId, body_length: body.length, file_count: fileIds.length,
      });
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'dm_message.created', objectId: id,
        metadata: { conversation_id: dmId },
      });
      await notify(tx, { tenant_id: session.tenantId, scope: 'dm', conversation_id: dmId, kind: 'dm_message.created', message_id: id });
      const created = await readDmMessage(tx, session, id, agents);
      if (!created) throw new Error('Created direct message is not readable by its author');
      return created;
    });
    return c.json(message, answer.status);
  });


  /** The message the caller may change. Not readable (not in the DM, another company) → 404; someone else's → 403. */
  const ownDmMessage = async (tx: DbTransaction, session: DbSession, messageId: string) => {
    const row = (await sql<DmMessageRow>`select ${dmMessageColumns} from dm_messages
      where tenant_id = ${session.tenantId} and id = ${messageId}`.execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    if (row.author_id !== session.userId) throw new ApiError('FORBIDDEN');
    const locked = (await sql<DmMessageRow>`select ${dmMessageColumns} from dm_messages
      where tenant_id = ${session.tenantId} and id = ${messageId} for update`.execute(tx)).rows.at(0);
    if (!locked) throw new ApiError('NOT_FOUND');
    return locked;
  };
  const changedDmMessage = async (tx: DbTransaction, session: DbSession, messageId: string) => {
    const message = await readDmMessage(tx, session, messageId, agents);
    if (!message) throw new Error('A changed direct message is not readable by its author');
    return message;
  };

  chat.patch('/dm-messages/:id', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const messageId = param(c.req.param('id'));
    const { body, refs } = await parse(c.req.raw, dmMessageEdit);
    const message = await run(session, async (tx) => {
      const before = await ownDmMessage(tx, session, messageId);
      if (before.deleted_at) throw new ApiError('CONFLICT');
      await dmWritable(tx, session, before.dm_id);
      if (body === '') {
        const files = await dmFilesOf(tx, session, [messageId]);
        if (!files.get(messageId)?.length) throw new ApiError('BAD_REQUEST');
      }
      // The old text is not kept anywhere: only its keyed hash goes to the audit log.
      await sql`update dm_messages set body = ${body}, edited_at = now()
        where tenant_id = ${session.tenantId} and id = ${messageId}`.execute(tx);
      if (refs !== undefined) {
        await checkRefs(tx, session, refs);
        await writeRefs(tx, session, 'dm', messageId, refs, true);
      }
      await recordEvent(tx, session, 'dm_message', messageId, 'updated', { dm_id: before.dm_id, body_length: body.length });
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'dm_message.edited', objectId: messageId,
        metadata: { conversation_id: before.dm_id, previous_body_hmac: previousBodyHmac(pepper, session.tenantId, before.body) },
      });
      await notify(tx, { tenant_id: session.tenantId, scope: 'dm', conversation_id: before.dm_id, kind: 'dm_message.edited', message_id: messageId });
      return changedDmMessage(tx, session, messageId);
    });
    return c.json(message);
  });

  chat.delete('/dm-messages/:id', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const messageId = param(c.req.param('id'));
    const message = await run(session, async (tx) => {
      const before = await ownDmMessage(tx, session, messageId);
      // Deleting a tombstone again answers the same tombstone, with no new audit entry.
      if (before.deleted_at) return changedDmMessage(tx, session, messageId);
      const removed = await sql`delete from dm_files where tenant_id = ${session.tenantId} and message_id = ${messageId}`
        .execute(tx);
      const fileCount = Number(removed.numAffectedRows ?? 0n);
      await sql`update dm_messages set body = '', deleted_at = now(), deleted_by = 'author'
        where tenant_id = ${session.tenantId} and id = ${messageId}`.execute(tx);
      await recordEvent(tx, session, 'dm_message', messageId, 'updated', {
        dm_id: before.dm_id, deleted_by: 'author', file_count: fileCount,
      });
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'dm_message.deleted', objectId: messageId,
        metadata: { conversation_id: before.dm_id, file_count: fileCount },
      });
      await notify(tx, { tenant_id: session.tenantId, scope: 'dm', conversation_id: before.dm_id, kind: 'dm_message.deleted', message_id: messageId });
      return changedDmMessage(tx, session, messageId);
    });
    return c.json(message);
  });

  chat.post('/dms/:id/files', async (c) => {
    const session = c.get('session');
    takeSlot('upload', session);
    const dmId = param(c.req.param('id'));
    // A declared length over the limit is refused before reading; an undeclared one is capped by app.ts bodyLimit.
    if (Number(c.req.header('content-length') ?? 0) > attachmentUploadMaxBytes) throw new ApiError('PAYLOAD_TOO_LARGE');
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'multipart/form-data') throw new ApiError('BAD_REQUEST');
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw new ApiError('BAD_REQUEST');
    }
    const file = form.get('file');
    if (!(file instanceof File) || !attachmentName.safeParse(file.name).success) throw new ApiError('BAD_REQUEST');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const upload = await run(session, async (tx): Promise<DmFileUpload> => {
      await dmWritable(tx, session, dmId);
      const rejected = (rejection: 'too_large' | 'type' | 'empty') => dmFileUpload.parse({
        status: 'rejected', name: file.name, mime_type: cutText(file.type, 100), size: bytes.length, rejection,
      });
      if (bytes.length === 0) return rejected('empty');
      if (bytes.length > attachmentMaxBytes) return rejected('too_large');
      const type = attachmentTypeOf(bytes, file.type, file.name);
      if (!type) return rejected('type');
      await checkUploadRoom(tx, bytes.length);
      const id = 'att_' + randomUUID();
      await sql`insert into dm_files (id, tenant_id, dm_id, owner_id, name, mime_type, size, content)
        values (${id}, ${session.tenantId}, ${dmId}, ${session.userId}, ${file.name}, ${type}, ${bytes.length},
          ${Buffer.from(bytes)})`.execute(tx);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'dm_file.uploaded', objectId: id,
        metadata: { conversation_id: dmId, size: bytes.length },
      });
      return dmFileUpload.parse({ status: 'ready', id, name: file.name, mime_type: type, size: bytes.length });
    });
    return c.json(upload, 201);
  });

  chat.get('/dms/:id/files/:fileId', async (c) => {
    const session = c.get('session');
    takeSlot('read', session);
    const conversation = DmId.safeParse(c.req.param('id'));
    const file = AttachmentId.safeParse(c.req.param('fileId'));
    if (!conversation.success || !file.success) throw new ApiError('NOT_FOUND');
    const dmId = conversation.data;
    const fileId = file.data;
    const found = await withDenialAudit(session, { kind: 'dm_file', id: fileId, conversationId: dmId }, () => run(session, async (tx) => {
      await dmAccess(tx, session, dmId);
      // RLS: a sent file for both people, an unsent one for its uploader; a deleted message's files are gone.
      const row = (await sql<DmFileRow & { content: Buffer }>`select ${dmFileColumns}, content from dm_files
        where tenant_id = ${session.tenantId} and dm_id = ${dmId} and id = ${fileId}`.execute(tx)).rows.at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'dm_file.downloaded', objectId: fileId,
        metadata: { conversation_id: dmId, via: 'web' },
      });
      return row;
    }));
    return c.body(Uint8Array.from(found.content), 200, attachmentDownloadHeaders({ id: found.id, name: found.name, mime_type: found.mime_type }));
  });

  chat.delete('/dms/:id/files/:fileId', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const dmId = param(c.req.param('id'));
    const fileId = param(c.req.param('fileId'));
    await run(session, async (tx) => {
      await dmAccess(tx, session, dmId);
      const row = (await sql<DmFileRow & { owner_id: string }>`select ${dmFileColumns}, owner_id from dm_files
        where tenant_id = ${session.tenantId} and dm_id = ${dmId} and id = ${fileId}`.execute(tx)).rows.at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      // A sent file goes only with its message (delete the message); the other person's file is not theirs.
      if (row.message_id !== null) throw new ApiError('CONFLICT');
      if (row.owner_id !== session.userId) throw new ApiError('NOT_FOUND');
      const removed = await sql`delete from dm_files where tenant_id = ${session.tenantId} and id = ${fileId}
        and message_id is null`.execute(tx);
      if (Number(removed.numAffectedRows ?? 0n) === 0) throw new ApiError('CONFLICT');
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'dm_file.deleted', objectId: fileId,
        metadata: { conversation_id: dmId, file_count: 1 },
      });
    });
    return c.body(null, 204);
  });

  chat.post('/channels/:id/files', async (c) => {
    const session = c.get('session');
    takeSlot('upload', session);
    const channelId = param(c.req.param('id'));
    if (Number(c.req.header('content-length') ?? 0) > attachmentUploadMaxBytes) throw new ApiError('PAYLOAD_TOO_LARGE');
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'multipart/form-data') throw new ApiError('BAD_REQUEST');
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw new ApiError('BAD_REQUEST');
    }
    const file = form.get('file');
    if (!(file instanceof File) || !attachmentName.safeParse(file.name).success) throw new ApiError('BAD_REQUEST');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const upload = await run(session, async (tx): Promise<DmFileUpload> => {
      const access = await channelAccess(tx, session, channelId);
      if (!access.role) throw new ApiError('NOT_FOUND');
      // The row lock orders this upload and an archive: no file is stored that nobody can send.
      await lockChannels(tx, session, [channelId]);
      if (await channelArchivedFor(tx, session, channelId)) throw new ApiError('CHANNEL_ARCHIVED');
      const rejected = (rejection: 'too_large' | 'type' | 'empty') => dmFileUpload.parse({
        status: 'rejected', name: file.name, mime_type: cutText(file.type, 100), size: bytes.length, rejection,
      });
      if (bytes.length === 0) return rejected('empty');
      if (bytes.length > attachmentMaxBytes) return rejected('too_large');
      const type = attachmentTypeOf(bytes, file.type, file.name);
      if (!type) return rejected('type');
      await checkUploadRoom(tx, bytes.length);
      const id = 'att_' + randomUUID();
      await sql`insert into channel_files (id, tenant_id, channel_id, owner_id, name, mime_type, size, content)
        values (${id}, ${session.tenantId}, ${channelId}, ${session.userId}, ${file.name}, ${type}, ${bytes.length},
          ${Buffer.from(bytes)})`.execute(tx);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'channel_file.uploaded', objectId: id,
        metadata: { conversation_id: channelId, size: bytes.length },
      });
      return dmFileUpload.parse({ status: 'ready', id, name: file.name, mime_type: type, size: bytes.length });
    });
    return c.json(upload, 201);
  });

  // Download: whoever reads the channel's messages (RLS), with the read rate limit; anyone else 404.
  chat.get('/channels/:id/files/:fileId', async (c) => {
    const session = c.get('session');
    takeSlot('read', session);
    const channel = ChannelId.safeParse(c.req.param('id'));
    const file = AttachmentId.safeParse(c.req.param('fileId'));
    if (!channel.success || !file.success) throw new ApiError('NOT_FOUND');
    const channelId = channel.data;
    const fileId = file.data;
    const found = await withDenialAudit(session, { kind: 'channel_file', id: fileId, conversationId: channelId }, () => run(session, async (tx) => {
      await channelAccess(tx, session, channelId);
      const row = (await sql<{ id: string; name: string; mime_type: AttachmentType; content: Buffer; data_level: DataLevel }>`select f.id,
          f.name, f.mime_type, f.content, c.data_level from channel_files f
          join channels c on c.tenant_id = f.tenant_id and c.id = f.channel_id
        where f.tenant_id = ${session.tenantId} and f.channel_id = ${channelId} and f.id = ${fileId}`.execute(tx)).rows.at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'channel_file.downloaded', objectId: fileId,
        metadata: { conversation_id: channelId, data_level: row.data_level, via: 'web' },
      });
      return row;
    }));
    return c.body(Uint8Array.from(found.content), 200, attachmentDownloadHeaders({ id: found.id, name: found.name, mime_type: found.mime_type }));
  });

  // Delete: the uploader's own unsent file. A sent file goes only with its message (admin removal) or channel.
  chat.delete('/channels/:id/files/:fileId', async (c) => {
    const session = c.get('session');
    takeSlot('post', session);
    const channelId = param(c.req.param('id'));
    const fileId = param(c.req.param('fileId'));
    await run(session, async (tx) => {
      await channelAccess(tx, session, channelId);
      const row = (await sql<{ message_id: string | null; owner_id: string }>`select message_id, owner_id from channel_files
        where tenant_id = ${session.tenantId} and channel_id = ${channelId} and id = ${fileId}`.execute(tx)).rows.at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      if (row.message_id !== null) throw new ApiError('CONFLICT');
      if (row.owner_id !== session.userId) throw new ApiError('NOT_FOUND');
      // A send may attach it between the read and this delete: then nothing is deleted and the answer is 409.
      const removed = await sql`delete from channel_files where tenant_id = ${session.tenantId} and id = ${fileId}
        and message_id is null`.execute(tx);
      if (Number(removed.numAffectedRows ?? 0n) === 0) throw new ApiError('CONFLICT');
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'channel_file.deleted', objectId: fileId,
        metadata: { conversation_id: channelId, file_count: 1 },
      });
    });
    return c.body(null, 204);
  });

  chat.post('/dms/:id/read', async (c) => {
    const session = c.get('session');
    takeSlot('read', session);
    const dmId = param(c.req.param('id'));
    const { last_read_message_id: messageId, topic } = await parse(c.req.raw, markRead);
    if (topic !== undefined) throw new ApiError('BAD_REQUEST');
    const entry = await run(session, async (tx) => {
      await dmAccess(tx, session, dmId);
      const seq = await cursorSeq(tx, session, 'dm_messages', 'dm_id', dmId, messageId);
      if (seq === undefined) throw new ApiError('BAD_REQUEST');
      await markPosition(tx, session, 'dm', dmId, messageId, seq);
      await notify(tx, { tenant_id: session.tenantId, scope: 'dm', conversation_id: dmId, kind: 'read.changed', user_id: session.userId });
      return (await readUnread(tx, session, { scope: 'dm', id: dmId }))[0];
    });
    return c.json(entry);
  });

  chat.get('/unread', async (c) => {
    const session = c.get('session');
    return c.json(unreadSummary.parse({ items: await run(session, (tx) => readUnread(tx, session)) }));
  });

  return chat;
}

export async function lockChannels(tx: DbTransaction, session: DbSession, ids: readonly string[]) {
  if (ids.length === 0) return;
  await sql`select id from channels where tenant_id = ${session.tenantId} and id = any(${ids}::text[])
    order by id for no key update`.execute(tx);
}

/**
 * sent-once.ts: the id of the caller's message already received here with this key; undefined when there is none yet. 409
 * when it is not the same message. One that was edited or deleted since is not compared: what was sent is not there now.
 */
async function sentBefore(tx: DbTransaction, session: DbSession, scope: RefScope, place: string, key: string,
  input: { topic?: string; body: string; file_ids: readonly string[]; refs: readonly { type: string; id: string }[] }) {
  await lockSent(tx, session, place, key);
  const [from, files] = scope === 'channel'
    ? [sql`select id, topic, body, edited_at, deleted_at from messages where channel_id = ${place}`, sql`channel_files`]
    : [sql`select id, null as topic, body, edited_at, deleted_at from dm_messages where dm_id = ${place}`, sql`dm_files`];
  const row = (await sql<{ id: string; topic: string | null; body: string; edited_at: Date | null; deleted_at: Date | null }>`${from}
    and tenant_id = ${session.tenantId} and author_id = ${session.userId} and client_key = ${key}`.execute(tx)).rows.at(0);
  if (!row || row.edited_at || row.deleted_at) return row?.id;
  const fileIds = (await sql<{ id: string }>`select id from ${files} where tenant_id = ${session.tenantId}
    and message_id = ${row.id}`.execute(tx)).rows.map((file) => file.id);
  const refs = (await sql<{ ref: string }>`select object_type || ':' || object_id as ref from message_object_refs
    where tenant_id = ${session.tenantId} and scope = ${scope} and message_id = ${row.id} order by ord`.execute(tx)).rows;
  if (row.topic !== (input.topic ?? null) || row.body !== input.body || !sameSet(fileIds, input.file_ids)
    || !sameList(refs.map(({ ref }) => ref), input.refs.map((ref) => ref.type + ':' + ref.id))) throw sentDifferently();
  return row.id;
}

/** The caller's cloud tasks asked with this channel message that no run has taken yet. */
async function queuedCloudTasks(tx: DbTransaction, session: DbSession, messageId: string) {
  return (await sql<{ id: string }>`select t.id from messages m
      join agent_tasks t on t.tenant_id = m.tenant_id and t.origin_user_id = m.author_id and t.created_at >= m.created_at
      join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where m.tenant_id = ${session.tenantId} and m.id = ${messageId} and m.author_id = ${session.userId}
      and t.runtime = 'cloud' and t.status = 'queued' and h.body -> 'entry' ->> 'message_id' = m.id`.execute(tx))
    .rows.map((task) => task.id);
}

/** Posts in a channel. The update that numbers the message matches only a channel that is not archived. */
export async function insertChannelMessage(tx: DbTransaction, session: DbSession, audit: Audit, input: {
  channelId: string; topic: string; body: string; kind?: 'user' | 'agent_summary';
  fileCount?: number;
  agentSummary?: { agentId: string; body: string; taskId?: string };
  origin?: 'staff' | 'direct';
  clientKey?: string | undefined;
}) {
  const { channelId } = input;
  const id = 'msg_' + randomUUID();
  const { seq } = (await sql<{ seq: string }>`update channels set last_seq = last_seq + 1
    where tenant_id = ${session.tenantId} and id = ${channelId} and not archived
    returning last_seq as seq`.execute(tx)).rows[0] ?? {};
  if (!seq) throw new ApiError(await channelArchivedFor(tx, session, channelId) ? 'CHANNEL_ARCHIVED' : 'NOT_FOUND');
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, origin, client_key)
    values (${id}, ${session.tenantId}, ${channelId}, ${seq}, ${input.topic}, ${input.body}, ${session.userId},
      ${input.kind ?? 'user'}, ${input.kind === 'agent_summary' ? input.origin ?? null : null}, ${input.clientKey ?? null})`.execute(tx);
  if (input.agentSummary) {
    await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body, task_id)
      values (${session.tenantId}, ${id}, ${input.agentSummary.agentId}, ${input.agentSummary.body},
        ${input.agentSummary.taskId ?? null})`.execute(tx);
  }
  const mentioned = await addMentions(tx, session, channelId, id, input.body);
  await recordEvent(tx, session, 'message', id, 'created', {
    channel_id: channelId, topic_length: input.topic.length, body_length: input.body.length, mention_count: mentioned,
    ...(input.fileCount ? { file_count: input.fileCount } : {}),
  });
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'message.created', objectId: id,
    metadata: { conversation_id: channelId, mention_count: mentioned },
  });
  await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: channelId, kind: 'message.created', message_id: id });
  return id;
}

// Mentions count only for members of the channel; other tokens stay as plain text.
async function addMentions(tx: DbTransaction, session: DbSession, channelId: string, messageId: string, body: string) {
  const ids = extractMentions(body);
  if (ids.length === 0) return 0;
  const result = await sql`insert into message_mentions (tenant_id, message_id, channel_id, user_id)
    select ${session.tenantId}, ${messageId}, ${channelId}, m.user_id from channel_members m
    where m.tenant_id = ${session.tenantId} and m.channel_id = ${channelId} and m.user_id = any(${ids}::text[])
    on conflict do nothing`.execute(tx);
  return Number(result.numAffectedRows ?? 0n);
}

