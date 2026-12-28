import { useState } from 'react';
import { takeoverReasonText } from '@brain-ripple/contracts/takeover-payment';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';

import { TakeOverHere } from '../agent-browser-bar.tsx';
import { AgentText } from '../agent-text.tsx';
import { takeoverActions, takeoverStateText, timeLeft, when } from './card-rules.ts';
import { signedByHuman, useProofNeededCheck } from '../human-press.ts';
import { useNow } from './use-now.ts';

export function TakeoverCardView({ card, onResolve, onReopen, now: fixedNow }: {
  card: TakeoverCard;
  onResolve: (result: 'done' | 'cancel', proof?: string) => Promise<void>;
  onReopen?: () => Promise<void>;
  now?: number | undefined;
}) {
  const clock = useNow();
  const now = fixedNow ?? clock;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const actions = takeoverActions(card, now);
  useProofNeededCheck(actions.done);
  const expiredNow = card.state === 'waiting' && actions.state === 'closed';
  const canReopen = (card.state === 'expired' || expiredNow) && !card.reopened_at && onReopen;
  const act = (operation: () => Promise<void>) => {
    setBusy(true);
    setError('');
    operation().catch((problem: unknown) => {
      setError(problem instanceof Error && problem.message ? problem.message : '沒有送出，請再試一次。');
    }).finally(() => { setBusy(false); });
  };

  return (
    <article className="approval-card takeover-card" aria-label={'請你接手：' + takeoverReasonText[card.reason]} data-takeover={card.id}>
      <header>
        <strong>請你接手</strong>
        {actions.state === 'waiting' ? <span className="wait-tag">等你</span>
          : <span>{card.reopened_at ? '已重新排入工作' : expiredNow ? takeoverStateText.expired : takeoverStateText[card.state]}</span>}
      </header>
      <dl>
        <div><dt>Agent</dt><dd>{card.agent_name}</dd></div>
        <div><dt>原因</dt><dd>{takeoverReasonText[card.reason]}</dd></div>
        <div><dt>網站</dt><dd><code>{card.site_origin}</code></dd></div>
        {card.note && <div><dt>Agent 的說法</dt><dd><AgentText text={card.note} className="detail" /></dd></div>}
        {actions.state === 'waiting' && (
          <div><dt>到期</dt><dd><time dateTime={card.expires_at}>{when(card.expires_at)}</time>（{timeLeft(card.expires_at, now)}）</dd></div>
        )}
      </dl>
      {actions.state === 'waiting' && <>
        <p className="muted">請在那個網頁上自己完成這一步。你操作的時候，Agent 不看畫面、不截圖，密碼和驗證碼它都看不到。</p>
        <p className="muted hint">時間到後工作會暫停。你可以重新開始。</p>
      </>}
      <TakeOverHere waiting={actions.state === 'waiting'} />
      <div className="form-actions">
        {actions.done && <button type="button" className="primary" disabled={busy} onClick={event => {
          const human = signedByHuman('approve', { kind: 'takeover', id: card.id, answer: 'done', issued_at: card.created_at }, event);
          act(() => human.then(proof => onResolve('done', proof)));
        }}>完成了，繼續</button>}
        {actions.cancel && <button type="button" disabled={busy} onClick={() => { act(() => onResolve('cancel')); }}>不做了</button>}
        {canReopen && <button type="button" disabled={busy} onClick={() => { act(canReopen); }}>重新開始</button>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </article>
  );
}

