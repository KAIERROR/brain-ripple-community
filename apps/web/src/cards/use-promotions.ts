import { useCallback, useEffect, useRef, useState } from 'react';
import type { PromotionSummary } from '@brain-ripple/contracts/promotions';

import type { PromotionsApi } from '../promotions-api.ts';
import type { ChatState } from '../use-chat.ts';

export type PromotionRequest = PromotionSummary & { dm_id: string };

/** Only a DM request that waits for me, whatever the list answered. */
export const waitsForMe = (item: PromotionSummary, me: string): item is PromotionRequest =>
  item.status === 'pending' && item.counterpart_id === me && item.dm_id !== null;

export function usePromotions(api: Pick<PromotionsApi, 'list'> | undefined, me: string, chat: Pick<ChatState, 'subscribe' | 'resync'>) {
  const [items, setItems] = useState<PromotionRequest[]>([]);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const { subscribe, resync } = chat;

  const refresh = useCallback(async () => {
    if (!api) return;
    latest.current += 1;
    const turn = latest.current;
    // One page is enough: answering one reads the list again.
    const answer = await api.list({ role: 'to_me', status: 'pending', limit: 50 }).catch(() => undefined);
    if (turn !== latest.current) return;
    setFailed(!answer);
    if (answer) setItems(answer.filter(item => waitsForMe(item, me)));
  }, [api, me]);

  useEffect(() => { void Promise.resolve().then(refresh); }, [refresh, resync]);
  useEffect(() => subscribe(event => {
    if (event.type === 'promotion.requested' || event.type === 'promotion.decided') void refresh();
  }), [subscribe, refresh]);

  return { items, failed, refresh };
}

export type PromotionRequests = ReturnType<typeof usePromotions>;
