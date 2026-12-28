import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentTask, Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';

import type { S5aApi } from '../s5a-api.ts';
import type { ChatState } from '../use-chat.ts';

const without = <T extends { id: string }>(list: readonly T[], id: string) => list.filter(item => item.id !== id);
const upsert = <T extends { id: string }>(list: readonly T[], item: T) =>
  list.some(current => current.id === item.id) ? list.map(current => current.id === item.id ? item : current) : [...list, item];

/** Pure: how one event changes the two lists. Only what is mine is kept, whatever arrives. */
export function applyInboxEvent(state: { cards: DecisionCard[]; kept: Approval[] }, event: ServerEvent, me: string) {
  switch (event.type) {
    case 'decision_card.requested':
      return event.card.origin_user_id === me ? { ...state, cards: upsert(state.cards, event.card) } : state;
    case 'decision_card.decided':
      // Answered cards stay (folded into one line) until the next reload.
      return { ...state, cards: state.cards.some(card => card.id === event.card.id) ? upsert(state.cards, event.card) : state.cards };
    case 'approval.decided':
      if (event.approval.status === 'kept' && event.approval.origin_user_id === me) return { ...state, kept: upsert(state.kept, event.approval) };
      return { ...state, kept: without(state.kept, event.approval.id) };
    case 'task.updated':
      if (!finalTaskStatuses.includes(event.task.status)) return state;
      return {
        cards: state.cards.filter(card => card.task_id !== event.task.id || card.status !== 'pending'),
        kept: state.kept.filter(approval => approval.task_id !== event.task.id),
      };
    default:
      return state;
  }
}

export function takeoversAfterTask(cards: readonly TakeoverCard[], task: Pick<AgentTask, 'id' | 'status'>) {
  return finalTaskStatuses.includes(task.status) ? cards.filter(card => card.task_id !== task.id) : [...cards];
}

export const inboxOrder = () => ({ asked: 0, cards: 0, kept: 0 });
/**
 * As in use-agents.ts: of two overlapping reads, the one asked for first does not replace the newer answer. Each list
 * has its own order, because a read can bring one of them and fail for the other. Only what is to be shown is answered.
 */
export async function readInbox(
  api: Pick<S5aApi, 'decisionCards' | 'keptApprovals'>, me: string, order: ReturnType<typeof inboxOrder>,
): Promise<{ cards?: DecisionCard[]; kept?: Approval[] }> {
  const turn = ++order.asked;
  const [cards, kept] = await Promise.allSettled([api.decisionCards(), api.keptApprovals()]);
  const newest = (list: 'cards' | 'kept') => {
    if (turn < order[list]) return false;
    order[list] = turn;
    return true;
  };
  return {
    ...(cards.status === 'fulfilled' && newest('cards') && { cards: cards.value.filter(card => card.origin_user_id === me) }),
    ...(kept.status === 'fulfilled' && newest('kept')
      && { kept: kept.value.filter(item => item.status === 'kept' && item.origin_user_id === me) }),
  };
}

export function useInbox(api: S5aApi, me: string, chat: Pick<ChatState, 'subscribe' | 'resync'>) {
  const [state, setState] = useState<{ cards: DecisionCard[]; kept: Approval[] }>({ cards: [], kept: [] });
  const { subscribe, resync } = chat;
  const [takeovers, setTakeovers] = useState<TakeoverCard[]>([]);
  const takeoverRequest = useRef(0);
  const refreshTakeovers = useCallback(async () => {
    const request = ++takeoverRequest.current;
    try {
      const items = await api.takeovers();
      if (request === takeoverRequest.current) {
        setTakeovers(items.filter(card => card.state === 'waiting' || (card.state === 'expired' && !card.reopened_at)));
      }
    } catch {
      // Older servers may not serve these cards yet.
    }
  }, [api]);
  useEffect(() => {
    void Promise.resolve().then(refreshTakeovers);
    return () => { takeoverRequest.current += 1; };
  }, [refreshTakeovers, resync]);
  useEffect(() => subscribe(event => {
    if (event.type === 'staff_message.created' && event.message.task_id) void refreshTakeovers();
    if (event.type === 'task.updated' && finalTaskStatuses.includes(event.task.status)) {
      takeoverRequest.current += 1;
      setTakeovers(current => takeoversAfterTask(current, event.task));
    }
  }), [subscribe, refreshTakeovers]);

  const order = useRef(inboxOrder());
  const refresh = useCallback(async () => {
    const read = await readInbox(api, me, order.current);
    setState(current => ({ ...current, ...read }));
  }, [api, me]);

  const apply = useCallback((event: ServerEvent) => { setState(current => applyInboxEvent(current, event, me)); }, [me]);
  useEffect(() => { void Promise.resolve().then(refresh); }, [refresh, resync]);
  useEffect(() => subscribe(apply), [subscribe, apply]);
  useEffect(() => api.listen?.(apply), [api, apply]);

  const answered = useCallback((card: DecisionCard) => { setState(current => ({ ...current, cards: upsert(current.cards, card) })); }, []);
  const keep = useCallback((approval: Approval) => { apply({ type: 'approval.decided', approval }); }, [apply]);
  const dropKept = useCallback((approvalId: string) => { setState(current => ({ ...current, kept: without(current.kept, approvalId) })); }, []);

  const updateTakeover = useCallback((card: TakeoverCard) => {
    takeoverRequest.current += 1;
    setTakeovers(current => upsert(current, card));
  }, []);

  return { cards: state.cards, kept: state.kept, refresh, answered, keep, dropKept, takeovers, refreshTakeovers, updateTakeover };
}

export type Inbox = ReturnType<typeof useInbox>;

