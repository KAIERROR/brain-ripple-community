import { dispatchStatusLabels, dispatchStopNotes, returnCodeLabels } from '@brain-ripple/contracts/dispatch';
import type { DispatchCardDetail, DispatchParty, ReturnCode } from '@brain-ripple/contracts/dispatch';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import { useEffect, useRef, useState } from 'react';

import { ApiFailure } from './api.ts';
import {
  asksLocalConfirm, changedUnderYou, confirmRefusal, isSelfDispatch, keyRefusal, limitedRefusal, localContentSentence, maxCancelReason,
  maxDispatchFiles, maxRedoNote, sharesLocalContent,
} from './dispatch-api.ts';
import type { DispatchApi, DispatchChoice, DispatchCommand, DispatchOutcome } from './dispatch-api.ts';
import { RollupPanel } from './dispatch-rollup.tsx';
import { levelNames } from './kb-api.ts';
import { tierName } from './tier-names.ts';
import { titleHint } from './title-hint.ts';

const maxTransfers = 3;
const date = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });
/** B11: the exact 自動驗收 time, always in Taipei time whatever the device says. */
const taipei = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Taipei' });
const returnCodes = Object.entries(returnCodeLabels) as [ReturnCode, string][];
type Form = 'return' | 'transfer' | 'decline' | 'submit' | 'redo' | 'redispatch' | 'reclaim' | 'cancel';
/** dispatch-routes.ts cancel: every status that has not ended. */
const cancellable = new Set(['needs_confirm', 'pending', 'in_progress', 'transfer_pending', 'returned', 'submitted']);

export function dispatchActions(card: DispatchCardDetail, me: string, outcome?: DispatchOutcome) {
  const executor = card.assignee.kind === 'user' && card.assignee.id === me;
  const supervisor = card.dispatcher.kind === 'user' ? card.dispatcher.id === me : card.origin_user_id === me;
  const active = card.status === 'pending' || card.status === 'in_progress';
  const pending = card.status === 'transfer_pending' && card.pending_transfer;
  // 自派卡 finishes in one step (「完成」, no 待驗收), also when an Agent split the asker's work back to them.
  const self = isSelfDispatch(card, me);
  // 目前驗收人: a person who dispatched reviews it; an Agent reviews through Bridge until it asks the original asker.
  const reviewer = card.dispatcher.kind === 'user' ? card.dispatcher.id === me
    : !!outcome?.askedOrigin && card.origin_user_id === me;
  // Same rules as dispatch-routes.ts: return only from pending/in_progress (the server refuses it while a transfer
  // waits), and the decider is the dispatcher or the asker even when that person asked for the transfer themselves.
  return {
    accept: executor && card.status === 'pending',
    return: executor && active,
    transfer: executor && active,
    capped: card.transfer_count >= maxTransfers,
    withdraw: executor && !!pending && pending.from.id === me,
    decide: supervisor && !!pending && !(pending.to.kind === 'user' && pending.to.id === me),
    confirm: card.status === 'needs_confirm' && card.origin_user_id === me,
    submit: executor && !self && card.status === 'in_progress',
    complete: self && card.status === 'in_progress',
    review: reviewer && !executor && card.status === 'submitted',
    // B4: only a person who dispatched picks the next executor (dispatch-routes.ts redispatch: FORBIDDEN otherwise);
    // an Agent dispatcher redispatches through its Bridge, so nobody on the card gets the button.
    redispatch: card.status === 'returned' && card.dispatcher.kind === 'user' && card.dispatcher.id === me,
    reclaim: card.origin_user_id === me && card.reclaimable
      && (active || card.status === 'transfer_pending'),
    cancel: !executor && (card.origin_user_id === me || (card.dispatcher.kind === 'user' && card.dispatcher.id === me))
      && cancellable.has(card.status),
  };
}

/** Everyone who returned this card; nobody may redispatch it to them (contract `dispatchRedispatch`). */
export function returnedBy(card: DispatchCardDetail): DispatchParty[] {
  return card.events.flatMap(event => event.type === 'returned' && event.actor.kind !== 'system' ? [event.actor] : []);
}

export function dispatchState(card: DispatchCardDetail, me: string) {
  const alreadyHandled = card.handlers.some(party => party.kind === 'user' && party.id === me);
  if (alreadyHandled && card.assignee.id !== me && card.transfer_count > 0) return '已轉交';
  return dispatchStatusLabels[card.status];
}

