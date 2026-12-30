// Dispatched work handed in to me for acceptance (要你驗收). GET /api/dispatch-cards?box=waiting lists every card that
// waits on me; only the ones I have to accept are read here. The server decides who may accept (NOT_REVIEWER).
import { dispatchCardDetail, dispatchCardRecord } from '@brain-ripple/contracts/dispatch';
import type { DispatchCardDetail } from '@brain-ripple/contracts/dispatch';
import { z } from 'zod';

import { ApiFailure, request } from './api.ts';
import type { DispatchApi, DispatchCommand, DispatchOutcome } from './dispatch-api.ts';

const cardList = z.object({ items: dispatchCardRecord.array() });
const path = (id: string) => '/api/dispatch-cards/' + encodeURIComponent(id);

/** What was handed in: the last submission's own words, in full. */
export function handedIn(card: DispatchCardDetail): DispatchOutcome {
  const summary = card.events.findLast(event => event.type === 'submitted')?.note;
  return {
    ...(summary && { summary }),
    redoCount: card.redo_count,
    // An Agent that dispatched the work leaves accepting it to the person who asked.
    ...(card.dispatcher.kind === 'agent' && { askedOrigin: true }),
  };
}

/** The request for one answer on a card; undefined for anything that is not done from this list. */
export function reviewRequest(command: DispatchCommand, version: number): { action: string; body: object } | undefined {
  if (command.type === 'review') {
    return { action: 'review', body: { expected_version: version, accept: command.accept, ...(command.note && { note: command.note }) } };
  }
  return command.type === 'cancel' ? { action: 'cancel', body: { expected_version: version, reason: command.reason } } : undefined;
}

export function httpReviewsApi(me: string): DispatchApi {
  const read = new Map<string, DispatchCardDetail>();
  // Gone between the two reads (taken back, or no longer mine to see): left out, the others are still listed.
  const detail = async (id: string) => {
    try {
      const card = dispatchCardDetail.parse(await request(path(id)));
      read.set(card.id, card);
      return [card];
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 404) return [];
      throw failure;
    }
  };
  return {
    async list() {
      const { items } = cardList.parse(await request('/api/dispatch-cards?box=waiting'));
      const mine = items.filter(card => card.status === 'submitted' && card.reviewer?.kind === 'user' && card.reviewer.id === me);
      return (await Promise.all(mine.map(card => detail(card.id)))).flat();
    },
    outcome(id) {
      const card = read.get(id);
      return card && handedIn(card);
    },
    candidates: () => Promise.resolve([]),
    async act(card, command) {
      const sent = reviewRequest(command, card.version);
      if (!sent) throw new Error('這個動作不能在首頁做。');
      return { ...card, ...dispatchCardRecord.parse(await request(path(card.id) + '/' + sent.action, sent.body)) };
    },
  };
}

