import { useCallback, useEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import type { Tier } from '@brain-ripple/contracts/members';
import { promotionExpiryDays, promotionTargetLabels } from '@brain-ripple/contracts/promotions';
import type { PromotionMade, PromotionResult } from '@brain-ripple/contracts/promotions';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { AgentText } from '../agent-text.tsx';
import { ApiFailure } from '../api.ts';
import { errorMessage } from '../home.tsx';
import { HumanPressRefused, pressedByHuman } from '../human-press.ts';
import type { ButtonClick } from '../notch.tsx';
import { MessageBody } from '../mentions.tsx';
import { PromoteResult, whoReads } from '../promote-dialog.tsx';
import type { PromotionPreview, PromotionsApi } from '../promotions-api.ts';
import type { ChatState } from '../use-chat.ts';
import { timeLeft, when } from './card-rules.ts';
import type { PromotionRequest, PromotionRequests } from './use-promotions.ts';
import { useNow } from './use-now.ts';

type Answer = 'accept' | 'decline';
type LiveChat = Pick<ChatState, 'subscribe' | 'resync'>;
export type PreviewState = { kind: 'loading' } | { kind: 'ready'; preview: PromotionPreview } | { kind: 'failed'; text: string };

const problemText = (problem: unknown) => problem instanceof HumanPressRefused ? problem.message : errorMessage(problem);

/** Every chosen message is there as it was when asked: otherwise the server makes nothing of it (409, expired). */
const unchanged = ({ messages }: PromotionPreview, request: PromotionRequest) => messages.length === request.message_count
  && messages.every(message => !message.deleted_at && !(message.edited_at && Date.parse(message.edited_at) > Date.parse(request.created_at)));

/** An edit or a deletion of a message the card shows, or may be reading right now (`shown` is undefined then). */
export const changesPreview = (event: ServerEvent, dmId: string, shown: readonly string[] | undefined) =>
  (event.type === 'dm_message.edited' || event.type === 'dm_message.deleted') && event.message.dm_id === dmId
  && (!shown || shown.includes(event.message.id));

export function PromotionCardView({ request, state, busy, error, me, name, tierName, onAnswer, onRetry, declineRef, now: fixedNow }: {
  request: PromotionRequest; state: PreviewState; busy: Answer | undefined; error: string; me: string;
  name: (userId: string) => string; tierName: (tier: Tier) => string;
  onAnswer: (answer: Answer, event: ButtonClick) => void; onRetry: () => void;
  declineRef?: Ref<HTMLButtonElement>;
  /** Tests pin the clock. */
  now?: number | undefined;
}) {
  const clock = useNow();
  const now = fixedNow ?? clock;
  const asker = name(request.requested_by);
  const label = promotionTargetLabels[request.target_kind];
  return (
    <article className="promotion-card" aria-label={'同意卡：' + request.title} aria-busy={busy !== undefined || state.kind === 'loading'}>
      <header>
        <strong className="wait-tag">等你決定</strong>
        {request.expires_at && <small>截止 <time dateTime={request.expires_at}>{when(request.expires_at)}</time>（{timeLeft(request.expires_at, now)}）</small>}
      </header>
      <p className="question">{asker} 想把這個私訊裡的 {request.message_count} 則訊息升級成{label}「{request.title}」。</p>
      {state.kind === 'loading' && <div role="status"><span className="muted">正在讀取會被複製的訊息…</span><p className="skeleton-row" aria-hidden="true" /></div>}
      {state.kind === 'failed' && <p className="error" role="alert">讀不到會被複製的訊息，先不能同意。{state.text} <button type="button" onClick={onRetry}>再試一次</button></p>}
      {state.kind === 'ready' && <>
        <section aria-label="會被複製的訊息">
          <h3>會被複製的訊息</h3>
          <ol className="promotion-messages">
            {state.preview.messages.map(message => (
              <li key={message.id}>
                <div className="meta"><strong>{name(message.author_id)}</strong><time dateTime={message.created_at}>{when(message.created_at)}</time></div>
                {message.deleted_at ? <p className="removed">這則訊息已被刪除</p>
                  : message.body.includes('](agt_') ? <AgentText text={message.body} me={me} /> : <MessageBody body={message.body} me={me} />}
                {message.files.length > 0 && <small className="muted">有 {message.files.length} 個附檔，不會複製。</small>}
              </li>
            ))}
          </ol>
          {state.preview.note && <><h3>{asker} 的補充（也會寫進{label}）</h3><p className="promotion-note">{state.preview.note}</p></>}
        </section>
        {!unchanged(state.preview, request) && <p className="error">有訊息在申請後被編輯或刪除。按「同意」不會複製，這筆申請會作廢，對方要重新選取。</p>}
      </>}
      <section className="promote-readers" aria-label="同意後會怎樣">
        <p><strong>同意後，{whoReads({ kind: 'dm' }, request.target_kind, request.message_count, tierName)}</strong></p>
        <p>之後 Agent 處理這筆{label}時，可能會讀到這段內容。</p>
        <p>刪除原本的私訊，不會刪掉已經複製出去的內容。</p>
        <p>{promotionExpiryDays} 天沒回應會自動作廢。</p>
      </section>
      <div className="promotion-answer">
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="button" ref={declineRef} disabled={busy !== undefined} onClick={event => { onAnswer('decline', event); }}>
            {busy === 'decline' ? '送出中…' : '拒絕'}</button>
          <button type="button" className="primary" disabled={busy !== undefined || state.kind !== 'ready'} onClick={event => { onAnswer('accept', event); }}>
            {busy === 'accept' ? '送出中…' : '同意'}</button>
        </div>
      </div>
    </article>
  );
}

function PromotionCard({ api, chat, request, me, name, tierName, onAnswered, onGone }: {
  api: PromotionsApi; chat: LiveChat; request: PromotionRequest; me: string; name: (userId: string) => string; tierName: (tier: Tier) => string;
  onAnswered: (answer: PromotionMade | PromotionResult) => void;
  /** The server no longer takes an answer (409, 404), in its words. */
  onGone: (text: string) => void;
}) {
  const [state, setState] = useState<PreviewState>({ kind: 'loading' });
  const [busy, setBusy] = useState<Answer>();
  const [error, setError] = useState('');
  const decline = useRef<HTMLButtonElement>(null);
  const { id, dm_id: dmId } = request;
  const { subscribe, resync } = chat;
  const latest = useRef(0);
  const shown = useRef<readonly string[]>(undefined);

  const load = useCallback(async () => {
    latest.current += 1;
    const turn = latest.current;
    shown.current = undefined;
    setState({ kind: 'loading' });
    const next = await api.preview(id, dmId).then(
      preview => ({ kind: 'ready', preview }) as const, (problem: unknown) => ({ kind: 'failed', text: errorMessage(problem) }) as const);
    if (turn !== latest.current) return;
    if (next.kind === 'ready') shown.current = next.preview.messages.map(message => message.id);
    setState(next);
  }, [api, id, dmId]);
  // Read again after a reconnect (nothing told me what changed meanwhile) and when a shown message is edited or
  // deleted: text that left the DM leaves the card at once, and 同意 waits until the new text is on the screen.
  useEffect(() => { void Promise.resolve().then(load); }, [load, resync]);
  useEffect(() => subscribe(event => { if (changesPreview(event, dmId, shown.current)) void load(); }), [subscribe, load, dmId]);
  // The card can arrive while I am writing: then the focus stays where I type.
  useEffect(() => {
    if (!document.activeElement?.matches('input, textarea, select, [contenteditable]')) decline.current?.focus({ preventScroll: true });
  }, []);

  const answer = (choice: Answer, event: ButtonClick) => {
    const human = pressedByHuman(choice === 'accept' ? 'approve' : 'reject', event);
    setBusy(choice);
    setError('');
    // Answered or refused for good, the buttons stay locked: the list is read again and this card goes.
    human.then(() => api.decide(id, choice)).then(onAnswered, (problem: unknown) => {
      if (problem instanceof ApiFailure && (problem.status === 409 || problem.status === 404)) onGone(problem.message);
      else { setError(problemText(problem)); setBusy(undefined); }
    });
  };
  return <PromotionCardView request={request} state={state} busy={busy} error={error} me={me} name={name} tierName={tierName}
    declineRef={decline} onAnswer={answer} onRetry={() => { void load(); }} />;
}

/** The requests of one DM that wait for me, one card at a time, and what became of the last one. */
export function DmPromotions({ api, chat, requests, dmId, me, name, tierName }: {
  api: PromotionsApi; chat: LiveChat; requests: PromotionRequests; dmId: string; me: string;
  name: (userId: string) => string; tierName: (tier: Tier) => string;
}) {
  const [outcome, setOutcome] = useState<{ made: PromotionMade } | { text: string }>();
  // Counts the answers, so a request that still waits after a 409 is read again from the start.
  const [round, setRound] = useState(0);
  const here = requests.items.filter(item => item.dm_id === dmId);
  const first = here[0];
  const settle = (next: { made: PromotionMade } | { text: string }) => {
    setOutcome(next);
    void requests.refresh().then(() => { setRound(current => current + 1); });
  };
  const close = () => { setOutcome(undefined); };
  return <>
    {outcome && ('made' in outcome ? <PromoteResult answer={outcome.made} onClose={close} />
      : <div className="notice promote-result" role="status"><span>{outcome.text}</span><button type="button" onClick={close}>關閉</button></div>)}
    {first && <PromotionCard key={first.id + ':' + String(round)} api={api} chat={chat} request={first} me={me} name={name} tierName={tierName}
      onAnswered={answer => { settle('object_id' in answer ? { made: answer } : { text: '已拒絕。什麼都沒有建立，訊息仍然只在這個私訊裡。' }); }}
      onGone={text => { settle({ text }); }} />}
    {here.length > 1 && <p className="muted promotion-more">這個私訊還有 {here.length - 1} 筆申請，決定完這一筆會接著出現。</p>}
  </>;
}
