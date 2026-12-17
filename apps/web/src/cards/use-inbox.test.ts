import type { Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import { expect, test } from 'vitest';

import { inboxOrder, readInbox } from './use-inbox.ts';

const card = (id: string) => ({ id, origin_user_id: 'usr_me' }) as DecisionCard;
const draft = (id: string) => ({ id, status: 'kept', origin_user_id: 'usr_me' }) as Approval;
/** Answers that come only when `open()` is called. */
function gated() {
  const gate: { open: () => void } = { open: () => undefined };
  const opened = new Promise<void>(resolve => { gate.open = resolve; });
  return { open: () => { gate.open(); }, api: {
    decisionCards: async () => { await opened; return [card('old')]; },
    keptApprovals: async () => { await opened; return [draft('old')]; },
  } };
}
const ids = (list: readonly { id: string }[] | undefined) => list?.map(item => item.id);

test('a newer read that brings only one list: the older answer does not replace that list, and still fills the other', async () => {
  const order = inboxOrder();
  const first = gated();
  const older = readInbox(first.api, 'usr_me', order);
  const newer = await readInbox({
    decisionCards: () => Promise.resolve([card('new')]),
    keptApprovals: () => Promise.reject(new Error('FAKE')),
  }, 'usr_me', order);
  expect(ids(newer.cards)).toEqual(['new']);
  // Not an empty list: the drafts on screen stay.
  expect(newer).not.toHaveProperty('kept');

  first.open();
  const late = await older;
  expect(late).not.toHaveProperty('cards');
  expect(ids(late.kept)).toEqual(['old']);
});

test('both lists of a newer read are there: nothing of the older answer is used', async () => {
  const order = inboxOrder();
  const first = gated();
  const older = readInbox(first.api, 'usr_me', order);
  await readInbox({ decisionCards: () => Promise.resolve([]), keptApprovals: () => Promise.resolve([]) }, 'usr_me', order);
  first.open();
  expect(await older).toEqual({});
});
