import { useEffect, useState } from 'react';

import type { DataLevel, KbApi, KbDocDetail, KbShareResult, KbShareSpace, KbShareSuggestion } from './kb-api.ts';
import { ShareConflict, levelNames, spaceName } from './kb-api.ts';
import type { Route } from './route.ts';

const order: DataLevel[] = ['public', 'internal', 'confidential', 'secret'];
const dateTime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });
const errorText = (problem: unknown) => problem instanceof Error ? problem.message : '服務暫時無法處理請求，請稍後再試。';

/** The level to start from in a space: the suggestion, moved into the space's range when it falls outside. */
export function startLevel(suggested: DataLevel, levels: readonly DataLevel[]): DataLevel {
  if (levels.includes(suggested)) return suggested;
  const lowest = levels[0];
  const highest = levels[levels.length - 1];
  if (lowest === undefined || highest === undefined) return suggested;
  return order.indexOf(suggested) < order.indexOf(lowest) ? lowest : highest;
}

/** Where the starting level came from, in words: an AI suggestion, or a default with the reason no AI was asked. */
export function suggestionNote(suggestion: KbShareSuggestion): string {
  const level = levelNames[suggestion.level];
  if (suggestion.by === 'ai') return 'AI 建議：' + level + '（只看了標題和前 2,000 字，請自己確認）';
  if (suggestion.reason === 'confidential') return '預設值：' + level + '（這份是機密以上，不交給 AI 判斷）';
  if (suggestion.reason === 'excluded') return '預設值：' + level + '（這份在 AI 排除清單上，不交給 AI 判斷）';
  return '預設值：' + level + '（還沒接上你的 AI，這不是 AI 的判斷）';
}

/** Why the starting level differs from the suggestion, or ''. */
export function rangeNote(suggested: DataLevel, levels: readonly DataLevel[]): string {
  const start = startLevel(suggested, levels);
  if (start === suggested) return '';
  return order.indexOf(start) > order.indexOf(suggested)
    ? '這個空間最低是「' + levelNames[start] + '」，所以從這裡開始。'
    : '你在這個空間最高只能選「' + levelNames[start] + '」。';
}

const kindNames = { tenant: '全公司', channel: '頻道' } as const;

export interface SharePanelProps {
  spaces: KbShareSpace[] | undefined;
  suggestion: KbShareSuggestion | undefined;
  copies: NonNullable<KbDocDetail['company_copies']>;
  spaceId: string;
  level: DataLevel | undefined;
  busy: boolean;
  error: string;
  /** The server refused: the copy was edited (at this time) since the last share. */
  conflict?: { modifiedAt: string } | undefined;
  onSpace: (spaceId: string) => void;
  onLevel: (level: DataLevel) => void;
  onConfirm: () => void;
  /** 「仍要分享」 */
  onReplace: () => void;
  onCancel: () => void;
}

/** The question before a share that would replace somebody's edit (wording: 產品設計, G1 檔). */
export function ReplaceQuestion({ modifiedAt, busy, onReplace, onCancel }: {
  modifiedAt: string; busy: boolean; onReplace: () => void; onCancel: () => void;
}) {
  return (
    <div className="kb-share-conflict" role="alert">
      <p><strong>公司那份在你上次分享後有人改過</strong>（最後修改：{dateTime.format(new Date(modifiedAt))}）。再分享會換成你的版本，目前這版會留在版本紀錄，可以還原。</p>
      <p className="kb-share-actions">
        <button type="button" className="primary" disabled={busy} onClick={onReplace}>{busy ? '分享中…' : '仍要分享'}</button>{' '}
        <button type="button" className="outline" disabled={busy} onClick={onCancel}>取消</button>
      </p>
    </div>
  );
}

/** The share form itself, without loading: rendered as-is by the tests. */
export function SharePanel(props: SharePanelProps) {
  const { spaces, suggestion, copies, spaceId, level, busy, error } = props;
  const chosen = spaces?.find(space => space.space_id === spaceId);
  return (
    <section className="kb-share" aria-label="分享到公司">
      <h2>分享到公司</h2>
      <p className="muted">公司會拿到一份副本，屬於公司：你之後離開或刪掉原件，副本都還在；原件改了不會自己更新。</p>
      {error && <p className="error" role="alert">{error}</p>}
      {!spaces || !suggestion ? <p className="muted">載入中…</p> : spaces.length === 0
        ? <p role="status">目前沒有你能分享到的公司空間。</p> : (
          <form onSubmit={event => { event.preventDefault(); props.onConfirm(); }}>
            <fieldset>
              <legend>分享到哪裡</legend>
              {spaces.map(space => {
                const copy = copies.find(one => one.space_id === space.space_id);
                return (
                  <label key={space.space_id} className="kb-share-space">
                    <input type="radio" name="kb-share-space" value={space.space_id} checked={space.space_id === spaceId}
                      onChange={() => { props.onSpace(space.space_id); }} />
                    {' ' + spaceName(space.space)} <span className="muted">· {kindNames[space.kind]}
                      {copy && (copy.outdated ? ' · 已有一份（是舊的，這次會更新它）' : ' · 已有一份')}</span>
                  </label>
                );
              })}
            </fieldset>
            {chosen && level && (
              <fieldset>
                <legend>等級</legend>
                <p className="kb-share-suggestion" role="note">{suggestionNote(suggestion)}</p>
                {rangeNote(suggestion.level, chosen.levels) && <p className="muted">{rangeNote(suggestion.level, chosen.levels)}</p>}
                <label>副本的等級{' '}
                  <select aria-label="副本的等級" value={level}
                    onChange={event => { props.onLevel(event.currentTarget.value as DataLevel); }}>
                    {chosen.levels.map(one => <option key={one} value={one}>{levelNames[one]}</option>)}
                  </select>
                </label>
              </fieldset>
            )}
            {props.conflict ? (
              <ReplaceQuestion modifiedAt={props.conflict.modifiedAt} busy={busy} onReplace={props.onReplace}
                onCancel={props.onCancel} />
            ) : <p className="kb-share-actions">
              <button type="submit" className="primary" disabled={busy || !chosen || !level}>
                {busy ? '分享中…' : '確認分享'}</button>{' '}
              <button type="button" className="outline" disabled={busy} onClick={props.onCancel}>取消</button>
            </p>}
          </form>
        )}
    </section>
  );
}

