import {
  promotionApiPaths, promotionCreate, promotionList, promotionListQuery, promotionMade, promotionResult,
} from '@brain-ripple/contracts/promotions';
import type {
  PromotionCreate, PromotionListQuery, PromotionMade, PromotionResult, PromotionSummary,
} from '@brain-ripple/contracts/promotions';

import { request } from './api.ts';

export type PromotionDecision = 'accept' | 'decline' | 'withdraw';

export interface PromotionsApi {
  dmRequests: boolean;
  /** From a channel it is made at once; from a DM it is only a request until the other person accepts. */
  promote(input: PromotionCreate): Promise<PromotionMade | PromotionResult>;
  list(query: Pick<PromotionListQuery, 'role'> & Partial<PromotionListQuery>): Promise<PromotionSummary[]>;
  decide(id: string, decision: PromotionDecision): Promise<PromotionMade | PromotionResult>;
}

const messages = {
  404: '找不到選的訊息，或你沒有權限。請重新選取。', 429: '操作太頻繁，請稍等幾秒。',
};
const decideMessages = { ...messages, 404: '這筆申請已不存在或你看不到。' };
/** Refusals whose reason the server words itself (which message, which level, too long): shown as they are. */
const worded = [400, 409] as const;

export const httpPromotions: PromotionsApi = {
  dmRequests: false,
  async promote(input) {
    const answer = await request(promotionApiPaths.create, promotionCreate.parse(input), 'POST', messages, worded);
    return input.source_kind === 'channel' ? promotionMade.parse(answer) : promotionResult.parse(answer);
  },
  async list(query) {
    const { role, status, limit, after } = promotionListQuery.parse(query);
    const search = new URLSearchParams({ role, limit: String(limit), ...(status && { status }), ...(after && { after }) });
    return promotionList.parse(await request(promotionApiPaths.list + '?' + search.toString())).items;
  },
  async decide(id, decision) {
    const answer = await request(promotionApiPaths[decision](encodeURIComponent(id)), undefined, 'POST', decideMessages, worded);
    return decision === 'accept' ? promotionMade.parse(answer) : promotionResult.parse(answer);
  },
};