/** B17: why the card stopped, and whether a waiting transfer went with it (the last request was never decided). */
export function stopInfo(card: DispatchCardDetail) {
  const stop = card.events.findLast(event => event.type === 'stopped');
  const asked = card.events.findLastIndex(event => event.type === 'transfer_requested');
  const settled = card.events.findLastIndex(event =>
    event.type === 'transfer_approved' || event.type === 'transfer_rejected' || event.type === 'transfer_withdrawn');
  return { reason: stop?.note ?? null, voidedTransfer: asked >= 0 && asked > settled,
    by: stop?.actor.kind === 'user' ? stop.actor : null };
}

/** What ended the card. A stop leaves a fixed note with a person as its actor, though nobody cancelled this card itself. */
function stoppedLine({ by, reason }: ReturnType<typeof stopInfo>, me: string, name: (party: DispatchParty) => string) {
  if (!by || reason === dispatchStopNotes.upstream) return '上層工作已取消或停止，這項工作也停了。';
  return `${by.id === me ? '你' : name(by)}${reason === dispatchStopNotes.waiting ? '按了「停止」' : '取消了這一項'}。`;
}

export function DispatchCard({ card, me, api, name, onChanged, onReload, onDismiss, now }: {
  card: DispatchCardDetail;
  me: string;
  api: DispatchApi;
  now: number;
  name: (party: DispatchParty) => string;
  onChanged: (next: DispatchCardDetail) => void;
  onReload: () => Promise<void>;
  /** B17 「知道了」: hide a stopped card from this list. */
  onDismiss?: (() => void) | undefined;
}) {
  const outcome = api.outcome?.(card.id);
  const choices = dispatchActions(card, me, outcome);
  const [form, setForm] = useState<Form>();
  const [reason, setReason] = useState('');
  const [code, setCode] = useState<ReturnCode>('other');
  const [target, setTarget] = useState('');
  const [candidates, setCandidates] = useState<readonly DispatchChoice[]>();
  const [candidateError, setCandidateError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // B16: the command that just failed, so 「再試一次」 sends it again with whatever the form still holds.
  const [failed, setFailed] = useState<DispatchCommand>();
  const [files, setFiles] = useState<readonly string[]>([]);
  // 收回 is asking whether the asker's local content may go back to who dispatched the card.
  const [askLocal, setAskLocal] = useState(false);
  const locked = useRef(false);

  useEffect(() => {
    if (form !== 'transfer' && form !== 'redispatch') return;
    let active = true;
    void api.candidates(card.id).then(
      options => { if (active) setCandidates(options); },
      () => { if (active) setCandidateError(true); },
    );
    return () => { active = false; };
  }, [api, card.id, card.version, form, attempt]);

  function clearForm() {
    setForm(undefined);
    setReason('');
    setTarget('');
    setCode('other');
    setCandidates(undefined);
    setCandidateError(false);
    setError('');
    setFailed(undefined);
    setFiles([]);
    setAskLocal(false);
  }

  async function act(command: DispatchCommand) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setFailed(undefined);
    try {
      const next = await api.act(card, command);
      onChanged(next);
      clearForm();
      // 收回並改派: when the asker also dispatched it, the 改派 form opens on the returned card right away.
      if (command.type === 'reclaim' && dispatchActions(next, me).redispatch) setForm('redispatch');
    } catch (failure) {
      const refused = confirmRefusal(command, failure);
      const limited = limitedRefusal(card, failure);
      if (changedUnderYou(failure)) {
        setError('這項工作已經變了。請確認最新狀態再試一次。');
        await onReload();
      } else if (command.type === 'reclaim' && asksLocalConfirm(failure)) {
        // The card got local content after this page read it: read it again and ask.
        setAskLocal(true);
        await onReload();
      } else if (limited !== undefined) {
        setError(limited);
      } else if (refused !== undefined) {
        // A stopped card stays stopped: read it again, so it shows as it is now, and say why.
        setError(refused);
        await onReload();
      } else {
        const missing = failure instanceof ApiFailure && failure.status === 404;
        const keyRefused = keyRefusal(failure);
        setError(keyRefused ?? (missing ? '找不到這項工作。' : '操作沒有成功。'));
        if (!missing && keyRefused === undefined) setFailed(command);
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  const returners = returnedBy(card);
  // B4: the server leaves them out too; the form never offers someone who returned this card.
  const offered = form === 'redispatch'
    ? candidates?.filter(choice => !returners.some(party => party.kind === choice.party.kind && party.id === choice.party.id))
    : candidates;
  const candidate = offered?.find(choice => choice.party.id === target);
  // 改派 cannot send local content to anyone but the asker's own Agents, so it says so and sends nothing.
  const keepsLocal = form === 'redispatch' && candidate !== undefined && sharesLocalContent(card, me, candidate.party, api);
  // 收回 gives the card back to the dispatcher (the asker when they dispatched it): someone else gets it only after a yes.
  const asksLocal = form === 'reclaim' && sharesLocalContent(card, me, card.dispatcher, api);
  // The question belongs to the 收回 form: a card that can no longer be taken back shows it in no other form.
  const asking = form === 'reclaim' && askLocal;
  const localCount = card.local_content_count ?? 0;
  const formAvailable = form === 'return' ? choices.return
    : form === 'transfer' ? choices.transfer && !choices.capped
    : form === 'submit' ? choices.submit || choices.complete
    : form === 'redispatch' ? choices.redispatch
    : form === 'redo' ? choices.review
    : form === 'reclaim' ? choices.reclaim
    : form === 'cancel' ? choices.cancel : choices.decide;
  const maxReason = form === 'submit' ? 4000 : form === 'transfer' ? 2000 : form === 'redo' ? maxRedoNote
    : form === 'cancel' ? maxCancelReason : 1000;
  const decider = card.dispatcher.kind === 'user' ? name(card.dispatcher) : name({ kind: 'user', id: card.origin_user_id });
  const reviewerName = card.dispatcher.kind === 'agent' && outcome?.askedOrigin
    ? name({ kind: 'user', id: card.origin_user_id }) : name(card.dispatcher);
  const formName = { return: '退回工作', transfer: '申請轉交', decline: '不同意轉交', submit: choices.complete ? '完成' : '送出驗收',
    redo: '退回修改', redispatch: '改派', reclaim: '收回並改派', cancel: '取消這一項' }[form ?? 'return'];
  const needsText = form !== 'redispatch' && form !== 'reclaim';
  const lastReturner = returners.at(-1);
  const dueInHours = card.due_at ? Math.ceil((Date.parse(card.due_at) - now) / 3_600_000) : 0;
  const last = card.events.at(-1);
  const pending = card.pending_transfer;
  const parentId = card.parent.hidden ? null : card.parent.work_item_id ?? card.parent.task_id;
  const parentTitle = parentId ? api.parentTitle?.(parentId) : undefined;
  const open = card.status !== 'done' && card.status !== 'returned' && card.status !== 'stopped';
  // B15: the upper task waits for someone's approval; the card keeps its state and only gets a tag.
  const parentWaiting = open && !card.parent.hidden && !!api.parentWaiting?.(card.id);
  const stopped = card.status === 'stopped' ? stopInfo(card) : undefined;
  const formOpen = form !== undefined && formAvailable;
  // On a phone an open form lies over the whole card, so what went wrong is said inside it.
  const problem = error && <div className="warn" role="alert">
    <p>{error}{failed && form ? '你填的內容還在。' : ''}</p>
    {failed && <div className="form-actions">
      <button type="button" className="primary" disabled={busy} onClick={() => { void act(failed); }}>再試一次</button>
      <button type="button" disabled={busy} onClick={() => { setError(''); setFailed(undefined); }}>取消</button>
    </div>}
  </div>;
  return (
    <article className="decision-card dispatch-card" aria-label={card.title}>
      <header><h3>{card.title}</h3><span className="muted">{dispatchState(card, me)} · {levelNames[card.data_level]}</span>
        {parentWaiting && <span className="state">上層工作等核准</span>}
        {card.has_local_content && <span className="state">含你的本機內容 {localCount} 項</span>}</header>
      <p className="muted">{titleHint}</p>
      {card.due_at && <p className={card.overdue ? 'warn' : 'muted'}>
        期限 <time dateTime={card.due_at}>{date.format(new Date(card.due_at))}</time>
        {card.overdue ? ' · 已逾期' : dueInHours > 0 && choices.return ? ` · 還有約 ${String(dueInHours)} 小時` : ''}
      </p>}
      <dl className="dispatch-facts">
        <dt>派工者</dt><dd>{name(card.dispatcher)}</dd>
        <dt>原始提問人</dt><dd>{name({ kind: 'user', id: card.origin_user_id })}</dd>
        <dt>接手人</dt><dd>{name(card.assignee)}</dd>
        <dt>上層工作</dt>
        <dd>{card.parent.hidden ? '你看不到的工作' : parentTitle
          ? <details><summary>查看上層工作</summary>{parentTitle}
            {card.parent.work_item_id && <RollupPanel api={api} workItemId={card.parent.work_item_id} />}</details>
          : '無可顯示的工作'}</dd>
        <dt>為何交給你</dt><dd>{card.reason}</dd>
        <dt>要交回什麼</dt><dd>{card.expected_output}</dd>
      </dl>
      {/* An Agent wrote them and its output was removed. The card goes on; what its work made is removed by itself. */}
      {card.reason === taskRemovedLabel && <p className="notice">
        這張派工卡的文字{taskRemovedLabel}。{open ? '卡片沒有取消。' : ''}它開出的工作可能還有副本，需要時請{tierName('core')}到那件工作分別移除。
      </p>}
      {pending && <p className="notice">
        {name(pending.from)}申請轉交給{name(pending.to)}。{choices.decide ? '等你同意。' : `等${decider}同意。`}
        目前仍由{name(card.assignee)}負責。原因：{pending.reason}
      </p>}
      {choices.withdraw && <p className="muted">要退回，請先撤回轉交申請。</p>}
      {parentWaiting && <p className="muted">上層工作在等人核准，你這邊照常進行。</p>}
      {choices.confirm && <p className="notice">
        這項是自動派工，超過了你設的自動派工上限，所以先停下來等你確認。確認後才會派給{name(card.assignee)}，這筆不算進上限；不確認就不會派出。
      </p>}
      {stopped && <p className="notice">
        {stoppedLine(stopped, me, name)}
        {stopped.reason ? `原因：${stopped.reason}` : ''}
        {stopped.voidedTransfer ? '待同意的轉交申請已一併作廢。' : ''}
      </p>}
      {last?.note && (last.type === 'transfer_rejected' || last.type === 'returned') &&
        <p className="notice">{last.type === 'transfer_rejected' ? '不同意轉交：' : '退回原因：'}{last.note}</p>}
      {choices.redispatch && lastReturner && <p className="notice">
        {lastReturner.kind === 'user' && lastReturner.id === me ? '你收回了這項工作。' : `${name(lastReturner)}退回了這項工作。`}
        {card.has_local_content ? '這張卡含你的本機內容，只能改派給你自己的 Agent' : '你可以改派給別人'}；不能再派給退回過的人。
      </p>}
      {choices.reclaim && <p className="notice">
        {name(card.assignee)}現在的權限看不到這項工作，沒辦法繼續做。{card.has_local_content
          ? '你可以收回，之後只能再派給你自己的 Agent。' : '你可以收回，再改派給別人。'}
      </p>}
      {card.status === 'returned' && !choices.redispatch && card.dispatcher.kind === 'agent' && <p className="muted">
        已退回給{name(card.dispatcher)}，由它改派。
      </p>}
      {card.status === 'in_progress' && outcome?.redoNote && <p className="notice">
        {outcome.redoCount ? `第 ${String(outcome.redoCount)} 次修改。` : ''}驗收退回修改：{outcome.redoNote}</p>}
      {card.status === 'submitted' && <p className="notice">
        {choices.review && card.dispatcher.kind === 'agent'
          ? `${name(card.dispatcher)}沒有把握，改問你驗收。${name(card.assignee)}交回了成果；自動驗收時間不變。`
          : choices.review ? `等你驗收。${name(card.assignee)}交回了成果。` : `已送驗收，等${reviewerName}驗收。`}
      </p>}
      {(card.status === 'submitted' || card.status === 'done') && outcome?.summary === taskRemovedLabel &&
        <p className="notice">成果的文字{taskRemovedLabel}。</p>}
      {(card.status === 'submitted' || card.status === 'done') && outcome?.summary && outcome.summary !== taskRemovedLabel &&
        <details><summary>查看成果</summary><p className="dispatch-summary">{outcome.summary}</p>
          {!!outcome.files?.length && <p className="muted">附檔：{outcome.files.join('、')}</p>}</details>}
      {card.status === 'submitted' && card.auto_accept_at &&
        <p className="muted">3 天沒有回覆會自動驗收：<time dateTime={card.auto_accept_at}>{taipei.format(new Date(card.auto_accept_at))}</time>（台北時間）</p>}
      {card.status === 'done' && <p className="muted">
        {outcome?.autoAccepted && <span className="state">已自動驗收</span>}
        {outcome?.autoAccepted ? ' 3 天沒有回覆，系統代為驗收。' : ''}
        {outcome?.archivedTo ? `成果已歸檔到${outcome.archivedTo}。` : ''}
        {outcome?.archivedTo && !card.parent.hidden ? '上層工作的空間只放連結，不複製內容。' : ''}
      </p>}
      {!formOpen && problem}
      {formOpen ? (
        <form className="dispatch-form" aria-label={formName}
          onSubmit={event => {
            event.preventDefault();
            if (form === 'redispatch') {
              if (candidate && !keepsLocal) void act({ type: 'redispatch', to: candidate.party });
              return;
            }
            if (form === 'reclaim') {
              // Local content goes back only after the asker says so in the box below; 先不要 sends nothing.
              if (asksLocal && !asking) setAskLocal(true);
              else void act({ type: 'reclaim', ...(asking ? { shareLocal: true } : {}) });
              return;
            }
            if (!reason.trim()) return;
            if (form === 'return') void act({ type: 'return', code, reason });
            if (form === 'transfer' && candidate) void act({ type: 'transfer', to: candidate.party, reason });
            if (form === 'decline') void act({ type: 'decide', approve: false, note: reason });
            if (form === 'submit') void act({ type: choices.complete ? 'complete' : 'submit', summary: reason, ...(files.length ? { files } : {}) });
            if (form === 'redo') void act({ type: 'review', accept: false, note: reason });
            if (form === 'cancel') void act({ type: 'cancel', reason });
          }}>
          {problem}
          {form === 'reclaim' && <p>收回後這項工作會從{name(card.assignee)}那裡拿回來
            {card.status === 'transfer_pending' ? '，待同意的轉交申請也會一併撤回' : ''}。
            {card.dispatcher.kind === 'user' && card.dispatcher.id === me ? '接著選新的接手人。' : `之後由${name(card.dispatcher)}改派。`}</p>}
          {form === 'cancel' && <p>取消後這項工作就停了，不能再恢復。{name(card.assignee)}會看到你寫的原因
            {card.status === 'transfer_pending' ? '；待同意的轉交申請會一併作廢' : ''}。</p>}
          {form === 'return' && <label>退回類別
            <select value={code} disabled={busy} onChange={event => { setCode(event.currentTarget.value as ReturnCode); }}>
              {returnCodes.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>}
          {(form === 'transfer' || form === 'redispatch') && <>
            {candidateError ? <p role="status">候選人讀取失敗。{' '}
              <button type="button" className="link" onClick={() => { setCandidateError(false); setAttempt(current => current + 1); }}>重試</button>
            </p> : <label>{form === 'redispatch' ? '新的接手人' : '接手人'}
              <select value={target} disabled={busy || !offered?.length} required
                onChange={event => { setTarget(event.currentTarget.value); if (!failed) setError(''); }}>
                <option value="">{!offered ? '正在讀取…' : offered.length > 0 ? '選一位接手人'
                  : form === 'redispatch' ? '沒有可改派的對象' : '沒有可轉交的對象'}</option>
                {offered?.map(choice => <option key={choice.party.id} value={choice.party.id}>{choice.name}</option>)}
              </select>
            </label>}
            {keepsLocal && <p className="notice" role="status">{localContentSentence}</p>}
          </>}
          {needsText && <label>{form === 'submit' ? '成果摘要' : form === 'redo' ? '要修改的地方' : form === 'cancel' ? '取消原因' : '原因'}
            <textarea required maxLength={maxReason} disabled={busy} value={reason}
              onChange={event => { setReason(event.currentTarget.value); }} />
          </label>}
          {form === 'submit' && api.canAttach && <div className="dispatch-files">
            <label>附檔（最多 {maxDispatchFiles} 個，可不附）
              <input type="file" multiple disabled={busy || files.length >= maxDispatchFiles}
                onChange={event => {
                  const picked = [...(event.currentTarget.files ?? [])].map(file => file.name);
                  event.currentTarget.value = '';
                  setFiles(current => [...current, ...picked.filter(item => !current.includes(item))].slice(0, maxDispatchFiles));
                }} />
            </label>
            {files.length > 0 && <ul aria-label="已選的附檔">{files.map(file => <li key={file}>{file}{' '}
              <button type="button" className="link" disabled={busy} aria-label={`移除 ${file}`}
                onClick={() => { setFiles(current => current.filter(item => item !== file)); }}>移除</button></li>)}</ul>}
            <p className="muted">示範資料：只記下檔名，不會上傳檔案。</p>
          </div>}
          {asking && <div role="alertdialog" aria-label="交出本機內容" className="notice">
            <p>{`這張卡含你的本機內容${localCount > 0 ? ` ${String(localCount)} 項` : ''}。收回後會交回給${name(card.dispatcher)}，`
              + `${name(card.dispatcher)}看得到這些內容；之後這張卡只能派給你自己的 Agent。`}</p>
            <div className="form-actions">
              <button type="submit" className="primary" disabled={busy}>仍要收回</button>
              <button type="button" disabled={busy} onClick={() => { setAskLocal(false); }}>先不要</button>
            </div>
          </div>}
          {!asking && <div className="form-actions">
            <button type="submit" className="primary"
              disabled={busy || (needsText && !reason.trim()) || ((form === 'transfer' || form === 'redispatch') && !candidate) || keepsLocal}>
              {form === 'return' ? '確認退回' : form === 'decline' ? '確認不同意' : form === 'transfer' ? '送出申請'
                : form === 'redispatch' ? '確認改派' : form === 'reclaim' ? '確認收回' : form === 'cancel' ? '確認取消這一項'
                : form === 'redo' ? '確認退回修改' : choices.complete ? '確認完成' : '送出驗收'}
            </button>
            <button type="button" disabled={busy} onClick={clearForm}>{form === 'cancel' ? '先不要' : '取消'}</button>
          </div>}
        </form>
      ) : <>
        <div className="form-actions">
          {choices.accept && <button type="button" className="primary" disabled={busy} onClick={() => { void act({ type: 'accept' }); }}>接下</button>}
          {choices.return && <button type="button" disabled={busy} onClick={() => { setForm('return'); }}>退回工作</button>}
          {choices.transfer && <button type="button" disabled={busy || choices.capped} onClick={() => { setForm('transfer'); }}>申請轉交</button>}
          {choices.withdraw && <button type="button" disabled={busy} onClick={() => { void act({ type: 'withdraw' }); }}>撤回申請</button>}
          {choices.decide && <>
            <button type="button" className="primary" disabled={busy} onClick={() => { void act({ type: 'decide', approve: true, note: '' }); }}>同意轉交</button>
            <button type="button" disabled={busy} onClick={() => { setForm('decline'); }}>不同意</button>
          </>}
          {choices.submit && <button type="button" className="primary" disabled={busy} onClick={() => { setForm('submit'); }}>
            {outcome?.redoNote ? '補充後再送驗收' : '完成，請驗收'}</button>}
          {choices.complete && <button type="button" className="primary" disabled={busy} onClick={() => { setForm('submit'); }}>完成</button>}
          {choices.review && <>
            <button type="button" className="primary" disabled={busy} onClick={() => { void act({ type: 'review', accept: true, note: '' }); }}>驗收</button>
            <button type="button" disabled={busy} onClick={() => { setForm('redo'); }}>退回修改</button>
          </>}
          {choices.confirm && <button type="button" className="primary" disabled={busy} onClick={() => { void act({ type: 'confirm' }); }}>確認派工</button>}
          {choices.redispatch && <button type="button" className="primary" disabled={busy} onClick={() => { setForm('redispatch'); }}>改派</button>}
          {choices.reclaim && <button type="button" className="primary" disabled={busy} onClick={() => { setForm('reclaim'); }}>收回並改派</button>}
          {choices.cancel && <button type="button" disabled={busy} onClick={() => { setForm('cancel'); }}>取消這一項</button>}
          {stopped && onDismiss && <button type="button" onClick={onDismiss}>知道了</button>}
        </div>
        {choices.transfer && choices.capped && <p className="muted">已達 3 次轉交上限，可以直接退回派工方。</p>}
      </>}
    </article>
  );
}
