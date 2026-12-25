import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  promotionApiPaths, promotionCreate, promotionDailyLimit, promotionDetail, promotionLevels, promotionList, promotionListQuery,
  promotionMade, promotionResult, promotionSummary,
} from '@brain-ripple/contracts/promotions';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { PromotionSummary } from '@brain-ripple/contracts/promotions';
import type { AgentAccess } from './agents.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { notify, readDms, readDmMessagesById } from './chat.ts';
import { withSession, withSystemTenant } from './db.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';
import { mayReadLevel } from './work-claims.ts';

type Db = ReturnType<typeof openDb>;

const emptyBody = z.strictObject({});

/** Longest copied text a work item description or a decision context takes (the Work Graph input limit). */
const copyMaxLength = 16000;

export const privateChannelMessage = '私人頻道的訊息要等空間權限上線後才能升級。';
export const decisionLevelMessage = '只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。';
export const levelPickMessage = '要自己選資料等級，需要內圈以上。';
export const levelBelowSourceMessage = '資料等級不能比來源頻道更寬。';
export const levelUnreadMessage = '不能選你自己讀不到的資料等級。';
export const unreadWorkItemMessage = '這個工作項目的資料等級你讀不到，請找能讀的成員代升。';
export const removedMessageMessage = '選的訊息有已刪除的，請重新選取。';
export const copyTooLongMessage = '選的訊息合計太長，請少選幾則。';

interface PromotionRow {
  id: string; source_kind: 'channel' | 'dm'; channel_id: string | null; dm_id: string | null; message_ids: string[];
  target_kind: 'work_item' | 'decision'; title: string; note: string; space_id: string | null; requested_by: string;
  counterpart_id: string | null; status: PromotionSummary['status']; expires_at: Date | null; decided_at: Date | null;
  result_object_id: string | null; created_at: Date;
}
const promotionColumns = sql`id, source_kind, channel_id, dm_id, message_ids, target_kind, title, note, space_id,
  requested_by, counterpart_id, status, expires_at, decided_at, result_object_id, created_at`;

const iso = (value: Date | null) => value === null ? null : new Date(value).toISOString();

export function toPromotionSummary(row: PromotionRow): PromotionSummary {
  return promotionSummary.parse({
    id: row.id, source_kind: row.source_kind, channel_id: row.channel_id, dm_id: row.dm_id,
    message_count: row.message_ids.length, target_kind: row.target_kind, title: row.title, space_id: row.space_id,
    requested_by: row.requested_by, counterpart_id: row.counterpart_id, status: row.status,
    expires_at: iso(row.expires_at), decided_at: iso(row.decided_at), result_object_id: row.result_object_id,
    created_at: iso(row.created_at),
  });
}

interface CopiedMessage {
  id: string; author: string | null; created_at: Date; body: string; deleted_at: Date | null; has_files?: boolean;
}

const fileNote = '（附件未複製）';
const quoteMark = '> ';
/** Every character a reader may see as the end of a line, not only the usual ones. */
const lineEnd = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/u;
/** Control characters, line and paragraph separators, and the marks that change the reading direction. */
const unsafeOnOneLine = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** A name in a line the server writes: it stays on that line, reads in its direction, and has one space where it had several. */
const onOneLine = (name: string) => name.replace(unsafeOnOneLine, ' ').replace(/\s+/gu, ' ');

/**
 * Who a copied channel message is by. author_id of an Agent's message is the person whose task it is, so the copy names
 * the Agent and says who asked; an unknown Agent name never leaves that person alone on the line. A summary is said the way
 * the channel says it (web summaryActor); without an origin it is from before that column, and the channel says 幕僚.
 */
export function channelAuthor(message: {
  kind: string; origin: string | null; author: string | null; agent_name: string | null;
}) {
  if (message.kind === 'agent_summary') {
    return (message.author ?? '不明的人') + (message.origin === 'direct' ? ' 直接交辦' : ' 的幕僚');
  }
  if (message.kind !== 'agent_message') return message.author;
  const askedBy = (message.author ?? '不明的人') + ' 交辦';
  return message.agent_name === null ? 'Agent（' + askedBy + '）' : message.agent_name + '（Agent，' + askedBy + '）';
}

