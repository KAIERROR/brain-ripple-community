// A3 approval card with 「保留草稿」, and the kept draft it turns into.
// Screen structure rewritten from CopilotKit/OpenBot app/src/components/needs-you/board-row.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): one row shape for
// everything that waits on the person, with the title, the detail read in full (never cut, so what an approval
// acts on is read whole before approving), a quiet line of who and when, and the row's own actions. Rewritten
// for plain React (no react-query, no menus measured with ResizeObserver, no CopilotKit runtime) and for Brain
// Ripple's rules: the buttons are 核准, 拒絕 and 保留草稿 (pause the task, keep its content, decide later); a kept
// draft offers 再送核准 (once) or 取消工作; only the original asker keeps or resubmits; typing in a chat is never
// an approval.
import { useState } from 'react';
import type { Approval } from '@brain-ripple/contracts/a2a';
import { isTauri } from '@tauri-apps/api/core';

import { editableFields, notEditableNotice, type EditableDraft } from '../approval-edit.ts';
import { approveOf, pressedByHuman, signedByHuman, useProofNeededCheck } from '../human-press.ts';
import type { SignedScope } from '../human-press.ts';
import type { ButtonClick, HumanAction } from '../notch.tsx';
import type { ApprovalChoice } from '../s5a-api.ts';
import { AllowTool } from './allow-tool.tsx';
import { ApprovalEditor } from './approval-edit-view.tsx';
import { approvalActions, expiresSoon, fillNotice, fillRows, fillTitle, isPaymentApproval, paymentBoundNotice, paymentRows, timeLeft, typedText, when } from './card-rules.ts';
import { PlainDetail, PlainWords, UnseenNote } from './plain-detail.tsx';
import { useNow } from './use-now.ts';

export interface ApprovalEditing {
  draft: () => Promise<EditableDraft | null>;
  send: (draft: EditableDraft, version: { subject: string | null; body: string }) => Promise<void>;
}

