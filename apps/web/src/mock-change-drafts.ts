// The mock preview has no prepared changes: its staff agent runs no tools.
import type { ChangeDraftsApi } from './change-drafts-api.ts';
import { ApiFailure } from './api.ts';

const missing = () => Promise.reject(new ApiFailure(404, { 404: '預覽用的假資料裡沒有確認卡。' }));

export const createMockChangeDrafts = (): ChangeDraftsApi => ({ list: () => Promise.resolve(null), apply: missing, cancel: missing });
