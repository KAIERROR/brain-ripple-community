// The mock preview has no requests: nobody in it asks to change a tier.
import { ApiFailure } from './api.ts';
import type { MemberRequestsApi } from './member-requests-api.ts';

const missing = () => Promise.reject(new ApiFailure(404, { 404: '預覽用的假資料裡沒有申請。' }));

export function createMockMemberRequests(): MemberRequestsApi {
  return {
    list: () => Promise.resolve([]),
    detail: missing, comment: missing, removeComment: missing, preview: missing, apply: missing, decline: missing, withdraw: missing,
    later: missing,
  };
}
