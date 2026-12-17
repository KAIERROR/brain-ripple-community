// Who is there to answer. One check for every request that only the person who gave the work may answer: a password, a
// one-time code, a payment (its card and each check before it is filled or sent) and a page handed over.
import type { WorkOrigin } from '@brain-ripple/contracts/memory';
import type { TaskRow } from './orchestration.ts';

/**
 * Work a person gave an Agent themselves. An allow list, as memoryOrigins is: any other origin, `unknown` and later
 * additions included, is refused. Not here: `schedule` and `webhook` (nobody is watching), `handoff` and `a2a` (the
 * instructions are another Agent's, even when every Agent on the chain is the person's own).
 */
const attendedOrigins: readonly WorkOrigin[] = ['agent_dm', 'channel', 'work_item', 'staff'];

/** The task was opened for a dispatch card. Its row and its handoff both say so; either one is enough. */
const forDispatchCard = (task: Pick<TaskRow, 'dispatch_card_id' | 'handoff'>) =>
  task.dispatch_card_id !== null || task.handoff.entry?.kind === 'dispatch';

/**
 * True only when a person started the run and gave this very task to the Agent. Both are needed: a handoff keeps its
 * parent's `origin` ('person'), and a staff plan has work_origin `staff` but nobody's own request behind it.
 * A dispatch card's task has origin `person` and work_origin `work_item` although an Agent may have written the card, so
 * it is refused whoever sent the card.
 * Fail closed: a missing field is false.
 */
export function attended(task: Pick<TaskRow, 'origin' | 'work_origin' | 'dispatch_card_id' | 'handoff'>) {
  return task.origin === 'person' && task.work_origin !== undefined && attendedOrigins.includes(task.work_origin)
    && !forDispatchCard(task);
}
