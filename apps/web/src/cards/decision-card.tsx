// Decision card: an Agent asks the original asker to pick one of 2–4 options.
// Screen structure rewritten from CopilotKit/OpenBot app/src/components/decisions/decision-card.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): the options are
// native radio rows with what each does under it, one send button at the bottom named for the picked option, and
// once answered the card folds into one line saying what was picked. Rewritten for plain React (no react-query,
// no motion, no hotkeys, no CopilotKit runtime) and for Brain Ripple's rules: nothing is picked at first, so only a
// real press of the send button answers; the recommended option shows the Agent's reason; risk, deadline and what
// happens on timeout (default 「停在原地」) are always said; only the original asker can answer.
import { useId, useState } from 'react';
import type { DecisionCard } from '@brain-ripple/contracts/a2a';

import { AgentText } from '../agent-text.tsx';
import { pressedByHuman, signedByHuman, useProofNeededCheck } from '../human-press.ts';
import { answeredLabel, canAnswerDecisionCard, decisionCardState, decisionEmphasis, decisionSendLabel, decisionTimeoutWords, timeLeft, when } from './card-rules.ts';
import { WarnIcon } from './approval-card.tsx';
import { useNow } from './use-now.ts';

/** The fixed reminder on an Agent's own words held from work that read what only some people may read (limited_notice). */
export const limitedNoticeWords = '這項工作讀過只有部分人能讀的內容，頻道成員不一定有權看。';

