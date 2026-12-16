import { dmMessagePage, dmPersonPaths } from '@brain-ripple/contracts/chat';
import type { DmMessage } from '@brain-ripple/contracts/chat';
import {
  promotionApiPaths, promotionCreate, promotionDetail, promotionList, promotionListQuery, promotionMade, promotionResult,
} from '@brain-ripple/contracts/promotions';
import type {
  PromotionCreate, PromotionListQuery, PromotionMade, PromotionResult, PromotionSummary,
} from '@brain-ripple/contracts/promotions';

import { ApiFailure, request } from './api.ts';

export type PromotionDecision = 'accept' | 'decline' | 'withdraw';

/** What the consent card shows: the asker's note and the chosen messages as the DM shows them to me, oldest first. */
export interface PromotionPreview { note: string; messages: DmMessage[] }

export interface PromotionsApi {
  /** From a channel it is made at once; from a DM it is only a request until the other person accepts. */
  promote(input: PromotionCreate): Promise<PromotionMade | PromotionResult>;
  list(query: Pick<PromotionListQuery, 'role'> & Partial<PromotionListQuery>): Promise<PromotionSummary[]>;
  preview(id: string, dmId: string): Promise<PromotionPreview>;
  decide(id: string, decision: PromotionDecision): Promise<PromotionMade | PromotionResult>;
}

const messages = {
  404: '找不到選的訊息，或你沒有權限。請重新選取。', 429: '操作太頻繁，請稍等幾秒。',
};
export const requestGoneMessage = '這筆申請已不存在或你看不到。';
const decideMessages = { ...messages, 404: requestGoneMessage };
/** Refusals whose reason the server words itself (which message, which level, too long): shown as they are. */
const worded = [400, 409] as const;

export const httpPromotions: PromotionsApi = {
  async promote(input) {
    const answer = await request(promotionApiPaths.create, promotionCreate.parse(input), 'POST', messages, worded);
    return input.source_kind === 'channel' ? promotionMade.parse(answer) : promotionResult.parse(answer);
  },
  async list(query) {
    const { role, status, limit, after } = promotionListQuery.parse(query);
    const search = new URLSearchParams({ role, limit: String(limit), ...(status && { status }), ...(after && { after }) });
    return promotionList.parse(await request(promotionApiPaths.list + '?' + search.toString())).items;
  },
  async preview(id, dmId) {
    const { message_ids: chosen, note } = promotionDetail.parse(
      await request(promotionApiPaths.detail(encodeURIComponent(id)), undefined, 'GET', decideMessages));
    if (!chosen) throw new ApiFailure(404, decideMessages);
    const search = new URLSearchParams({ ids: chosen.join(',') });
    const page = await request(dmPersonPaths.messages(encodeURIComponent(dmId)) + '?' + search.toString(), undefined, 'GET', decideMessages);
    return { note, messages: dmMessagePage.parse(page).items };
  },
  async decide(id, decision) {
    // The routes take an empty JSON object; a POST without a body is refused (400).
    const answer = await request(promotionApiPaths[decision](encodeURIComponent(id)), {}, 'POST', decideMessages, worded);
    return decision === 'accept' ? promotionMade.parse(answer) : promotionResult.parse(answer);
  },
};
