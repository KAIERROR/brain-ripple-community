import type { Agent } from '@brain-ripple/contracts/agents';
import type { DispatchParty } from '@brain-ripple/contracts/dispatch';
import { useMemo, useState } from 'react';

import { ownAgentAmong } from './dispatch-api.ts';
import type { DispatchApi } from './dispatch-api.ts';
import { DispatchCard } from './dispatch-card.tsx';
import { httpReviewsApi } from './dispatch-reviews.ts';
import { usePolling } from './hooks/use-resource.ts';
import { useNow } from './cards/use-now.ts';

export type Reviews = ReturnType<typeof useReviews>;

/**
 * Work handed in to me, read again every minute while the page is shown (dispatch cards send no live event).
 * `on` false reads nothing: the demo has its own list (DispatchInbox). `agents`: all that I may use; the card asks which are mine.
 */
export function useReviews(me: string, on: boolean, agents: readonly Agent[]) {
  const [http] = useState<DispatchApi>(() => httpReviewsApi(me));
  const api = useMemo<DispatchApi>(() => ({ ...http, ownAgent: ownAgentAmong(agents, me) }), [http, agents, me]);
  const { data, error, reload } = usePolling('reviews', () => on ? http.list() : Promise.resolve([]), 60_000);
  // Answered here: gone at once, not only after the next read. Handed in again it has a new version.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const key = (card: { id: string; version: number }) => card.id + '@' + String(card.version);
  return {
    api, reload, failed: error !== undefined,
    cards: data?.filter(card => !answered.has(key(card))) ?? [],
    answer: (card: { id: string; version: number }) => { setAnswered(current => new Set(current).add(key(card))); reload(); },
  };
}

export function ReviewList({ reviews, me, name }: { reviews: Reviews; me: string; name: (party: DispatchParty) => string }) {
  const now = useNow();
  if (reviews.cards.length === 0 && !reviews.failed) return null;
  return (
    <section className="card-list" aria-label="要你驗收">
      {reviews.failed && <p className="muted" role="status">讀不到要你驗收的工作。
        <button type="button" className="link" onClick={reviews.reload}>再試一次</button></p>}
      {reviews.cards.map(card => (
        <DispatchCard key={card.id} card={card} me={me} api={reviews.api} name={name} now={now}
          onChanged={() => { reviews.answer(card); }} onReload={() => { reviews.reload(); return Promise.resolve(); }} />
      ))}
    </section>
  );
}
