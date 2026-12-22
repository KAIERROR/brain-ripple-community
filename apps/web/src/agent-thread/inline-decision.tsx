// Approval and level-raise cards inside the Agent DM.
// Screen structure rewritten from CopilotKit/OpenBot app/src/components/approvals/inline-approval.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): a card with a
// title, the reason and the choices; once answered it folds into one line saying what was asked and the answer;
// a failure is said under it. Rewritten for plain React (no react-query, no motion, no CopilotKit runtime) and
// for Brain Ripple's own rules: only the original asker decides, a raise goes up to A2 at most, A3 always asks
// per action, and typing 「好」 in the chat is never an approval.
import { Fragment, useState } from 'react';

import { approvalReactions } from '@brain-ripple/contracts/dm';

import { AgentText } from '../agent-text.tsx';
import { approveOf, pressedByHuman, signedByHuman } from '../human-press.ts';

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

export function InlineDecision({ kind, card, title, caption, detail, rows, detailLabel, expiresAt, status, canDecide, cannotReason, choices, onDecide, onReact }: {
  kind: 'approval' | 'raise';
  card: { id: string; created_at: string; kind?: string | undefined };
  title: string;
  caption: string;
  detail?: string | undefined;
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
  /** `proof`: the desktop app's signature of an approve, sent along. */
  onDecide: (value: DecisionValue, proof?: string) => Promise<void>;
  onReact?: ((value: 'approve' | 'reject') => Promise<void>) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [answered, setAnswered] = useState<DecisionValue>();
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
    <section className={'inline-decision ' + kind} aria-label={label}>
      <header>
        {kind === 'approval' ? <strong className="wait-tag">等你核准</strong> : <><strong>要放寬這件工作的動作上限</strong><span className="wait-tag">等你</span></>}
        {expiresAt && <small>到期 <time dateTime={expiresAt}>{new Date(expiresAt).toLocaleString('zh-TW')}</time></small>}
      </header>
      <h3>{title}</h3>
      <p className="caption">{caption}</p>
      {detail && detailLabel && <p className="muted detail-label">{detailLabel}：</p>}
      {rows ? <p className="detail">{rows.map(row => <Fragment key={row.label}>{row.label}：<bdi>{row.value}</bdi>{'\n'}</Fragment>)}</p>
        : detail && <AgentText text={detail} className="detail" />}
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
      {onReact && canDecide && (
        <div className="decision-reactions" role="group" aria-label="表情回應">
          {Object.entries(approvalReactions).map(([emoji, value]) => (
            <button key={emoji} type="button" disabled={busy}
              aria-label={`按 ${emoji}（${value === 'approve' ? '同意' : '拒絕'}）`}
              onClick={event => {
                // No signature: while Computer Use may run, the server refuses a reaction and says to use the app.
                const human = pressedByHuman(value, event);
                press(value, human, () => onReact(value));
              }}>{emoji}</button>
          ))}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