/** What a person or an Agent wrote, with a mark before every line of it: a line without the mark is the server's. */
const quoteLines = (text: string) => text.split(lineEnd).map((line) => quoteMark + line);

/** Who and when, then the marked text. */
function copyBlock(message: CopiedMessage) {
  const quoted = message.body === '' ? [] : quoteLines(message.body);
  return [onOneLine(message.author ?? '（不明）') + ' · ' + new Date(message.created_at).toISOString(), ...quoted,
    ...(message.has_files ? [fileNote] : [])].join('\n');
}

/** The chosen messages, one block each in seq order, and a last line naming where they came from. */
function copyText(messages: readonly CopiedMessage[], from: string) {
  const text = [...messages.map(copyBlock), onOneLine(from)].join('\n\n');
  if (text.length > copyMaxLength) throw new ApiError('BAD_REQUEST', copyTooLongMessage);
  return text;
}

/** The work item or decision. ownerId: the asker (a DM request is made by the person who accepts it). */
async function makeObject(tx: DbTransaction, session: DbSession, input: {
  target: 'work_item' | 'decision'; title: string; note: string; spaceId: string | null; text: string; level: DataLevel;
  ownerId?: string;
}) {
  if (input.target === 'work_item') {
    const id = 'wi_' + randomUUID();
    await tx.insertInto('work_items').values({
      id, tenant_id: session.tenantId, created_by: session.userId, status: 'open', title: input.title,
      // The note stands in the same field as the copy, so it is marked the same way, under a line of its own.
      description: input.note ? ['備註：', ...quoteLines(input.note), '', input.text].join('\n') : input.text,
      owner_id: input.ownerId ?? session.userId, space_id: input.spaceId, data_level: input.level,
    }).execute();
    return id;
  }
  const id = 'dec_' + randomUUID();
  await tx.insertInto('decisions').values({
    id, tenant_id: session.tenantId, created_by: session.userId, status: 'proposed', title: input.title,
    context: input.text, decision: input.note, decided_by: session.userId, space_id: input.spaceId, data_level: input.level,
  }).execute();
  return id;
}

async function recordMade(tx: DbTransaction, audit: Audit, session: DbSession, row: PromotionRow) {
  const objectId = row.result_object_id;
  if (!objectId) throw new Error('a made promotion names its object');
  await tx.insertInto('events').values({
    id: 'evt_' + randomUUID(), tenant_id: session.tenantId, object_type: row.target_kind, object_id: objectId,
    actor_id: session.userId, type: 'created', payload: { promotion_id: row.id },
  }).execute();
  await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: row.target_kind + '.created', objectId });
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'promotion.accepted', objectId: row.id,
    metadata: { source_kind: row.source_kind, target_kind: row.target_kind, message_count: row.message_ids.length,
      result_object_id: objectId },
  });
}

export async function lockMessageCopies(tx: DbTransaction, tenantId: string, messageIds: string[], by: 'promotion' | 'removal') {
  const lock = by === 'promotion' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await sql`select ${lock}(hashtextextended('message-copy:' || ${tenantId}::text || ':' || id, 0))
    from unnest(${messageIds}::text[]) as id`.execute(tx);
}

