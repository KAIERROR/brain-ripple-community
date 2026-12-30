import { useState } from 'react';
import type { DecisionStatus } from '@brain-ripple/contracts/work-graph';

import { errorMessage } from './home.tsx';
import { useLoad } from './hooks/use-resource.ts';
import { LinedText } from './lined-text.tsx';
import type { Route } from './route.ts';
import { notOpenYet } from './s5a-api.ts';
import type { DecisionDetail, DecisionView, S5aApi } from './s5a-api.ts';
import { when } from './cards/card-rules.ts';

export const decisionStatusWords: Record<DecisionStatus, string> = {
  proposed: '提案中', decided: '已決定', superseded: '已被取代', withdrawn: '已撤回',
};
const notOpen = '決策紀錄還沒開放（伺服器還沒提供這個功能）。';

export function isCurrentDecision(item: Pick<DecisionView, 'status'>) {
  return item.status !== 'superseded' && item.status !== 'withdrawn';
}

/**
 * What the list shows: only current versions unless history is on. The server already filters with
 * view=current; this keeps the screen right even when a stale page or a live update brings an old one back.
 */
export function shownDecisions(items: readonly DecisionView[], history: boolean): DecisionView[] {
  return items.filter(item => history || isCurrentDecision(item))
    .sort((a, b) => Number(isCurrentDecision(b)) - Number(isCurrentDecision(a)) || b.updated_at.localeCompare(a.updated_at));
}

type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'closed' } | { state: 'failed'; message: string };
const failed = (problem: unknown): Load<never> => notOpenYet(problem) ? { state: 'closed' } : { state: 'failed', message: errorMessage(problem) };

export function DecisionsPage({ api, onOpen }: { api: S5aApi; onOpen: (route: Route) => void }) {
  const [history, setHistory] = useState(false);
  const [list, setList] = useState<Load<DecisionView[]>>({ state: 'loading' });
  const view = history ? 'history' : 'current';
  useLoad('decisions:' + view, () => api.decisions(view), items => { setList({ state: 'ready', value: items }); },
    problem => { setList(failed(problem)); });
  const items = list.state === 'ready' ? shownDecisions(list.value, history) : [];
  return (
    <main className="content decisions-page">
      <header className="section-header">
        <h1>決策紀錄</h1>
        <label className="toggle">
          <input type="checkbox" checked={history} onChange={event => { setHistory(event.currentTarget.checked); }} />
          也顯示已被取代和撤回的（歷史）
        </label>
      </header>
      <p className="muted">預設只列現行的決策。一筆決策被新的取代後，舊的會移到歷史。</p>
      {list.state === 'loading' && <p role="status">正在讀取決策…</p>}
      {list.state === 'closed' && <p className="muted">{notOpen}</p>}
      {list.state === 'failed' && <p className="error" role="alert">{list.message}</p>}
      {list.state === 'ready' && (items.length === 0
        ? <p className="muted">{history ? '目前沒有任何決策。' : '目前沒有現行的決策。'}</p>
        : (
          <ul className="row-list" aria-label={history ? '全部決策（含歷史）' : '現行決策'}>
            {items.map(item => (
              <li key={item.id} className={isCurrentDecision(item) ? '' : 'old'}>
                <button type="button" className="link row-title" onClick={() => { onOpen({ view: 'decision', id: item.id }); }}>
                  {item.title}
                </button>
                <span className={'state ' + item.status}>{decisionStatusWords[item.status]}</span>
                <small className="muted">
                  {item.decided_at ? '決定於 ' + when(item.decided_at) : '還沒決定'}
                  {item.supersedes && ' · 取代了較早的一筆'}
                  {item.superseded_by && ' · 已被新的一筆取代'}
                </small>
              </li>
            ))}
          </ul>
        ))}
    </main>
  );
}

function ChainList({ label, links, empty, onOpen }: {
  label: string; links: DecisionDetail['replaced']; empty: string; onOpen: (route: Route) => void;
}) {
  if (links.length === 0) return <p className="muted">{empty}</p>;
  return (
    <ol className="chain" aria-label={label}>
      {links.map((link, index) => link.hidden
        ? <li key={'hidden-' + String(index)} className="muted">一筆你沒有權限查看的決策</li>
        : (
          <li key={link.decision.id}>
            <button type="button" className="link" onClick={() => { onOpen({ view: 'decision', id: link.decision.id }); }}>
              {link.decision.title}
            </button>
            <span className={'state ' + link.decision.status}>{decisionStatusWords[link.decision.status]}</span>
          </li>
        ))}
    </ol>
  );
}

export function DecisionPage({ api, id, memberName, onOpen }: {
  api: S5aApi; id: string; memberName: (userId: string) => string; onOpen: (route: Route) => void;
}) {
  const [detail, setDetail] = useState<Load<DecisionDetail>>({ state: 'loading' });
  useLoad('decision:' + id, () => api.decision(id), value => { setDetail({ state: 'ready', value }); },
    problem => { setDetail(notOpenYet(problem) ? { state: 'closed' } : failed(problem)); });
  const back = <button type="button" onClick={() => { onOpen({ view: 'decisions' }); }}>回決策紀錄</button>;
  if (detail.state !== 'ready') {
    return (
      <main className="content">
        {back}
        {detail.state === 'loading' && <p role="status">正在讀取決策…</p>}
        {/* A decision I may not read and one that does not exist look the same (404). */}
        {detail.state === 'closed' && <p className="muted">找不到這筆決策，或你沒有權限查看。</p>}
        {detail.state === 'failed' && <p className="error" role="alert">{detail.message}</p>}
      </main>
    );
  }
  const { decision, replaced, replaced_by: replacedBy } = detail.value;
  return (
    <main className="content decision-page">
      {back}
      <header className="section-header">
        <h1>{decision.title}</h1>
        <span className={'state ' + decision.status}>{decisionStatusWords[decision.status]}</span>
      </header>
      {decision.status === 'superseded' && <p className="notice" role="note">這不是現行版本。現行的決策請看下方「被哪一筆取代」。</p>}
      {decision.status === 'withdrawn' && <p className="notice" role="note">這筆決策已撤回，不再適用。</p>}
      <dl className="facts">
        <div><dt>決定內容</dt><dd>{decision.decision}</dd></div>
        {decision.context && <div><dt>背景</dt><dd><LinedText text={decision.context} /></dd></div>}
        <div><dt>決定人</dt><dd>{memberName(decision.decided_by)}</dd></div>
        <div><dt>決定時間</dt><dd>{decision.decided_at ? when(decision.decided_at) : '還沒決定'}</dd></div>
      </dl>
      <section aria-labelledby="decision-replaced">
        <h2 id="decision-replaced">取代了哪一筆</h2>
        <ChainList label="取代了哪一筆" links={replaced} empty="沒有，這是第一版。" onOpen={onOpen} />
      </section>
      <section aria-labelledby="decision-replaced-by">
        <h2 id="decision-replaced-by">被哪一筆取代</h2>
        <ChainList label="被哪一筆取代" links={replacedBy} empty={decision.status === 'withdrawn' ? '沒有，這筆是撤回，不是被取代。' : '沒有，這是現行版本。'} onOpen={onOpen} />
      </section>
    </main>
  );
}

