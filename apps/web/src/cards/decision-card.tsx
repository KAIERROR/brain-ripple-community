// Decision card: an Agent asks the original asker to pick one of 2–4 options.
// Screen structure rewritten from CopilotKit/OpenBot app/src/components/decisions/decision-card.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): the options are
// native radio rows with what each does under it, one send button at the bottom named for the picked option, and
// once answered the card folds into one line saying what was picked. Rewritten for plain React (no react-query,
// no motion, no hotkeys, no CopilotKit runtime) and for Brain Ripple's rules: nothing is picked at first, so only a
// real press of the send button answers; the recommended option shows the Agent's reason; risk, deadline and what
// happens on timeout (default 「停在原地」) are always said; only the original asker can answer.
import { useId, useRef, useState } from 'react';
import type { DecisionCard } from '@brain-ripple/contracts/a2a';

import { keyNotSentText, looksLikeKey } from '../composer/key-shapes.ts';
import { pressedByHuman, signedByHuman, useProofNeededCheck } from '../human-press.ts';
import type { ButtonClick } from '../notch.tsx';
import {
  answeredLabel, canAnswerDecisionCard, decisionCardName, decisionCardState, decisionEmphasis, decisionSendLabel, decisionTimeoutWords,
  isHeldQuestion, timeLeft, when,
} from './card-rules.ts';
import { WarnIcon } from './approval-card.tsx';
import { PlainWords, UnseenNote } from './plain-detail.tsx';
import { useNow } from './use-now.ts';

/** The fixed reminder on an Agent's own words held from work that read what only some people may read (limited_notice). */
export const limitedNoticeWords = '這項工作讀過只有部分人能讀的內容，頻道成員不一定有權看。';