/** The copies already in company spaces, with the reminder for an old one. */
export function CompanyCopies({ copies, onOpen, onUpdate }: {
  copies: NonNullable<KbDocDetail['company_copies']>; onOpen: (route: Route) => void; onUpdate: (spaceId: string) => void;
}) {
  if (copies.length === 0) return null;
  return (
    <section aria-label="公司那份" className="kb-company-copies">
      <h2>公司那份</h2>
      <ul>
        {copies.map(copy => (
          <li key={copy.doc_id}>
            <a href={'#/kb-doc/' + encodeURIComponent(copy.doc_id)} onClick={event => {
              event.preventDefault();
              onOpen({ view: 'kb-doc', id: copy.doc_id });
            }}>{spaceName(copy.space)}</a>
            {copy.outdated && <span role="note"> · 公司那份是舊的，要更新嗎？{' '}
              <button type="button" className="link" onClick={() => { onUpdate(copy.space_id); }}>更新</button></span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 「分享到公司」 for the page of one's own personal document (the detail carries company_copies only there). */
export function ShareToCompany({ api, doc, onOpen, onShared }: {
  api: KbApi; doc: KbDocDetail; onOpen: (route: Route) => void; onShared: () => void;
}) {
  const copies = doc.company_copies ?? [];
  const [open, setOpen] = useState(false);
  const [spaces, setSpaces] = useState<KbShareSpace[]>();
  const [suggestion, setSuggestion] = useState<KbShareSuggestion>();
  const [spaceId, setSpaceId] = useState('');
  const [level, setLevel] = useState<DataLevel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<ShareConflict>();
  const [done, setDone] = useState<{ result: KbShareResult; space: string }>();
  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    Promise.all([api.shareSpaces(doc.id), api.suggestShareLevel(doc.id)]).then(([nextSpaces, nextSuggestion]) => {
      if (!active) return;
      setSpaces(nextSpaces);
      setSuggestion(nextSuggestion);
    }, (problem: unknown) => { if (active) setError(errorText(problem)); });
    return () => { active = false; };
  }, [api, doc.id, open]);
  // The person's own choice, else the starting level of the chosen space (also for a space chosen before the list
  // arrived: 「更新」 on an old copy).
  const chosen = spaces?.find(space => space.space_id === spaceId);
  const effective = level ?? (chosen && suggestion ? startLevel(suggestion.level, chosen.levels) : undefined);
  const start = (space = '') => {
    setOpen(true);
    setDone(undefined);
    setError('');
    setConflict(undefined);
    setSpaceId(space);
    setLevel(undefined);
  };
  const share = (replaceRevision?: number) => {
    if (!chosen || !effective) return;
    setBusy(true);
    setError('');
    api.shareToCompany(doc.id, chosen.space_id, effective, replaceRevision).then(result => {
      setDone({ result, space: chosen.space });
      setConflict(undefined);
      setOpen(false);
      onShared();
    }, (problem: unknown) => {
      setConflict(problem instanceof ShareConflict ? problem : undefined);
      if (!(problem instanceof ShareConflict)) setError(errorText(problem));
    }).finally(() => { setBusy(false); });
  };
  return (
    <>
      <CompanyCopies copies={copies} onOpen={onOpen} onUpdate={space => { start(space); }} />
      {done && <p role="status" className="kb-share-done">已分享到「{spaceName(done.space)}」，等級：{levelNames[done.result.data_level]}
        {done.result.changed ? '' : '（內容和公司那份一樣，沒有新增版本）'}。{' '}
        <a href={'#/kb-doc/' + encodeURIComponent(done.result.copy_id)} onClick={event => {
          event.preventDefault();
          onOpen({ view: 'kb-doc', id: done.result.copy_id });
        }}>打開公司那份</a></p>}
      {!open ? <p><button type="button" className="outline" onClick={() => { start(); }}>分享到公司</button></p> : (
        <SharePanel spaces={spaces} suggestion={suggestion} copies={copies} spaceId={spaceId} level={effective} busy={busy}
          error={error} conflict={conflict}
          onSpace={next => { setSpaceId(next); setLevel(undefined); setConflict(undefined); }}
          onLevel={setLevel}
          onCancel={() => { setOpen(false); }}
          onConfirm={() => { share(); }}
          onReplace={() => { if (conflict) share(conflict.revision); }} />
      )}
    </>
  );
}
