import { dispatchStatusLabels } from '@brain-ripple/contracts/dispatch';
import { useEffect, useRef, useState } from 'react';

import { ApiFailure } from './api.ts';
import { keyRefusal } from './dispatch-api.ts';
import type { DispatchApi, DispatchRollup } from './dispatch-api.ts';

const taipei = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Taipei' });
const maxNote = 4000;

type Load = { state: 'loading' } | { state: 'hidden' } | { state: 'failed' } | { state: 'ready'; rollup: DispatchRollup };

export function RollupPanel({ api, workItemId }: { api: DispatchApi; workItemId: string }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);

  useEffect(() => {
    if (!api.rollup) return;
    let active = true;
    void api.rollup(workItemId).then(
      rollup => { if (active) setLoad({ state: 'ready', rollup }); },
      (failure: unknown) => { if (active) setLoad({ state: failure instanceof ApiFailure && failure.status === 404 ? 'hidden' : 'failed' }); },
    );
    return () => { active = false; };
  }, [api, workItemId, attempt]);

  if (!api.rollup || load.state === 'hidden') return null;

  async function save(rollup: DispatchRollup) {
    if (locked.current || !api.saveRollupNote) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      setLoad({ state: 'ready', rollup: await api.saveRollupNote(workItemId, rollup.version, draft.trim()) });
      setEditing(false);
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 409) {
        setError('這項工作已經變了。已重新載入，請確認後再改。');
        setEditing(false);
        setAttempt(current => current + 1);
      } else {
        setError(keyRefusal(failure)
          ?? (failure instanceof ApiFailure && failure.status === 403 ? '你不能改這份總整理。' : '沒有存成功。請再試一次。'));
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return <section className="dispatch-rollup" aria-label="成果總整理">
    <h4>成果總整理</h4>
    {load.state === 'loading' && <p role="status">正在讀取總整理…</p>}
    {load.state === 'failed' && <p role="status">讀不到總整理。{' '}
      <button type="button" className="link" onClick={() => { setAttempt(current => current + 1); }}>重試</button></p>}
    {load.state === 'ready' && <>
      {editing ? <form aria-label="編輯總整理" onSubmit={event => { event.preventDefault(); void save(load.rollup); }}>
        <label>總整理
          <textarea maxLength={maxNote} disabled={busy} value={draft} onChange={event => { setDraft(event.currentTarget.value); }} />
        </label>
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>儲存總整理</button>
          <button type="button" disabled={busy} onClick={() => { setEditing(false); setError(''); }}>取消</button>
        </div>
      </form> : <>
        <p className={load.rollup.note ? 'dispatch-summary' : 'muted'}>{load.rollup.note ?? '還沒有人寫總整理。'}</p>
        {load.rollup.can_edit && <button type="button" onClick={() => { setDraft(load.rollup.note ?? ''); setEditing(true); }}>
          {load.rollup.note ? '修改總整理' : '寫總整理'}</button>}
      </>}
      {error && <p className="warn" role="alert">{error}</p>}
      {load.rollup.links.length === 0 ? <p className="muted">子工作還沒有驗收的成果。</p> : <ul aria-label="子工作成果">
        {load.rollup.links.map((link, index) => link.visible
          ? <li key={link.card_id}>{link.title}
            <span className="muted"> · {dispatchStatusLabels[link.status]}
              {link.accepted_at && <> · 驗收於 <time dateTime={link.accepted_at}>{taipei.format(new Date(link.accepted_at))}</time></>}</span></li>
          : <li key={'hidden-' + String(index)} className="muted">你看不到的工作</li>)}
      </ul>}
      <p className="muted">這裡只放連結，成果本身留在各子工作自己的空間。</p>
    </>}
  </section>;
}
