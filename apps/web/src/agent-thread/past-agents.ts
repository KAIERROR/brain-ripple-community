import type { DmPastAgent, DmThreadMessage } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

export const pastAgentLabel = '@Agent';
export const pastAgentNotice = '你已沒有這個 Agent 的使用權，只能看過去的紀錄。';
const dayFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric' });
/** 「@Agent · 11/20」 */
export const pastAgentEntry = (past: Pick<DmPastAgent, 'last_message_at'>) =>
  pastAgentLabel + ' · ' + dayFormat.format(new Date(past.last_message_at));

/**
 * Calls `reread` on every live update of work in this thread. `shown` is undefined while the thread is being read.
 * The event of a removed file looks like any other update of its work, so no update is skipped.
 */
export function whenThreadChanges(shown: () => readonly DmThreadMessage[] | undefined, reread: () => void) {
  return (event: ServerEvent) => {
    if (event.type !== 'task.updated') return;
    const items = shown();
    if (!items || items.some(item => item.task_id === event.task.id)) reread();
  };
}

