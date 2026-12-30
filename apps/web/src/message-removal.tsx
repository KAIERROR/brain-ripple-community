import { useState } from 'react';
import {
  messageRemovalCreate, messageRemovalDecision, messageRemovalList, messageRemovalPaths, messageRemovalReason,
  messageRemovalReasonLabels, messageRemovalRecord, messageRemovedLabel,
} from '@brain-ripple/contracts/chat';
import type { MessageRemoval, MessageRemovalReason } from '@brain-ripple/contracts/chat';

import { ApiFailure, request } from './api.ts';
import { routeHash } from './route.ts';
import { tierName } from './tier-names.ts';

export type RemovalDecision = 'confirm' | 'reject' | 'withdraw';

export interface MessageRemovalApi {
  request(messageId: string, reason: MessageRemovalReason): Promise<MessageRemoval>;
  /** The workspace's open (pending) requests. */
  pending(): Promise<MessageRemoval[]>;
  decide(requestId: string, decision: RemovalDecision): Promise<MessageRemoval>;
}

const requestMessages = {
  get 403() { return `只有${tierName('core')}能移除訊息。`; },
  404: '找不到這則訊息，可能已經被移除。',
  409: '這則訊息已經被移除，或已經有一份移除申請在等確認。',
};
/** A decision on a request another core member withdrew, confirmed or let expire: 409 (404 if it is gone). */
export const staleDecisionText = '這個申請已經處理過或已經過期。';
const decideMessages = {
  get 403() { return `自己提出的申請要由另一位${tierName('core')}確認，你只能撤回；或者你已經不是${tierName('core')}。`; },
  404: staleDecisionText,
  409: staleDecisionText,
};
const id = (value: string) => encodeURIComponent(value);

export const httpMessageRemovalApi: MessageRemovalApi = {
  async request(messageId, reason) {
    return messageRemovalRecord.parse(await request(messageRemovalPaths.request(id(messageId)),
      messageRemovalCreate.parse({ reason }), 'POST', requestMessages));
  },
  async pending() { return messageRemovalList.parse(await request(messageRemovalPaths.list, undefined, 'GET')).items; },
  async decide(requestId, decision) {
    return messageRemovalRecord.parse(await request(messageRemovalPaths.decide(id(requestId)),
      messageRemovalDecision.parse({ decision }), 'POST', decideMessages));
  },
};

export const failureText = (problem: unknown) => problem instanceof ApiFailure ? problem.message : '目前無法完成，請稍後再試。';
/** What a failed call says about the screen: a request that is no longer open, or a tier that may have changed. */
export const failureStatus = (problem: unknown) => problem instanceof ApiFailure ? problem.status : undefined;

export function RemovalReasons({ reason, onPick }: {
  reason: MessageRemovalReason | undefined; onPick: (reason: MessageRemovalReason) => void;
}) {
  return (
    <fieldset>
      <legend>原因（只記原因，不記原文）</legend>
      {messageRemovalReason.options.map(option => (
        <label key={option}>
          <input type="radio" name="removal-reason" value={option} checked={reason === option}
            onChange={() => { onPick(option); }} />
          {messageRemovalReasonLabels[option]}
        </label>
      ))}
    </fieldset>
  );
}

/** The reason and the confirmation. Nothing is sent until 確認移除. */
export function RemovalForm({ author, busy, error, onSubmit, onCancel }: {
  author: string; busy: boolean; error: string;
  onSubmit: (reason: MessageRemovalReason) => void; onCancel: () => void;
}) {
  const [reason, setReason] = useState<MessageRemovalReason>();
  return (
    <form className="confirm removal-form" aria-label={`以${tierName('core')}身分移除`} onSubmit={event => {
      event.preventDefault();
      if (reason) onSubmit(reason);
    }} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onCancel(); } }}>
      <p>移除 {author} 的這則訊息？所有人都只會看到「{messageRemovedLabel}」，原文不保留，也不能復原。工作區還有其他{tierName('core')}時，要另一位{tierName('core')}確認後才會移除。</p>
      <RemovalReasons reason={reason} onPick={setReason} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="submit" className="danger" disabled={!reason || busy}>確認移除</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

/** A message with an open request: waiting for a second core member, and what this viewer may do with it. */
export function PendingRemoval({ removal, me, busy, onDecide }: {
  removal: MessageRemoval; me: string; busy: boolean; onDecide: (decision: RemovalDecision) => void;
}) {
  const mine = removal.requested_by === me;
  return (
    <div className="removal-pending" role="group" aria-label="移除申請">
      <span className="warn">等第二位{tierName('core')}確認（{messageRemovalReasonLabels[removal.reason]}）</span>
      {mine ? (
        <button type="button" className="outline" disabled={busy} onClick={() => { onDecide('withdraw'); }}>撤回</button>
      ) : (
        <>
          <button type="button" className="danger" disabled={busy} onClick={() => { onDecide('confirm'); }}>確認移除</button>
          <button type="button" className="outline" disabled={busy} onClick={() => { onDecide('reject'); }}>拒絕</button>
        </>
      )}
    </div>
  );
}

