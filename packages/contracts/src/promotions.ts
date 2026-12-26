import { z } from 'zod';

import { ChannelId, DecisionId, DmId, DmMessageId, MessageId, PromotionId, SpaceId, UserId, WorkItemId } from './ids.ts';
import { dataLevel, dataLevelRank } from './policy.ts';
import type { DataLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });

/** Most messages one promotion copies. */
export const promotionMaxMessages = 20;
/** Days a DM request waits for the other person before it expires. */
export const promotionExpiryDays = 7;
/** Pending DM requests one person may open per day (spam guard, spec 第 6 節新風險 2). */
export const promotionDailyLimit = 50;

export const promotionSourceKind = z.enum(['channel', 'dm']);
export type PromotionSourceKind = z.infer<typeof promotionSourceKind>;

export const promotionTargetKind = z.enum(['work_item', 'decision']);
export type PromotionTargetKind = z.infer<typeof promotionTargetKind>;
export const promotionTargetLabels: Readonly<Record<PromotionTargetKind, string>> = { work_item: '工作項', decision: '決策' };

export const promotionStatus = z.enum(['pending', 'accepted', 'declined', 'withdrawn', 'expired']);
export type PromotionStatus = z.infer<typeof promotionStatus>;
export const promotionStatusLabels: Readonly<Record<PromotionStatus, string>> = {
  pending: '等對方同意', accepted: '已建立', declined: '對方拒絕', withdrawn: '已撤回', expired: '已作廢',
};

/**
 * The data levels a channel promotion may take, the default first; apps/api promotions.ts checks the same. A decision is
 * confidential; a work item takes the channel's level, except that one from a public channel is internal: a guest who
 * was not invited to the channel does not read its messages, so they do not read the copy either. Neither is wider than
 * its channel by itself. A core or inner member may name another level, public included, never wider than the channel
 * (409) and only one they read (403). Empty: no decision comes from a confidential or secret channel (409).
 */
export function promotionLevels(target: PromotionTargetKind, channel: DataLevel): readonly DataLevel[] {
  if (target === 'decision' && dataLevelRank[channel] > dataLevelRank.internal) return [];
  const usual: DataLevel = target === 'decision' ? 'confidential' : channel === 'public' ? 'internal' : channel;
  return [usual, ...dataLevel.options.filter((level) => level !== usual && dataLevelRank[level] >= dataLevelRank[channel])];
}
/** What the form says before somebody picks one of these levels: who will read it. */
export const promotionLevelNotes: Readonly<Record<'public' | 'internal', string>> = {
  public: '訪客也看得到，包含訊息原文', internal: '外圈看得到',
};

const title = z.string().trim().min(1).max(200);
const note = z.string().max(2000);

/** The message ids are of the source's kind and none is named twice. */
function distinct(ids: readonly string[]) {
  return new Set(ids).size === ids.length;
}

/** POST /api/promotions. */
export const promotionCreate = z.discriminatedUnion('source_kind', [
  z.strictObject({
    source_kind: z.literal('channel'), channel_id: ChannelId,
    message_ids: z.array(MessageId).min(1).max(promotionMaxMessages).refine(distinct, { message: '同一則訊息只能選一次' }),
    target_kind: promotionTargetKind, title, note: note.optional(), space_id: SpaceId.optional(),
    // Omitted: the default of promotionLevels. A DM request names none: its copy is always confidential.
    data_level: dataLevel.optional(),
  }),
  z.strictObject({
    source_kind: z.literal('dm'), dm_id: DmId,
    message_ids: z.array(DmMessageId).min(1).max(promotionMaxMessages).refine(distinct, { message: '同一則訊息只能選一次' }),
    target_kind: z.literal('work_item'), title, note: note.optional(), space_id: SpaceId.optional(),
  }),
]);
export type PromotionCreate = z.infer<typeof promotionCreate>;

/** What lists and events show: ids, counts and the asker's own title. Never message text. */
export const promotionSummary = z.strictObject({
  id: PromotionId,
  source_kind: promotionSourceKind,
  channel_id: ChannelId.nullable(),
  dm_id: DmId.nullable(),
  message_count: z.number().int().min(1).max(promotionMaxMessages),
  target_kind: promotionTargetKind,
  title,
  space_id: SpaceId.nullable(),
  requested_by: UserId,
  counterpart_id: UserId.nullable(),
  status: promotionStatus,
  expires_at: timestamp.nullable(),
  decided_at: timestamp.nullable(),
  result_object_id: z.union([WorkItemId, DecisionId]).nullable(),
  created_at: timestamp,
});
export type PromotionSummary = z.infer<typeof promotionSummary>;

/**
 * GET /api/promotions/:id, for the two people of a DM or a reader of the channel; anyone else gets 404. message_ids
 * are there only while the request is pending, so the card can load those messages through the DM's read route.
 */
export const promotionDetail = promotionSummary.extend({
  note,
  message_ids: z.array(z.union([MessageId, DmMessageId])).max(promotionMaxMessages).nullable(),
});
export type PromotionDetail = z.infer<typeof promotionDetail>;

/** GET /api/promotions: to_me is what waits for my answer, by_me what I asked. */
export const promotionListQuery = z.strictObject({
  role: z.enum(['to_me', 'by_me']),
  status: promotionStatus.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  after: PromotionId.optional(),
});
export type PromotionListQuery = z.infer<typeof promotionListQuery>;

export const promotionList = z.strictObject({ items: z.array(promotionSummary) });
export type PromotionList = z.infer<typeof promotionList>;

/** 201 from a channel (made at once) and 200 from accept: the request and the object it made. */
export const promotionMade = z.strictObject({
  promotion: promotionSummary, object_id: z.union([WorkItemId, DecisionId]),
});
export type PromotionMade = z.infer<typeof promotionMade>;

/** 201 from a DM request, and 200 from decline and withdraw. */
export const promotionResult = z.strictObject({ promotion: promotionSummary });
export type PromotionResult = z.infer<typeof promotionResult>;

// Ids have a fixed shape (no characters to escape); the routes pass ':id' through as Hono's parameter, like dm.ts.
export const promotionApiPaths = {
  create: '/api/promotions',
  list: '/api/promotions',
  detail: (id: string) => `/api/promotions/${id}`,
  accept: (id: string) => `/api/promotions/${id}/accept`,
  decline: (id: string) => `/api/promotions/${id}/decline`,
  withdraw: (id: string) => `/api/promotions/${id}/withdraw`,
} as const;