async function promoteChannel(tx: DbTransaction, audit: Audit, sync: AuthzSync, session: DbSession, input: {
  channel_id: string; message_ids: string[]; target_kind: 'work_item' | 'decision'; title: string; note?: string | undefined;
  space_id?: string | undefined; data_level?: DataLevel | undefined;
}) {
  const channel = (await sql<{ name: string; visibility: 'public' | 'private'; data_level: DataLevel }>`select name,
      visibility, data_level from channels
    where tenant_id = ${session.tenantId} and id = ${input.channel_id} and br_can_read_channel(tenant_id, id)`
    .execute(tx)).rows.at(0);
  if (!channel) throw new ApiError('NOT_FOUND');
  if (channel.visibility === 'private') throw new ApiError('CONFLICT', privateChannelMessage);
  // Guest 1, outer 2, inner 3, core 4 (107); 0 with no tier.
  const rank = (await sql<{ rank: number }>`select coalesce(br_read_rank(), 0) as rank`.execute(tx)).rows[0].rank;
  const levels = promotionLevels(input.target_kind, channel.data_level);
  if (input.target_kind === 'decision') {
    if (rank < 2) throw new ApiError('FORBIDDEN');
    if (levels.length === 0) throw new ApiError('CONFLICT', decisionLevelMessage);
  }
  const level = input.data_level ?? levels[0];
  if (input.data_level !== undefined) {
    if (rank < 3) throw new ApiError('FORBIDDEN', levelPickMessage);
    if (!levels.includes(level)) throw new ApiError('CONFLICT', levelBelowSourceMessage);
    if (!await mayReadLevel(sync, tx, session, level)) throw new ApiError('FORBIDDEN', levelUnreadMessage);
  } else if (input.target_kind === 'work_item' && !await mayReadLevel(sync, tx, session, level)) {
    // Nobody makes a work item they cannot read right away, so a member who reads its level promotes it: a guest in a
    // public channel (internal by default), or a channel member below the channel's level (br_can_read_channel lets
    // members read it). A guest's decision is refused above.
    throw new ApiError('FORBIDDEN', unreadWorkItemMessage);
  }
  if (input.space_id) {
    const space = await tx.selectFrom('spaces').select('id').where('tenant_id', '=', session.tenantId)
      .where('id', '=', input.space_id).executeTakeFirst();
    if (!space) throw new ApiError('NOT_FOUND');
  }
  await lockMessageCopies(tx, session.tenantId, input.message_ids, 'promotion');
  // has_files under RLS: this reader reads the channel, so it sees the files of its live messages (110 channel_file_read).
  // m.body only: the draft of a held Agent message is on its owner's card and is never copied.
  // agent_name: the definer br_a2a_target, because this reader may not read another person's Agent (119).
  const rows = (await sql<CopiedMessage & { kind: string; origin: string | null; agent_name: string | null }>`select m.id,
      u.name as author, m.kind, m.origin, m.created_at, m.body, m.deleted_at,
      case when m.kind = 'agent_message' then (select t.name from br_a2a_target(m.agent_id) t) end as agent_name,
      exists (select from channel_files f where f.tenant_id = m.tenant_id and f.message_id = m.id) as has_files
    from messages m left join "user" u on u.id = m.author_id
    where m.tenant_id = ${session.tenantId} and m.channel_id = ${input.channel_id} and m.id = any(${input.message_ids}::text[])
    order by m.seq`.execute(tx)).rows;
  const messages = rows.map(({ kind, origin, agent_name: agentName, ...message }) =>
    ({ ...message, author: channelAuthor({ kind, origin, author: message.author, agent_name: agentName }) }));
  // A message of another channel, or one this reader cannot see, is not in this source.
  if (messages.length !== input.message_ids.length) throw new ApiError('NOT_FOUND');
  if (messages.some((message) => message.deleted_at !== null)) throw new ApiError('CONFLICT', removedMessageMessage);
  const objectId = await makeObject(tx, session, {
    target: input.target_kind, title: input.title, note: input.note ?? '', spaceId: input.space_id ?? null,
    text: copyText(messages, '來自 #' + channel.name), level,
  });
  const row = (await sql<PromotionRow>`insert into message_promotions (id, tenant_id, source_kind, channel_id,
      message_ids, target_kind, title, note, space_id, status, result_object_id)
    values (${'prm_' + randomUUID()}, ${session.tenantId}, 'channel', ${input.channel_id},
      ${messages.map((message) => message.id)}::text[], ${input.target_kind}, ${input.title}, ${input.note ?? ''},
      ${input.space_id ?? null}, 'accepted', ${objectId})
    returning ${promotionColumns}`.execute(tx)).rows.at(0);
  if (!row) throw new Error('the promotion row was not written');
  await recordMade(tx, audit, session, row);
  return promotionMade.parse({ promotion: toPromotionSummary(row), object_id: objectId });
}


export const dmChannelOnlyMessage = '私訊只能升級成工作項。';
export const dmGroupMessage = '群組私訊還不能升級成工作項。';
export const declinedAgainMessage = '對方 24 小時內拒絕過同一批訊息，請稍後再試。';
export const staleMessage = '訊息已被編輯或刪除，這筆申請已作廢，請重新選取。';
export const expiredMessage = '這筆申請已超過 7 天，已作廢。';
export const decidedMessage = '這筆申請已經處理過了。';
const dmSourceLine = '來自私訊（雙方同意）';

const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && [...left].sort().join('\n') === [...right].sort().join('\n');

