import type { DispatchCardDetail, DispatchParty } from '@brain-ripple/contracts/dispatch';
import { useEffect, useRef, useState } from 'react';

import type { DispatchApi } from './dispatch-api.ts';
import { DispatchCard } from './dispatch-card.tsx';

interface Load { cards: DispatchCardDetail[]; error: boolean }

export function DispatchInbox({ api, me, name }: {
  api: DispatchApi;
  me: string;
  name: (party: DispatchParty) => string;
}) {
  const [load, setLoad] = useState<Load>();
  const [now, setNow] = useState(Date.now);
  // B17 「知道了」 hides a stopped card for this visit; it is not saved anywhere yet.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const timer = setInterval(() => { setNow(Date.now()); }, 60_000);
    return () => { clearInterval(timer); };
  }, []);
  const request = useRef(0);
  async function refresh() {
    const id = ++request.current;
    try {
      const cards = await api.list();
      if (id === request.current) setLoad({ cards, error: false });
    } catch {
      if (id === request.current) setLoad(current => ({ cards: current?.cards ?? [], error: true }));
    }
  }
  useEffect(() => {
    let current = true;
    const id = ++request.current;
    void api.list().then(
      cards => { if (current && id === request.current) setLoad({ cards, error: false }); },
      () => { if (current && id === request.current) setLoad({ cards: [], error: true }); },
    );
    return () => { current = false; request.current += 1; };
  }, [api]);
  // Cards waiting for your confirmation (over the automatic-dispatch cap) go first.
  const shown = load?.cards.filter(card => !dismissed.has(card.id))
    .sort((a, b) => Number(b.status === 'needs_confirm') - Number(a.status === 'needs_confirm'));
  return <section className="card-list" aria-label="派工卡">
    <h3>派工卡 <small className="muted">示範資料</small></h3>
    {!load && <p role="status">正在讀取派工卡…</p>}
    {load?.error && <p role="status">讀不到派工卡。{' '}
      <button type="button" className="link" onClick={() => { void refresh(); }}>重試</button>
    </p>}
    {load && !load.error && shown?.length === 0 && <p className="muted">目前沒有派給你的工作。</p>}
    {shown?.map(card => <DispatchCard key={card.id} card={card} me={me} api={api} name={name} onReload={refresh} now={now}
      onDismiss={() => { setDismissed(current => new Set(current).add(card.id)); }}
      onChanged={next => {
        request.current += 1;
        setLoad(current => current && { ...current, cards: current.cards.map(item => item.id === next.id ? next : item) });
      }} />)}
  </section>;
}
