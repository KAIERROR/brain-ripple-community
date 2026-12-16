import { useEffect, useRef, useState } from 'react';

import {
  diffLines, diffText, fixedFieldsHint, revisionBodyMax, revisionHint, revisionProblem, revisionSubjectMax,
  type EditableDraft, type EditableField, type RevisedSend,
} from '../approval-edit.ts';
import type { ButtonClick } from '../notch.tsx';

export function DiffView({ original, revised, label }: {
  original: { subject: string | null; body: string };
  revised: { subject: string | null; body: string };
  label: string;
}) {
  const lines = diffLines(diffText(original), diffText(revised));
  return (
    <div className="approval-diff" role="region" aria-label={label}>
      {lines.map((line, index) => line.kind === 'same'
        ? <div key={index} className="same">{line.text || ' '}</div>
        : line.kind === 'del'
          ? <del key={index} aria-label={'刪去：' + line.text}>{line.text || ' '}</del>
          : <ins key={index} aria-label={'加入：' + line.text}>{line.text || ' '}</ins>)}
    </div>
  );
}

export function ApprovalEditor({ draft, fields, busy, onSend, onCancel }: {
  draft: EditableDraft;
  /** What the server lets change on this card; the rest stays read-only. */
  fields: readonly EditableField[];
  busy: boolean;
  /** Sending the edited version approves it, so the card checks this press as the person's own (K-5). */
  onSend: (version: { subject: string | null; body: string }, event: ButtonClick) => void;
  onCancel: () => void;
}) {
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const problem = revisionProblem(draft, subject, body);
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // The card opens the editor while its 編輯 request is still busy, and a disabled field cannot take focus,
  // so focus once, on the first render where the fields are enabled.
  const focused = useRef(false);
  useEffect(() => {
    if (busy || focused.current) return;
    focused.current = true;
    (draft.subject !== null && fields.includes('subject') ? subjectRef.current : bodyRef.current)?.focus();
  }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps -- once, when the editor first becomes usable
  return (
    <section className="approval-edit" aria-label="編輯內文">
      {draft.fixed.length > 0 && <>
        <dl className="fixed-fields">
          {draft.fixed.map(field => <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}
        </dl>
        <p className="muted hint">{fixedFieldsHint}</p>
      </>}
      {subject !== null && (
        <label>主旨
          <input ref={subjectRef} value={subject} maxLength={revisionSubjectMax} disabled={busy} readOnly={!fields.includes('subject')} onChange={event => { setSubject(event.target.value); }} />
        </label>
      )}
      <label>內文
        <textarea ref={bodyRef} value={body} rows={8} maxLength={revisionBodyMax} disabled={busy} readOnly={!fields.includes('body')} onChange={event => { setBody(event.target.value); }} />
      </label>
      <DiffView original={draft} revised={{ subject, body }} label="和原稿的差異" />
      {problem && <p className="muted">{problem}</p>}
      <p className="muted hint">{revisionHint}</p>
      <div className="form-actions">
        <button type="button" className="primary" disabled={busy || problem !== null} onClick={event => { onSend({ subject, body }, event); }}>
          送出編輯後版本
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>取消編輯</button>
      </div>
    </section>
  );
}

/** Left on 要我處理 after an edited send: what went out, with the original next to it. */
export function RevisedSendNote({ sent, agentName, onDismiss }: { sent: RevisedSend; agentName: string; onDismiss: () => void }) {
  return (
    <article className="approval-card revised" aria-label={'已編輯後送出：' + sent.action}>
      <header><strong>已編輯後送出</strong><span>{agentName}</span></header>
      <p className="muted">{sent.action}：Agent 照你編輯後的版本執行一次，原稿和修訂都留在稽核紀錄。</p>
      <details>
        <summary>看原稿和送出版本的差異</summary>
        <DiffView original={sent.original} revised={sent.sent} label="原稿和送出版本的差異" />
      </details>
      <div className="form-actions"><button type="button" onClick={onDismiss}>知道了</button></div>
    </article>
  );
}
