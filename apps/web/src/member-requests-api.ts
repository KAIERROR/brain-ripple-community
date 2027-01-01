// Requests to raise somebody's tier (packages/contracts/src/member-requests.ts): read, discuss, decide, withdraw.
import {
  memberRequestApiPaths, memberRequestApply, memberRequestChannelPreview, memberRequestComment, memberRequestCommentCreate,
  memberRequestDetail, memberRequestList, memberRequestView,
} from '@brain-ripple/contracts/member-requests';
import type { MemberRequestApply, MemberRequestView } from '@brain-ripple/contracts/member-requests';
import type { z } from 'zod';

import { request } from './api.ts';

export type { MemberRequestApply, MemberRequestView };
export type MemberRequestReview = Extract<MemberRequestView, { view: 'reviewer' }>;
export type MemberRequestOwn = Extract<MemberRequestView, { view: 'requester' }>;
export type MemberRequestDetail = z.infer<typeof memberRequestDetail>;
export type MemberRequestComment = z.infer<typeof memberRequestComment>;
export type MemberRequestChannelPreview = z.infer<typeof memberRequestChannelPreview>;

export interface MemberRequestsApi {
  /** For core the open requests of the workspace without the ones they put off; for others all of their own. */
  list(reviewer: boolean): Promise<MemberRequestView[]>;
  detail(id: string): Promise<MemberRequestDetail>;
  comment(id: string, body: string): Promise<MemberRequestComment>;
  removeComment(id: string, commentId: string): Promise<void>;
  preview(id: string, channelId: string): Promise<MemberRequestChannelPreview>;
  apply(id: string, input: MemberRequestApply): Promise<MemberRequestView>;
  decline(id: string): Promise<MemberRequestView>;
  withdraw(id: string): Promise<MemberRequestView>;
  later(id: string): Promise<void>;
}

const messages = { 404: '看不到這筆申請了，可能已經刪除，或你的身分變了。' };
const channelMessages = { 404: '看不到這個頻道，請換一個。' };
/** The server says in its own words who may not be added, or what changed meanwhile. */
const worded = [403, 409];
const path = (id: string, action = '') => `${memberRequestApiPaths.list}/${encodeURIComponent(id)}${action}`;
const act = (id: string, action: string) => request(path(id, action), {}, 'POST', messages, worded);

export const httpMemberRequestsApi: MemberRequestsApi = {
  async list(reviewer) {
    const items: MemberRequestView[] = [];
    let before: string | null = null;
    do {
      const query = new URLSearchParams({ ...(reviewer && { state: 'open' }), ...(before !== null && { before }) }).toString();
      const page: z.infer<typeof memberRequestList> = memberRequestList.parse(await request(memberRequestApiPaths.list + (query && '?' + query)));
      if (before !== null && page.next_before === before) throw new Error('List cursor did not advance');
      items.push(...page.items);
      before = page.next_before;
    } while (before !== null);
    return items;
  },
  async detail(id) { return memberRequestDetail.parse(await request(path(id), undefined, 'GET', messages)); },
  async comment(id, body) {
    return memberRequestComment.parse(await request(path(id, '/comments'), memberRequestCommentCreate.parse({ body }), 'POST', messages, worded));
  },
  async removeComment(id, commentId) {
    await request(path(id, '/comments/' + encodeURIComponent(commentId)), undefined, 'DELETE', { 404: '這則留言已經移除了。' });
  },
  async preview(id, channelId) {
    return memberRequestChannelPreview.parse(
      await request(path(id, `/channels/${encodeURIComponent(channelId)}/preview`), undefined, 'GET', channelMessages, worded));
  },
  async apply(id, input) {
    return memberRequestView.parse(await request(path(id, '/apply'), memberRequestApply.parse(input), 'POST',
      input.choice === 'channel' ? channelMessages : messages, worded));
  },
  async decline(id) { return memberRequestView.parse(await act(id, '/decline')); },
  async withdraw(id) { return memberRequestView.parse(await act(id, '/withdraw')); },
  async later(id) { await act(id, '/later'); },
};