async function notifyPerson(tx: DbTransaction, tenantId: string, kind: 'promotion.requested' | 'promotion.decided',
  promotionId: string, userId: string) {
  await notify(tx, { tenant_id: tenantId, scope: 'agent', conversation_id: promotionId, kind, user_id: userId });
}

async function recordDm(tx: DbTransaction, audit: Audit, session: DbSession | null, tenantId: string, row: PromotionRow,
  action: 'promotion.requested' | 'promotion.declined' | 'promotion.withdrawn' | 'promotion.expired') {
  await audit.record(tx, {
    tenantId, actorId: session?.userId ?? null, action, objectId: row.id,
    metadata: { source_kind: row.source_kind, target_kind: row.target_kind, message_count: row.message_ids.length },
  });
}

async function recordExpired(tx: DbTransaction, audit: Audit, session: DbSession, row: PromotionRow) {
  await sql`select set_config('app.user_id', '', true)`.execute(tx);
  await recordDm(tx, audit, null, session.tenantId, row, 'promotion.expired');
  await sql`select set_config('app.user_id', ${session.userId}, true)`.execute(tx);
}

async function requestDm(tx: DbTransaction, audit: Audit, agents: AgentAccess, session: DbSession, input: {
  dm_id: string; message_ids: string[]; title: string; note?: string | undefined; space_id?: string | undefined;
}) {
  const dm = (await readDms(tx, session, input.dm_id)).at(0);
  if (!dm) throw new ApiError('NOT_FOUND');
  if (dm.kind === 'group') throw new ApiError('CONFLICT', dmGroupMessage);
  if (dm.peer_left) throw new ApiError('DM_PEER_LEFT');
  const counterpart = dm.member_ids.find((id) => id !== session.userId);
  if (!counterpart) throw new ApiError('NOT_FOUND');
  // The chosen messages, read the way the DM shows them (chat.ts): this file reads DM text only to copy it on accept.
  const messages = (await readDmMessagesById(tx, session, agents, input.message_ids))
    .filter((message) => message.dm_id === input.dm_id);
  if (messages.length !== input.message_ids.length) throw new ApiError('NOT_FOUND');
  if (messages.some((message) => message.deleted_at !== null)) throw new ApiError('CONFLICT', removedMessageMessage);
  if (input.space_id) {
    const space = await tx.selectFrom('spaces').select('id').where('tenant_id', '=', session.tenantId)
      .where('id', '=', input.space_id).executeTakeFirst();
    if (!space) throw new ApiError('NOT_FOUND');
  }
  // Too long to copy is refused now, not on accept (names are added then, so this is a lower bound).
  copyText(messages.map((message) => ({
    id: message.id, author: null, created_at: new Date(message.created_at), body: message.body, deleted_at: null,
  })), dmSourceLine);
  const recent = (await sql<{ message_ids: string[]; status: string; requests_today: number }>`select message_ids, status,
      count(*) filter (where created_at > clock_timestamp() - interval '1 day') over () ::int as requests_today
    from message_promotions where tenant_id = ${session.tenantId} and source_kind = 'dm' and requested_by = ${session.userId}
      and (created_at > clock_timestamp() - interval '1 day' or decided_at > clock_timestamp() - interval '1 day')`
    .execute(tx)).rows;
  if ((recent[0]?.requests_today ?? 0) >= promotionDailyLimit) throw new ApiError('RATE_LIMITED');
  if (recent.some((row) => row.status === 'declined' && sameIds(row.message_ids, input.message_ids))) {
    throw new ApiError('CONFLICT', declinedAgainMessage);
  }
  const row = (await sql<PromotionRow>`insert into message_promotions (id, tenant_id, source_kind, dm_id, message_ids,
      target_kind, title, note, space_id, counterpart_id, status)
    values (${'prm_' + randomUUID()}, ${session.tenantId}, 'dm', ${input.dm_id}, ${input.message_ids}::text[], 'work_item',
      ${input.title}, ${input.note ?? ''}, ${input.space_id ?? null}, ${counterpart}, 'pending')
    returning ${promotionColumns}`.execute(tx)).rows.at(0);
  if (!row) throw new Error('the promotion row was not written');
  await recordDm(tx, audit, session, session.tenantId, row, 'promotion.requested');
  await notifyPerson(tx, session.tenantId, 'promotion.requested', row.id, counterpart);
  return promotionResult.parse({ promotion: toPromotionSummary(row) });
}