export function DecisionCardView({ card, agentName, nameOf, work, me, onAnswer, onRelease: release, onCancelTask, now: fixedNow }: {
  card: DecisionCard;
  agentName: string;
  /** The name of an Agent that a held question asks; undefined: not known here. */
  nameOf?: ((agentId: string) => string | undefined) | undefined;
  /** The title of the work it belongs to, when I can see that work. */
  work?: string | undefined;
  me: string;
  onAnswer: (optionId: string, proof?: string) => Promise<void>;
  /** 核准 on the card of a held reply or a held question, with the text as the owner leaves it. */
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
  // Set at the press itself: two presses before the next render both still see an enabled button.
  const sending = useRef(false);
  const [error, setError] = useState('');
  const [text, setText] = useState(card.speech_draft ?? '');
  const state = decisionCardState(card, now);
  useProofNeededCheck(canAnswerDecisionCard(card, me, now));
  const label = decisionCardName(card);
  const recommended = card.recommended ? card.options.find(option => option.id === card.recommended?.option_id) : undefined;
  // The words go to the channel and to other Agents: with a key in them nothing is sent, and they stay in the box.
  const onRelease = release && ((body: string) => looksLikeKey(body) ? Promise.reject(new Error(keyNotSentText)) : release(body));

  const act = (human: Promise<string | undefined>, action: (proof?: string) => Promise<void>) => {
    setBusy(true);
    setError('');
    human.then(action).catch((problem: unknown) => {
      setError(problem instanceof Error && problem.message ? problem.message : '沒有送出，請再試一次。');
    }).finally(() => { sending.current = false; setBusy(false); });
  };
  /** `answer`: the option to sign for, as the server asks of an answer; 核准 goes another way and takes no proof. */
  const pressHeld = (event: ButtonClick, action: (proof?: string) => Promise<void>, answer?: string) => {
    if (sending.current) return;
    sending.current = true;
    act(answer === undefined ? pressedByHuman('decide', event)
      : signedByHuman('decide', { kind: 'decision', id: card.id, answer, issued_at: card.created_at }, event), action);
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
        <p className="question"><PlainWords text={card.question} /></p>
        <UnseenNote texts={[card.question]} />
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
  const question = isHeldQuestion(card);
  if (card.held_message_id || question) {
    const approve = card.options.find(option => option.id === 'approve');
    // A held reply already holds its one place in the channel, so it is approved or dropped. A held question has a
    // button for each choice the server put on its card.
    const answers = card.options.filter(option => question ? option.id !== 'approve' : option.id === 'discard');
    const owner = card.origin_user_id === me;
    return (
      <article className="decision-card held-reply" aria-label={label} data-card={card.id}>
        <header>
          <strong className="wait-tag">等你決定</strong>
          <small>{agentName} · 截止 <time dateTime={card.due_at}>{when(card.due_at)}</time>（{timeLeft(card.due_at, now)}）</small>
        </header>
        <p className="question"><PlainWords text={card.question} /></p>
        <UnseenNote texts={[card.question]} />
        {limitedNotice}
        {owner && question && card.ask_agent_ids && card.ask_agent_ids.length > 0 && (
          <p className="muted">要問：{card.ask_agent_ids.map(agentId => nameOf?.(agentId) ?? 'Agent').join('、')}</p>
        )}
        {owner && (
          <label className="speech-draft">
            <strong>{question ? '提問內容（核准前可以改字）' : '回覆內容（核准前可以改字）'}</strong>
            <textarea value={text} maxLength={4000} rows={4} disabled={!canAnswer || busy}
              onChange={event => { setText(event.target.value); }} />
          </label>
        )}
        {owner && <UnseenNote texts={[text]} inBox />}
        {!canAnswer && <p className="muted">{question ? '只有這個 Agent 的主人可以處理這則提問。' : '只有這個 Agent 的主人可以核准或放棄。'}</p>}
        <p className="muted hint">{question
          ? `核准後，這段文字會用「${agentName}」的名義發到頻道。沒有核准，就不會發出。`
          : '核准後，頻道裡的固定句會換成這段文字；放棄的話，頻道留著固定句。'}</p>
        <div className="form-actions">
          {approve && onRelease && (
            <button type="button" className="primary" disabled={!canAnswer || busy || !text.trim()}
              onClick={event => { pressHeld(event, () => onRelease(text.trim())); }}>{approve.label}</button>
          )}
          {answers.map(option => (
            <button key={option.id} type="button" disabled={!canAnswer || busy}
              onClick={event => { pressHeld(event, proof => onAnswer(option.id, proof), option.id); }}>{option.label}</button>
          ))}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </article>
    );
  }
  const emphasis = decisionEmphasis(card);
  // The Agent's words that this card shows to me, for the one note under the question.
  const marked = [card.question, ...card.options.flatMap(option => [option.label, option.detail]), card.risk];
  if (card.speech_draft && card.origin_user_id === me) marked.push(card.speech_draft);
  if (recommended && card.recommended) marked.push(card.recommended.reason);
  return (
    <article className={'decision-card' + emphasis.card} aria-label={label} data-card={card.id}>
      <header>
        <strong className="wait-tag">等你決定</strong>
        <small>{agentName}{work && <>・工作：<bdi>{work}</bdi></>} · 截止 <time dateTime={card.due_at}>{when(card.due_at)}</time>（{timeLeft(card.due_at, now)}）</small>
      </header>
      <p className="question"><PlainWords text={card.question} /></p>
      <UnseenNote texts={marked} />
      {limitedNotice}
      {card.speech_draft && card.origin_user_id === me && (
        <div className="speech-draft">
          <strong>發言草稿</strong>
          <p><PlainWords text={card.speech_draft} /></p>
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
              <strong><PlainWords text={option.label} /></strong>
              {option.id === recommended?.id && <span className="recommended-tag">建議</span>}
              {option.detail && <small id={`${id}-${option.id}`}><PlainWords text={option.detail} /></small>}
            </span>
          </label>
        ))}
      </fieldset>
      {recommended && card.recommended && (
        <div className="recommendation">
          <strong>Agent 建議「{recommended.label}」</strong>
          {card.recommended.reason && <p className="reason"><PlainWords text={card.recommended.reason} /></p>}
        </div>
      )}
      <dl className="facts">
        <div className={emphasis.risk}><dt>風險</dt><dd>{card.risk ? <><WarnIcon label="有風險" /><p className="risk"><PlainWords text={card.risk} /></p></> : 'Agent 沒有提到風險。'}</dd></div>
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

