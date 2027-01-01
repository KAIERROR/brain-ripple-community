// Approval and level-raise cards inside the Agent DM.
// Screen structure rewritten from CopilotKit/OpenBot app/src/components/approvals/inline-approval.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): a card with a
// title, the reason and the choices; once answered it folds into one line saying what was asked and the answer;
// a failure is said under it. Rewritten for plain React (no react-query, no motion, no CopilotKit runtime) and
// for Brain Ripple's own rules: only the original asker decides, a raise goes up to A2 at most, A3 always asks
// per action, and typing 「好」 in the chat is never an approval.
import { Fragment, useState } from 'react';

import { AllowApp } from '../cards/allow-app.tsx';
import { AllowTool } from '../cards/allow-tool.tsx';
import type { AllowToolCard } from '../cards/allow-tool.tsx';
import type { TypedText } from '../cards/card-rules.ts';
import { PlainDetail } from '../cards/plain-detail.tsx';
import { approveOf, pressedByHuman, signedByHuman, useProofNeededCheck } from '../human-press.ts';
import type { SignedScope } from '../human-press.ts';

export type DecisionValue = 'approve' | 'reject' | 'keep_draft';
export interface DecisionChoice {
  value: DecisionValue;
  label: string;
  description: string;
}

export type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'stopped' | 'kept' | 'resubmitted';
const said: Record<DecisionStatus, string> = {
  pending: '', approved: '已同意', rejected: '已拒絕', expired: '已過期', stopped: '已停止', kept: '已保留草稿', resubmitted: '已重新送核准',
};
const answeredStatus: Record<DecisionValue, DecisionStatus> = { approve: 'approved', reject: 'rejected', keep_draft: 'kept' };

/** How long a card that 「看核准卡」 went to must be there before a press on it counts. */
const CARD_SETTLES_MS = 500;
let wentToCardAt = -Infinity;
/** Going to a card scrolls the page, so the second half of a double press could land on a button of any card there. */
export function noteWentToCard() { wentToCardAt = performance.now(); }

export function InlineDecision({ kind, card, title, caption, detail, typed, rows, detailLabel, expiresAt, status, canDecide, cannotReason, choices, appMac = null, onDecide }: {
  kind: 'approval' | 'raise';
  card: AllowToolCard;
  title: string;
  caption: string;
  detail?: string | undefined;
  /** The words a step types, shown under the detail. */
  typed?: TypedText | null | undefined;
  /** Shown instead of the detail, as plain text. Each value keeps its own writing direction, so it cannot turn what is
   *  written around it. */
  rows?: readonly { label: string; value: string }[] | undefined;
  /** Shown before the detail, e.g. 「Agent 的說法」 for words the agent wrote. */
  detailLabel?: string | undefined;
  expiresAt?: string | undefined;
  // 'pending' shows the choices; anything else shows the answered line.
  status: DecisionStatus;
  canDecide: boolean;
  cannotReason?: string | undefined;
  choices: readonly DecisionChoice[];
  /** The Mac that may offer 「這次對話、這個 App：看、捲動、打字都允許」 on this card (card-rules allowAppMac). */
  appMac?: string | null;
  // Only these buttons decide a card: there are no ✅ / ❌ reactions under it.
  /** `proof`: the desktop app's signature of an approve, sent along. */
  onDecide: (value: DecisionValue, proof?: string, scope?: SignedScope) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [answered, setAnswered] = useState<DecisionValue>();
  useProofNeededCheck(status === 'pending' && canDecide);
  const label = kind === 'approval' ? '核准卡：' + title : '放寬卡：' + title;
  // The server's answer wins once it arrives (another tab, expiry); until then the press shown here.
  const shown = status === 'pending' && answered ? answeredStatus[answered] : status;
  const press = (value: DecisionValue, human: Promise<string | undefined>, run: (proof?: string) => Promise<void>) => {
    setBusy(true);
    setError('');
    human.then(run).then(() => { setAnswered(value); }, (problem: unknown) => {
      setError(problem instanceof Error && problem.message ? problem.message : '沒有送出決定，請再試一次。');
    }).finally(() => { setBusy(false); });
  };

  if (shown !== 'pending') {
    return (
      <p className={'decision-line ' + shown} role="status" aria-label={label}>
        <strong>{said[shown]}：</strong>{title}
      </p>
    );
  }

  return (
    // data-card and the tabindex: 「看核准卡」 on the step that waits for this card moves here.
    <section className={'inline-decision ' + kind} aria-label={label} data-card={card.id} tabIndex={-1}
      onClickCapture={event => { if (event.timeStamp - wentToCardAt < CARD_SETTLES_MS) event.stopPropagation(); }}>
      <header>
        {kind === 'approval' ? <strong className="wait-tag">等你核准</strong> : <><strong>要放寬這件工作的動作上限</strong><span className="wait-tag">等你</span></>}
        {expiresAt && <small>到期 <time dateTime={expiresAt}>{new Date(expiresAt).toLocaleString('zh-TW')}</time></small>}
      </header>
      <h3>{title}</h3>
      <p className="caption">{caption}</p>
      {detail && detailLabel && <p className="muted detail-label">{detailLabel}：</p>}
      {rows ? <p className="detail">{rows.map(row => <Fragment key={row.label}>{row.label}：<bdi>{row.value}</bdi>{'\n'}</Fragment>)}</p>
        : (Boolean(detail) || Boolean(typed)) && <PlainDetail text={detail ?? ''} typed={typed} />}
      {!canDecide && <p className="muted">{cannotReason ?? '只有原始提問人可以決定。'}</p>}
      <div className="decision-choices" role="group" aria-label="你的決定">
        {choices.map(choice => (
          <button key={choice.value} type="button" className={choice.value === 'approve' ? 'primary' : ''}
            disabled={!canDecide || busy} title={choice.description}
            onClick={event => {
              const human = choice.value === 'approve'
                ? signedByHuman('approve', approveOf(card), event)
                : pressedByHuman(choice.value === 'reject' ? 'reject' : 'decide', event);
              press(choice.value, human, proof => onDecide(choice.value, proof));
            }}>{choice.label}</button>
        ))}
      </div>
      {canDecide && <AllowTool card={card} disabled={busy}
        onPress={human => { press('approve', human, proof => onDecide('approve', proof, 'conversation_tool')); }} />}
      {canDecide && <AllowApp cardId={card.id} mac={appMac} disabled={busy} onPress={event => {
        press('approve', signedByHuman('approve', approveOf(card), event, 'conversation_app'), proof => onDecide('approve', proof, 'conversation_app'));
      }} />}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
