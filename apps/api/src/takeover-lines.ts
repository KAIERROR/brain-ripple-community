/** The channel line of work that used what only some people may read: no title, no result, only where to look. */
export const summaryOnCard = '請到卡片查看。';

const offersTakeover = new RegExp('^[^\\n]* 交辦的工作(等待中|失敗|已取消)。(?:' + summaryOnCard + ')?$', 'u');
const takenOver = /^[^\n]* (交辦的工作|的幕僚分派的工作)已由 [^\n]* 接手。$/u;

/** The line offers 「改由我接手」: work handed out with an @ in the channel that waits, failed or was cancelled. The
 *  same answer for every reader; the screen leaves the button out for the asker, and the server decides the press. */
export function lineOffersTakeover(line: { kind: string; origin: string | null; deleted_at: Date | null; body: string }) {
  return line.kind === 'agent_summary' && line.origin === 'direct' && line.deleted_at === null && offersTakeover.test(line.body);
}

export function saysTakenOver(body: string) {
  return takenOver.test(body);
}

