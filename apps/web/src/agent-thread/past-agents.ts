import type { DmPastAgent } from '@brain-ripple/contracts/dm';

export const pastAgentLabel = '@Agent';
export const pastAgentNotice = '你已沒有這個 Agent 的使用權，只能看過去的紀錄。';
const dayFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric' });
/** 「@Agent · 11/20」 */
export const pastAgentEntry = (past: Pick<DmPastAgent, 'last_message_at'>) =>
  pastAgentLabel + ' · ' + dayFormat.format(new Date(past.last_message_at));