export function DecisionCardView({ card, agentName, work, me, onAnswer, onRelease, onCancelTask, now: fixedNow }: {
  card: DecisionCard;
  agentName: string;
  /** The title of the work it belongs to, when I can see that work. */
  work?: string | undefined;
  me: string;
  onAnswer: (optionId: string, proof?: string) => Promise<void>;
  /** 核准（可改字） on a held reply's card, with the text as the owner leaves it. */
  onRelease?: ((body: string) => Promise<void>) | undefined;
  /** An expired card that stays where it is waits for the asker to cancel the task. */
  onCancelTask?: (() => Promise<void>) | undefined;
  /** Tests pin the clock. */
  now?: number | undefined;
}) {
  const clock = useNow();
  const now = fixedNow ?? clock;
  const id = useId();
  const [picked, setPicked] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState(card.speech_draft ?? '');
  const state = decisionCardState(card, now);
  useProofNeededCheck(canAnswerDecisionCard(card, me, now));
  const label = '決定卡：' + card.question;
  const recommended = card.recommended ? card.options.find(option => option.id === card.recommended?.option_id) : undefined;

  const act = (human: Promise<string | undefined>, action: (proof?: string) => Promise<void>) => {
    setBusy(true);
    setError('');
    human.then(action).catch((problem: unknown) => {
      setError(problem instanceof Error && problem.message ? problem.message : '沒有送出，請再試一次。');
    }).finally(() => { setBusy(false); });
  };

  if (state === 'answered' || state === 'stopped') {
    return (
      <p className={'decision-line ' + state} role="status" aria-label={label} data-card={card.id}>
        <strong>{state === 'answered' ? answeredLabel(card) : '已停止'}：</strong>{card.question}
      </p>
    );
  }

  if (state === 'expired') {
    return (
      <article className="decision-card expired" aria-label={label} data-card={card.id}>
        <header><strong>決定卡已過期</strong><small>{agentName}{work && <>・工作：<bdi>{work}</bdi></>}</small></header>
        <AgentText text={card.question} className="question" />
        <p>{decisionTimeoutWords[card.on_timeout]}</p>
        {onCancelTask && card.on_timeout === 'stay' && card.origin_user_id === me && (
          <div className="form-actions">
            <button type="button" disabled={busy} onClick={event => {
              const human = pressedByHuman('stop', event);
              act(human, () => onCancelTask());
            }}>取消這項工作</button>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </article>
    );
  }

  const canAnswer = canAnswerDecisionCard(card, me, now);
  // Set by the server from the task's own mark; the words are fixed here, never the Agent's or the Bridge's.
  const limitedNotice = card.limited_notice ? <p className="limited-notice" role="note"><WarnIcon label="提醒" />{limitedNoticeWords}</p> : null;
  if (card.held_message_id) {
    const approve = card.options.find(option => option.id === 'approve');
    const discard = card.options.find(option => option.id === 'discard');
    return (
      <article className="decision-card held-reply" aria-label={label} data-card={card.id}>
        <header>
          <strong className="wait-tag">等你決定</strong>
          <small>{agentName} · 截止 <time dateTime={card.due_at}>{when(card.due_at)}</time>（{timeLeft(card.due_at, now)}）</small>
        </header>
        <AgentText text={card.question} className="question" />
        {limitedNotice}
        {card.origin_user_id === me && (
          <label className="speech-draft">
            <strong>回覆內容（核准前可以改字）</strong>
            <textarea value={text} maxLength={4000} rows={4} disabled={!canAnswer || busy}
              onChange={event => { setText(event.target.value); }} />
          </label>
        )}
        {!canAnswer && <p className="muted">只有這個 Agent 的主人可以核准或放棄。</p>}
        <p className="muted hint">核准後，頻道裡的固定句會換成這段文字；放棄的話，頻道留著固定句。</p>
        <div className="form-actions">
          {approve && onRelease && (
            <button type="button" className="primary" disabled={!canAnswer || busy || !text.trim()} onClick={event => {
              const human = pressedByHuman('decide', event);
              act(human, () => onRelease(text.trim()));
            }}>{approve.label}</button>
          )}
          {discard && (
            <button type="button" disabled={!canAnswer || busy} onClick={event => {
              const human = pressedByHuman('decide', event);
              act(human, () => onAnswer(discard.id));
            }}>{discard.label}</button>
          )}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </article>
    );
  }
  const emphasis = decisionEmphasis(card);
  return (
    <article className={'decision-card' + emphasis.card} aria-label={label} data-card={card.id}>
      <header>
        <strong className="wait-tag">等你決定</strong>
        <small>{agentName}{work && <>・工作：<bdi>{work}</bdi></>} · 截止 <time dateTime={card.due_at}>{when(card.due_at)}</time>（{timeLeft(card.due_at, now)}）</small>
      </header>
      <AgentText text={card.question} className="question" />
      {limitedNotice}
      {card.speech_draft && card.origin_user_id === me && (
        <div className="speech-draft">
          <strong>發言草稿</strong>
          <p>{card.speech_draft}</p>
        </div>
      )}
      <fieldset disabled={!canAnswer || busy}>
        <legend>選項</legend>
        {card.options.map(option => (
          <label key={option.id} className={'option' + (picked === option.id ? ' picked' : '')}>
            <input type="radio" name={id} value={option.id} checked={picked === option.id}
              aria-describedby={option.detail ? `${id}-${option.id}` : undefined}
              onChange={() => { setPicked(option.id); }} />
            <span>
              <strong>{option.label}</strong>
              {option.id === recommended?.id && <span className="recommended-tag">建議</span>}
              {option.detail && <small id={`${id}-${option.id}`}><AgentText text={option.detail} className="option-detail" /></small>}
            </span>
          </label>
        ))}
      </fieldset>
      {recommended && card.recommended && (
        <div className="recommendation">
          <strong>Agent 建議「{recommended.label}」</strong>
          {card.recommended.reason && <AgentText text={card.recommended.reason} className="reason" />}
        </div>
      )}
      <dl className="facts">
        <div className={emphasis.risk}><dt>風險</dt><dd>{card.risk ? <><WarnIcon label="有風險" /><AgentText text={card.risk} className="risk" /></> : 'Agent 沒有提到風險。'}</dd></div>
        <div className={emphasis.timeout}><dt>逾時</dt><dd>
          {emphasis.timeout && <WarnIcon label={emphasis.timeout === 'danger-row' ? '逾時會取消工作' : '逾時會自動採用建議'} danger={emphasis.timeout === 'danger-row'} />}
          {decisionTimeoutWords[card.on_timeout]}</dd></div>
      </dl>
      {!canAnswer && <p className="muted">只有提問的人可以回答這張卡。</p>}
      <p className="muted hint">只有按下送出按鈕才算決定，在對話裡打字不算。</p>
      <div className="form-actions">
        <button type="button" className="primary" disabled={!canAnswer || busy || !picked}
          onClick={event => {
            if (!picked) return;
            const human = signedByHuman('decide', { kind: 'decision', id: card.id, answer: picked, issued_at: card.created_at }, event);
            act(human, proof => onAnswer(picked, proof));
          }}>{decisionSendLabel(card, picked)}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </article>
  );
}