async function copyDmMessages(tx: DbTransaction, session: DbSession, row: PromotionRow) {
  const messages = (await sql<CopiedMessage & { edited_at: Date | null }>`select m.id,
      u.name as author, m.created_at, m.body, m.deleted_at, m.edited_at,
      exists (select from dm_files f where f.tenant_id = m.tenant_id and f.message_id = m.id) as has_files
    from dm_messages m left join "user" u on u.id = m.author_id
    where m.tenant_id = ${session.tenantId} and m.dm_id = ${row.dm_id} and m.id = any(${row.message_ids}::text[])
    order by m.seq`.execute(tx)).rows;
  if (messages.length !== row.message_ids.length) return null;
  if (messages.some((message) => message.deleted_at !== null
    || (message.edited_at !== null && new Date(message.edited_at) > new Date(row.created_at)))) return null;
  return copyText(messages, dmSourceLine);
}

async function lockPromotion(tx: DbTransaction, session: DbSession, id: string) {
  const locked = (await sql<PromotionRow>`select ${promotionColumns} from message_promotions
    where tenant_id = ${session.tenantId} and id = ${id} for update`.execute(tx)).rows.at(0);
  if (locked) return locked;
  // FOR UPDATE also needs promotion_decide's USING, which only a pending row passes (and a second accept waiting on
  // the first one's lock finds the row decided). A decided row never changes again, so it is read without the lock.
  return (await sql<PromotionRow>`select ${promotionColumns} from message_promotions
    where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx)).rows.at(0);
}

async function setStatus(tx: DbTransaction, session: DbSession, id: string, status: PromotionSummary['status'],
  resultObjectId: string | null = null) {
  const row = (await sql<PromotionRow>`update message_promotions set status = ${status}, result_object_id = ${resultObjectId}
    where tenant_id = ${session.tenantId} and id = ${id} returning ${promotionColumns}`.execute(tx)).rows.at(0);
  if (!row) throw new ApiError('NOT_FOUND');
  return row;
}

/** Lazy expiry (like decision cards): the caller's past-due pending DM requests, in a transaction of their own. */
async function expireDue(tx: DbTransaction, audit: Audit, session: DbSession) {
  const rows = (await sql<PromotionRow>`update message_promotions set status = 'expired'
    where tenant_id = ${session.tenantId} and source_kind = 'dm' and status = 'pending'
      and expires_at <= clock_timestamp() and ${session.userId} in (requested_by, counterpart_id)
    returning ${promotionColumns}`.execute(tx)).rows;
  for (const row of rows) {
    await recordExpired(tx, audit, session, row);
    await notifyPerson(tx, session.tenantId, 'promotion.decided', row.id, row.requested_by);
    if (row.counterpart_id) await notifyPerson(tx, session.tenantId, 'promotion.decided', row.id, row.counterpart_id);
  }
}

type Decision = 'accept' | 'decline' | 'withdraw';

async function decide(tx: DbTransaction, audit: Audit, session: DbSession, id: string, decision: Decision) {
  const row = await lockPromotion(tx, session, id);
  // Somebody else (a channel reader, the asker accepting) sees nothing to decide here: 404, as for an unknown id.
  if (row?.source_kind !== 'dm') throw new ApiError('NOT_FOUND');
  // A DM row is read by its two people only: either of them learns a decided request is decided (409).
  if (row.status !== 'pending') throw new ApiError('CONFLICT', row.status === 'expired' ? expiredMessage : decidedMessage);
  if ((decision === 'withdraw' ? row.requested_by : row.counterpart_id) !== session.userId) throw new ApiError('NOT_FOUND');
  if (row.expires_at !== null && new Date(row.expires_at).getTime() <= Date.now()) throw new ApiError('CONFLICT', expiredMessage);
  const other = decision === 'withdraw' ? row.counterpart_id : row.requested_by;
  if (!other) throw new ApiError('NOT_FOUND');
  if (decision !== 'accept') {
    const done = await setStatus(tx, session, id, decision === 'decline' ? 'declined' : 'withdrawn');
    await recordDm(tx, audit, session, session.tenantId, done, decision === 'decline' ? 'promotion.declined' : 'promotion.withdrawn');
    await notifyPerson(tx, session.tenantId, 'promotion.decided', id, other);
    return { stale: false as const, result: promotionResult.parse({ promotion: toPromotionSummary(done) }) };
  }
  const dm = row.dm_id ? (await readDms(tx, session, row.dm_id)).at(0) : undefined;
  if (!dm) throw new ApiError('NOT_FOUND');
  if (dm.peer_left) throw new ApiError('DM_PEER_LEFT');
  const text = await copyDmMessages(tx, session, row);
  if (text === null) {
    const done = await setStatus(tx, session, id, 'expired');
    await recordExpired(tx, audit, session, done);
    await notifyPerson(tx, session.tenantId, 'promotion.decided', id, other);
    return { stale: true as const };
  }
  await refuseWhileComputerUse(tx, session);
  // The asker chose the space; a guest may not see it (107 br_reads_space). The database refuses the work item as well;
  // here it is a 403 instead of a 500, and the request stays pending: they can decline, or the asker withdraws.
  if (row.space_id) {
    const space = await tx.selectFrom('spaces').select('id').where('tenant_id', '=', session.tenantId)
      .where('id', '=', row.space_id).executeTakeFirst();
    if (!space) throw new ApiError('FORBIDDEN');
  }
  // A DM copy is confidential: core and inner members read it (014's read_confidential), outer members and guests not.
  const objectId = await makeObject(tx, session, {
    target: 'work_item', title: row.title, note: row.note, spaceId: row.space_id, text, level: 'confidential',
    ownerId: row.requested_by,
  });
  const done = await setStatus(tx, session, id, 'accepted', objectId);
  await recordMade(tx, audit, session, done);
  await notifyPerson(tx, session.tenantId, 'promotion.decided', id, other);
  return { stale: false as const, result: promotionMade.parse({ promotion: toPromotionSummary(done), object_id: objectId }) };
}

export async function sweepPromotions(db: Db, syncDb: Db, audit: Audit,
  log: (message: string) => void = (message) => { console.warn(message); }) {
  const tenants = (await sql<{ tenant_id: string }>`select br_promotion_sweep_tenants() as tenant_id`.execute(syncDb)).rows;
  let expired = 0;
  let failed = 0;
  for (const { tenant_id: tenantId } of tenants) {
    try {
      expired += await withSystemTenant(db, tenantId, async (tx) => {
        const rows = (await sql<PromotionRow>`update message_promotions set status = 'expired'
          where tenant_id = ${tenantId} and source_kind = 'dm' and status = 'pending' and expires_at <= clock_timestamp()
          returning ${promotionColumns}`.execute(tx)).rows;
        for (const row of rows) {
          await recordDm(tx, audit, null, tenantId, row, 'promotion.expired');
          await notifyPerson(tx, tenantId, 'promotion.decided', row.id, row.requested_by);
          if (row.counterpart_id) await notifyPerson(tx, tenantId, 'promotion.decided', row.id, row.counterpart_id);
        }
        return rows.length;
      });
    } catch (error) {
      failed += 1;
      log('[promotions] expiry sweep failed in ' + tenantId + ' (' + (error instanceof Error ? error.name : 'unknown') + ')');
    }
  }
  if (failed > 0) throw new Error('promotion expiry sweep failed in ' + String(failed) + ' workspace(s)');
  return { tenants: tenants.length, expired };
}

export const promotionSweepQueue = 'promotion-expiry';
export const promotionSweepCron = '23 3 * * *';

export async function startPromotionSweep(scheduler: SweepScheduler, db: Db, syncDb: Db, audit: Audit,
  log?: (message: string) => void) {
  await scheduler.work(promotionSweepQueue, async () => { await sweepPromotions(db, syncDb, audit, log); });
  await scheduler.schedule(promotionSweepQueue, promotionSweepCron, {}, 'sweep');
}

// ---- Routes ---------------------------------------------------------------------------------------------------------

export interface PromotionOptions { limiter: RateLimiter; agents: AgentAccess; sync: AuthzSync }

async function mayReadPromotion(
  tx: DbTransaction, session: DbSession, row: PromotionRow, mayRead: (level: DataLevel) => boolean | Promise<boolean>,
) {
  if (row.source_kind !== 'channel' || row.requested_by === session.userId) return true;
  if (!row.result_object_id) return false;
  // A decision is read by its level as a work item is, not by RLS alone, which also lets its maker read it.
  const item = row.target_kind === 'decision'
    ? await tx.selectFrom('decisions').select('data_level').where('tenant_id', '=', session.tenantId)
      .where('id', '=', row.result_object_id).executeTakeFirst()
    : await tx.selectFrom('work_items').select('data_level').where('tenant_id', '=', session.tenantId)
      .where('id', '=', row.result_object_id).executeTakeFirst();
  return item !== undefined && await mayRead(item.data_level as DataLevel);
}

/** The ids of requests made in a channel that the person can open. One made in a direct message is never among them. */
export async function openableChannelPromotionIds(
  tx: DbTransaction, session: DbSession, levels: readonly DataLevel[], ids: readonly string[],
) {
  const rows = (await sql<PromotionRow>`select ${promotionColumns} from message_promotions
    where tenant_id = ${session.tenantId} and id = any(${ids}::text[]) and source_kind = 'channel'`.execute(tx)).rows;
  const open = new Set<string>();
  for (const row of rows) if (await mayReadPromotion(tx, session, row, (level) => levels.includes(level))) open.add(row.id);
  return open;
}

export function promotionRoutes(db: Db, audit: Audit, { limiter, agents, sync }: PromotionOptions) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const strip = (path: string) => path.slice('/api'.length);
  const need = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };
  const takeSlot = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const expire = (session: DbSession) => withSession(db, session, (tx) => expireDue(tx, audit, session));

  routes.post(strip(promotionApiPaths.create), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const input = promotionCreate.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const body = input.data;
    if (body.source_kind === 'dm') {
      return c.json(await withSession(db, session, (tx) => requestDm(tx, audit, agents, session, body)), 201);
    }
    return c.json(await withSession(db, session, (tx) => promoteChannel(tx, audit, sync, session, body)), 201);
  });

  routes.get(strip(promotionApiPaths.list), async (c) => {
    const session = c.get('session');
    const query = promotionListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const { role, status, limit, after } = query.data;
    await expire(session);
    const rows = await withSession(db, session, async (tx) => (await sql<PromotionRow>`select ${promotionColumns}
      from message_promotions where tenant_id = ${session.tenantId}
        and ${role === 'to_me' ? sql`counterpart_id` : sql`requested_by`} = ${session.userId}
        ${status ? sql`and status = ${status}` : sql``} ${after ? sql`and id > ${after}` : sql``}
      order by id limit ${limit}`.execute(tx)).rows);
    return c.json(promotionList.parse({ items: rows.map(toPromotionSummary) }));
  });

  routes.get(strip(promotionApiPaths.detail(':id')), async (c) => {
    const session = c.get('session');
    const id = need(c.req.param('id'));
    await expire(session);
    const row = await withSession(db, session, async (tx) => {
      const found = (await sql<PromotionRow>`select ${promotionColumns}
        from message_promotions where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx)).rows.at(0);
      const mayRead = (level: DataLevel) => mayReadLevel(sync, tx, session, level);
      return found && await mayReadPromotion(tx, session, found, mayRead) ? found : undefined;
    });
    if (!row) throw new ApiError('NOT_FOUND');
    // The card loads the messages through the DM's own read route, so it needs their ids while the request waits.
    const showIds = row.source_kind === 'dm' && row.status === 'pending';
    return c.json(promotionDetail.parse({ ...toPromotionSummary(row), note: row.note, message_ids: showIds ? row.message_ids : null }));
  });

  for (const decision of ['accept', 'decline', 'withdraw'] as const) {
    routes.post(strip(promotionApiPaths[decision](':id')), async (c) => {
      const session = c.get('session');
      takeSlot(session);
      const id = need(c.req.param('id'));
      if (!emptyBody.safeParse(await readBody(c.req.raw)).success) throw new ApiError('BAD_REQUEST');
      await expire(session);
      const outcome = await withSession(db, session, (tx) => decide(tx, audit, session, id, decision));
      // A request whose messages changed has expired (committed above); the caller is told why.
      if (outcome.stale) throw new ApiError('CONFLICT', staleMessage);
      return c.json(outcome.result);
    });
  }

  return routes;
}

export { onOneLine };

