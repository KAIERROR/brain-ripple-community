import { useEffect, useRef, useState } from 'react';

import { graphUnfinishedStatuses, graphStatusNames, graphTypeNames, graphTypes } from './graph-api.ts';
import type { GraphApi, GraphQuery, GraphRow, GraphType } from './graph-api.ts';
import { levelNames } from './kb-api.ts';
import { LinedText } from './lined-text.tsx';
import type { Route } from './route.ts';

const pageSize = 20;
const when = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short' });

type Load = { key: string } & (
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ready'; items: GraphRow[]; total: number; next: string | null; more: 'idle' | 'loading' | 'failed' });

export function GraphPage({ api, onOpen, memberName }: {
  api: GraphApi | undefined; onOpen: (route: Route) => void; memberName: (id: string) => string;
}) {
  const [type, setType] = useState<GraphType | 'all'>('all');
  const [status, setStatus] = useState<GraphQuery['status']>('unfinished');
  const [mine, setMine] = useState(true);
  const [loaded, setLoad] = useState<Load>({ key: '', state: 'loading' });
  const [open, setOpen] = useState<GraphRow>();
  const [attempt, setAttempt] = useState(0);
  const request = useRef(0);
  const query = { type, status, mine, limit: pageSize };
  // A filter change shows 「正在讀取」 until its own answer arrives; an older answer never shows under new filters.
  const key = [type, status, String(mine), String(attempt)].join('|');
  const load: Load = loaded.key === key ? loaded : { key, state: 'loading' };

  useEffect(() => {
    if (!api) return;
    const id = ++request.current;
    void api({ type, status, mine, limit: pageSize }).then(
      page => { if (id === request.current) setLoad({ key, state: 'ready', items: page.items, total: page.total, next: page.next_after, more: 'idle' }); },
      () => { if (id === request.current) setLoad({ key, state: 'failed' }); },
    );
  }, [api, type, status, mine, attempt, key]);

  async function more() {
    if (!api || load.state !== 'ready' || !load.next || load.more === 'loading') return;
    const id = request.current;
    setLoad({ ...load, more: 'loading' });
    try {
      const page = await api({ ...query, after: load.next });
      if (id !== request.current) return;
      setLoad(current => current.state === 'ready'
        ? { ...current, items: [...current.items, ...page.items], total: page.total, next: page.next_after, more: 'idle' } : current);
    } catch {
      if (id === request.current) setLoad(current => current.state === 'ready' ? { ...current, more: 'failed' } : current);
    }
  }

  const statuses = type === 'all' ? [] : Object.entries(graphStatusNames[type]);
  return (
    <main className="content graph-page">
      <header className="section-header">
        <h1>工作圖檢視</h1>
      </header>
      <p className="muted">工作項、等待、決定、執行紀錄放在同一張表。型別固定四種；要修改時，到原本的地方用原本的按鈕改。</p>
      {!api ? <p className="muted">這個檢視還沒接上伺服器。</p> : <>
        <div className="tabs" role="group" aria-label="型別">
          {(['all', ...graphTypes] as const).map(key => (
            <button key={key} type="button" aria-current={type === key ? 'true' : undefined}
              onClick={() => { setType(key); setStatus(current => current === 'all' || current === 'unfinished' ? current : 'unfinished'); setOpen(undefined); }}>
              {key === 'all' ? '全部' : graphTypeNames[key]}
            </button>
          ))}
        </div>
        <div className="filter">
          <label className="toggle">
            <input type="checkbox" checked={mine} onChange={event => { setMine(event.currentTarget.checked); }} />
            只看我負責的
          </label>
          <label>狀態{' '}
            <select value={status} onChange={event => { setStatus(event.currentTarget.value); }}>
              <option value="unfinished">未結束</option>
              <option value="all">全部</option>
              {statuses.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <span className="muted">依更新時間排序</span>
        </div>
        {load.state === 'loading' && <p role="status">正在讀取…</p>}
        {load.state === 'failed' && <p role="alert" className="error">讀不到工作圖。{' '}
          <button type="button" className="link" onClick={() => { setAttempt(current => current + 1); }}>重試</button></p>}
        {load.state === 'ready' && <>
          <p className="muted" role="status">共 {load.total} 筆。你無權查看的物件不會列出，也不算進筆數。</p>
          {load.items.length === 0 ? <p className="muted">沒有符合的物件。</p> : <div className="table-wrap">
            <table aria-label="工作圖物件">
              <thead><tr><th>型別</th><th>標題</th><th>狀態</th><th>負責</th><th>建立者</th><th>資料等級</th><th>更新</th></tr></thead>
              <tbody>
                {load.items.map(row => <tr key={row.id} aria-selected={open?.id === row.id}>
                  <td className="nowrap">{graphTypeNames[row.type]}</td>
                  <td><button type="button" className="link row-title" onClick={() => { setOpen(row); }}>{row.title}</button>
                    {row.parent_title && <small>屬於「{row.parent_title}」</small>}</td>
                  <td><span className="state">{graphStatusNames[row.type][row.status] ?? row.status}</span></td>
                  <td>{ownerName(row, memberName)}</td>
                  <td>{memberName(row.created_by)}</td>
                  <td className="nowrap">{row.data_level ? levelNames[row.data_level] : '—'}</td>
                  <td className="nowrap"><time dateTime={row.updated_at}>{when.format(new Date(row.updated_at))}</time></td>
                </tr>)}
              </tbody>
            </table>
          </div>}
          {load.next && <button type="button" disabled={load.more === 'loading'} onClick={() => { void more(); }}>
            {load.more === 'loading' ? '正在讀取…' : '載入更多'}</button>}
          {load.more === 'failed' && <p role="alert" className="error">下一頁讀不到，請再按一次「載入更多」。</p>}
          <section className="graph-hidden" aria-label="你看不到的項目">
            <h2>你看不到的項目</h2>
            <p className="muted">目前沒有可以顯示的內容。你沒有權限的物件不會出現在這張表，也不算進筆數。</p>
          </section>
        </>}
        {open && <GraphDrawer row={open} memberName={memberName} onClose={() => { setOpen(undefined); }} onOpen={onOpen} />}
      </>}
    </main>
  );
}

/** Who is on the row: a member by name, or the outside party a wait is on. */
function ownerName(row: GraphRow, memberName: (id: string) => string) {
  return row.owner_id ? memberName(row.owner_id) : row.owner_external ?? '—';
}

/** The original object's own page, where it has one (a decision); it applies its own permission again. */
function routeOf(row: GraphRow): Route | undefined {
  return row.type === 'decision' ? { view: 'decision', id: row.id } : undefined;
}

export function GraphDrawer({ row, memberName, onClose, onOpen }: {
  row: GraphRow; memberName: (id: string) => string; onClose: () => void; onOpen: (route: Route) => void;
}) {
  const route = routeOf(row);
  return <aside className="graph-drawer" aria-label={row.title}>
    <header className="section-header">
      <h2>{row.title}</h2>
      <button type="button" onClick={onClose}>關閉</button>
    </header>
    <dl className="dispatch-facts">
      <dt>型別</dt><dd>{graphTypeNames[row.type]}</dd>
      <dt>狀態</dt><dd>{graphStatusNames[row.type][row.status] ?? row.status}
        {graphUnfinishedStatuses[row.type].includes(row.status) ? '（未結束）' : ''}</dd>
      <dt>負責</dt><dd>{ownerName(row, memberName)}</dd>
      <dt>建立者</dt><dd>{memberName(row.created_by)}</dd>
      {row.data_level && <><dt>資料等級</dt><dd>{levelNames[row.data_level]}</dd></>}
      {row.parent_title && <><dt>屬於</dt><dd>{row.parent_title}</dd></>}
      <dt>內容</dt><dd><LinedText text={row.detail} /></dd>
    </dl>
    {route && <button type="button" className="primary" onClick={() => { onOpen(route); }}>打開原物件</button>}
    <p className="muted">要修改，請到原本的工作或對話裡用原本的按鈕改；這裡只能看。</p>
  </aside>;
}