export interface SummaryOutcome {
  removed: number;
  waiting: number;
  /** Already removed, or already waiting for a second core member (409): nothing left to do, off the list. */
  handled: string[];
  failed: string[];
  /** Stopped at a 429 (the server allows 20 a minute): the rest are not sent and stay on the list. */
  limited: boolean;
}

/**
 * After a removal: Agent work that already took the text, and older 幕僚 summaries to check. The summaries are all
 * ticked; one button removes the ticked ones together, with the same reason.
 */
export function RemovalResult({ removal, topic, describe, onRemoveSummaries, onClose }: {
  removal: MessageRemoval;
  topic?: string | undefined;
  /** A summary's label: its time and the start of its text when it is on screen. */
  describe: (messageId: string) => string;
  onRemoveSummaries: (messageIds: readonly string[]) => Promise<SummaryOutcome>;
  onClose: () => void;
}) {
  const [left, setLeft] = useState<readonly string[]>(removal.summary_ids_to_check);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(removal.summary_ids_to_check));
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SummaryOutcome>();
  const sent = removal.sent_task_ids.length;
  return (
    <section className="removal-result" role="status" aria-label="移除結果">
      <p><strong>訊息已移除。</strong>所有人現在只看到「{messageRemovedLabel}」。</p>
      {sent > 0 && (
        <p className="warn">有 {sent} 項 Agent 工作已經把這則訊息送給執行端，內容收不回來；工作沒有停止，提問人會收到通知。需要時請用「停止」。</p>
      )}
      {removal.topic_to_check === true && <TopicCheck channelId={removal.channel_id} topic={topic} />}
      {left.length > 0 && (
        <form aria-label="要檢查的幕僚摘要" onSubmit={event => {
          event.preventDefault();
          const chosen = left.filter(item => ticked.has(item));
          if (chosen.length === 0) return;
          setBusy(true);
          void onRemoveSummaries(chosen).then(result => {
            setOutcome(result);
            setLeft(current => current.filter(item => !chosen.includes(item) || result.failed.includes(item)));
            // Ticks stay as they were: 再按一次 retries the ones left.
          }).finally(() => { setBusy(false); });
        }}>
          <p>下面 {left.length} 則較早的幕僚摘要沒有記錄引用了哪些工作，可能引用了被移除的內容，請檢查後一起移除。</p>
          <ul>
            {left.map(item => (
              <li key={item}>
                <label>
                  <input type="checkbox" checked={ticked.has(item)} onChange={event => {
                    const on = event.currentTarget.checked;
                    setTicked(current => { const next = new Set(current); if (on) next.add(item); else next.delete(item); return next; });
                  }} />
                  {describe(item)}
                </label>
              </li>
            ))}
          </ul>
          <div className="form-actions">
            <button type="submit" className="danger" disabled={busy || !left.some(item => ticked.has(item))}>
              移除勾選的 {left.filter(item => ticked.has(item)).length} 則摘要</button>
          </div>
        </form>
      )}
      {outcome && (
        <p role="alert">
          {[outcome.removed > 0 && `已移除 ${String(outcome.removed)} 則摘要`,
            outcome.waiting > 0 && `${String(outcome.waiting)} 則等第二位${tierName('core')}確認`,
            outcome.handled.length > 0 && `${String(outcome.handled.length)} 則已經移除或已經在等確認`,
            outcome.limited ? `太多了，請稍後再移除剩下的 ${String(outcome.failed.length)} 則（留在清單上）`
              : outcome.failed.length > 0 && `${String(outcome.failed.length)} 則沒有移除成功，留在清單上`]
            .filter(Boolean).join('；')}。
        </p>
      )}
      <div className="form-actions"><button type="button" onClick={onClose}>關閉</button></div>
    </section>
  );
}

export function TopicCheck({ channelId, topic }: { channelId: string; topic?: string | undefined }) {
  return (
    <p className="warn" aria-label="要檢查的主題名稱">
      {topicCheckNotice(topic)}
      <a href={routeHash(topic ? { view: 'channel', id: channelId, topic } : { view: 'channel', id: channelId })}>
        {topic ? '到這個主題' : '到這個頻道'}</a>
    </p>
  );
}

export function topicCheckNotice(topic?: string) {
  return (topic ? `主題名稱「${topic}」` : '這則訊息所在主題的名稱')
    + '沒有跟著改，可能也有同樣的內容。請' + tierName('core') + '檢查名稱；要換掉名稱，請移除開這個主題的第一則訊息。';
}

/**
 * Removes the summaries one by one with the same reason: removed at once (single core member) or waiting. A 429 stops
 * the rest (they stay on the list for later); a 409 means someone already did it.
 */
export async function removeSummaries(api: MessageRemovalApi, ids: readonly string[], reason: MessageRemovalReason) {
  const outcome: SummaryOutcome = { removed: 0, waiting: 0, handled: [], failed: [], limited: false };
  for (const [index, item] of ids.entries()) {
    try {
      const answer = await api.request(item, reason);
      if (answer.status === 'removed') outcome.removed += 1;
      else outcome.waiting += 1;
    } catch (problem) {
      const status = failureStatus(problem);
      if (status === 429) {
        outcome.limited = true;
        outcome.failed.push(...ids.slice(index));
        break;
      }
      if (status === 409) outcome.handled.push(item);
      else outcome.failed.push(item);
    }
  }
  return outcome;
}