export function ApprovalCardView({ approval, agentName, work, me, onDecide, onResubmit, onCancelTask, edit, now: fixedNow, desktop = isTauri() }: {
  approval: Approval;
  agentName: string;
  /** The title of the work it belongs to, when I can see that work. */
  work?: string | undefined;
  me: string;
  onDecide: (decision: ApprovalChoice, proof?: string, scope?: SignedScope) => Promise<void>;
  onResubmit: () => Promise<void>;
  onCancelTask: () => Promise<void>;
  edit?: ApprovalEditing | undefined;
  now?: number | undefined;
  /** A payment is approved in the desktop App only. */
  desktop?: boolean;
}) {
  const clock = useNow();
  const now = fixedNow ?? clock;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<EditableDraft | 'none' | null>(null);
  const actions = approvalActions(approval, me, now);
  useProofNeededCheck(actions.approve);
  const fields = editableFields(approval);
  const elsewhere = isPaymentApproval(approval) && !desktop;
  const canEdit = edit !== undefined && fields.length > 0 && !isPaymentApproval(approval);
  const act = (human: Promise<string | undefined>, action: (proof?: string) => Promise<void>) => {
    setBusy(true);
    setError('');
    human.then(action).catch((problem: unknown) => {
      setError(problem instanceof Error && problem.message ? problem.message : '沒有送出，請再試一次。');
    }).finally(() => { setBusy(false); });
  };
  const kept = actions.state === 'kept';
  // a payment card shows the bound fields one per row, the total on its own line, never as free text.
  const payment = paymentRows(approval);
  const fill = fillRows(approval);
  const press = (kind: HumanAction, action: () => Promise<void>) => (event: ButtonClick) => {
    const human = pressedByHuman(kind, event);
    act(human, () => action());
  };
  const approve = (event: ButtonClick) => {
    const human = signedByHuman('approve', approveOf(approval), event);
    act(human, proof => onDecide('approve', proof));
  };

  return (
    <article className={'approval-card' + (kept ? ' kept' : '')} aria-label={(kept ? '保留的草稿：' : payment ? '付款核准卡：' : '核准卡：') + (fill ? fillTitle : approval.action)}
      data-approval={approval.id}>
      <header>
        <strong>{kept ? '保留的草稿' : payment ? '付款要你核准' : '需要核准'}</strong>
        {kept ? <span>工作暫停中</span> : actions.state === 'pending' ? <span className="wait-tag">等你</span> : <span>已處理</span>}
      </header>
      <dl>
        <div><dt>Agent</dt><dd>{agentName}</dd></div>
        {work && <div><dt>工作</dt><dd><bdi>{work}</bdi></dd></div>}
        {payment
          ? payment.map((row, index) => (
            <div key={String(index)} className={row.label === '總額' ? 'payment-total' : undefined}>
              <dt>{row.label}</dt><dd>{row.label === '總額' ? <strong><PlainWords text={row.value} /></strong> : <PlainWords text={row.value} />}</dd>
            </div>
          ))
          : fill ? <>
            <div><dt>要做的事</dt><dd>{fillTitle}</dd></div>
            {fill.map(row => <div key={row.label}><dt>{row.label}</dt><dd><bdi>{row.value}</bdi></dd></div>)}
          </>
          : <>
            <div><dt>要做的事</dt><dd>{approval.action}</dd></div>
            <div><dt>細節</dt><dd><PlainDetail text={approval.detail} typed={typedText(approval)} /></dd></div>
          </>}
        {!kept && (
          <div className={actions.state === 'pending' && expiresSoon(approval.expires_at, now) ? 'warn-row' : undefined}><dt>到期</dt>
            <dd><time dateTime={approval.expires_at}>{when(approval.expires_at)}</time>（{timeLeft(approval.expires_at, now)}）
              {actions.state === 'pending' && expiresSoon(approval.expires_at, now) && <WarnIcon label="快到期" />}</dd></div>
        )}
      </dl>
      {payment && <UnseenNote texts={payment.map(row => row.value)} />}
      {kept
        ? <p className="muted">{actions.notice ?? (isPaymentApproval(approval)
          ? '這份付款草稿已暫停。請取消這項工作，再重新提出付款。'
          : '工作已暫停，內容都留著，Agent 不會自己繼續。可以再送一次核准，或取消這項工作。')}</p>
        : actions.state === 'pending' && actions.notice && <p className="muted">{actions.notice}</p>}
      {isPaymentApproval(approval) && actions.state === 'pending' &&
        <p className="muted">{payment ? paymentBoundNotice : '付款資料不完整。請拒絕這張卡，再重新提出付款。'}</p>}
      {actions.state === 'pending' && fillNotice(approval) && <p className="muted">{fillNotice(approval)}</p>}
      {actions.state === 'pending' && <p className="muted hint">只有按下按鈕才算數，在對話裡打「好」不算核准。</p>}
      {elsewhere && actions.approve && <p><strong>到桌面 App 核准</strong></p>}
      {editing === 'none' && <p className="muted" role="status">{notEditableNotice}</p>}
      {edit && canEdit && editing !== null && editing !== 'none' && actions.state === 'pending' && actions.approve && (
        <ApprovalEditor draft={editing} fields={fields} busy={busy}
          onSend={(version, event) => { press('approve', () => edit.send(editing, version))(event); }}
          onCancel={() => { setEditing(null); setError(''); }} />
      )}
      <div className="form-actions">
        {actions.state === 'pending' && (editing === null || editing === 'none') && <>
          {!elsewhere && <button type="button" className="primary" disabled={!actions.approve || busy} onClick={approve}>核准</button>}
          {edit && canEdit && actions.approve && editing === null && (
            // Opening the editor decides nothing, so it needs no K-5 press; sending the edited version does (below).
            <button type="button" disabled={busy} title="改主旨或內文，送出就核准你改好的那一版"
              onClick={() => { act(Promise.resolve(undefined), async () => { setEditing((await edit.draft()) ?? 'none'); }); }}>編輯</button>
          )}
          <button type="button" disabled={!actions.reject || busy} onClick={press('reject', () => onDecide('reject'))}>拒絕</button>
          {actions.keepDraft && (
            <button type="button" disabled={busy} title="工作先暫停，內容留著，之後再送核准或取消"
              onClick={press('decide', () => onDecide('keep_draft'))}>保留草稿</button>
          )}
        </>}
        {actions.resubmit && <button type="button" className="primary" disabled={busy} onClick={press('decide', onResubmit)}>再送核准</button>}
        {actions.cancel && <button type="button" disabled={busy} onClick={press('stop', onCancelTask)}>取消工作</button>}
      </div>
      {actions.approve && <AllowTool card={approval} disabled={busy}
        onPress={human => { act(human, proof => onDecide('approve', proof, 'conversation_tool')); }} />}
      {error && <p className="error" role="alert">{error}</p>}
    </article>
  );
}

/** The line icon for warn and danger rows (one icon set). */
export function WarnIcon({ label, danger = false }: { label: string; danger?: boolean }) {
  return (
    <svg className="row-icon" viewBox="0 0 16 16" width="14" height="14" role="img" aria-label={label}>
      {danger
        ? <><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M5 8h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></>
        : <><path d="M8 2.2 14.2 13H1.8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /><path d="M8 6.5v3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /><circle cx="8" cy="11.4" r=".9" fill="currentColor" /></>}
    </svg>
  );
}

