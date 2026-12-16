import { useEffect, useState } from 'react';
import type { DmPastAgent, DmThreadMessage } from '@brain-ripple/contracts/dm';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { AgentText } from '../agent-text.tsx';
import type { AgentsApi } from '../agents-api.ts';
import { httpDmApi } from './dm-api.ts';
import type { DmApi } from './dm-api.ts';
import { shownFileName, shownStaffMessage } from '../removal-words.ts';
import { pastAgentLabel, pastAgentNotice } from './past-agents.ts';

const timeFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

type Subscribe = (onEvent: (event: ServerEvent) => void) => () => void;
const dmOf = (api: AgentsApi, subscribe: Subscribe) => api.dm ?? httpDmApi(api, subscribe);

/**
 * The list for the sidebar, read again whenever the usable Agents change (a lost Agent leaves that list, and one given
 * back joins it). Empty while unknown or when the server cannot answer: the entry is a way back to old history only.
 */
export function usePastAgents(api: AgentsApi, subscribe: Subscribe, loaded: boolean, usableIds: readonly string[]) {
  const [dm] = useState<DmApi>(() => dmOf(api, subscribe));
  const [items, setItems] = useState<DmPastAgent[]>([]);
  const key = usableIds.join(',');
  useEffect(() => {
    if (!loaded || !dm.pastAgents) return;
    let active = true;
    dm.pastAgents().then(found => { if (active) setItems(found); }, () => { if (active) setItems([]); });
    return () => { active = false; };
  }, [dm, loaded, key]);
  return items;
}

export function PastAgentDm({ api, subscribe, past, resync = 0 }: {
  api: AgentsApi; subscribe: Subscribe; past: DmPastAgent;
  resync?: number;
}) {
  const [dm] = useState<DmApi>(() => dmOf(api, subscribe));
  const [page, setPage] = useState<{ items: DmThreadMessage[]; has_more: boolean } | 'error' | undefined>();
  useEffect(() => {
    let active = true;
    dm.thread(past.agent_id).then(found => { if (active) setPage(found); }, () => { if (active) setPage('error'); });
    return () => { active = false; };
  }, [dm, past.agent_id, resync]);
  return (
    <section className="content agent-dm past-agent-dm">
      <header className="section-header"><h1>{'私訊：' + pastAgentLabel}</h1></header>
      <p className="notice" role="note">{pastAgentNotice}</p>
      {page === undefined && <p className="muted" role="status">載入中…</p>}
      {page === 'error' && <p className="error" role="alert">找不到這段紀錄，或你沒有權限。</p>}
      {page !== undefined && page !== 'error' && <PastThread items={page.items} more={page.has_more} />}
    </section>
  );
}

export function PastThread({ items, more }: { items: readonly DmThreadMessage[]; more: boolean }) {
  return (
    <>
      {more && <p className="muted">只顯示最近 {items.length} 則。</p>}
      <ol className="messages staff-messages agent-thread" aria-label="Agent 私訊（唯讀）">
        {items.map(item => (
          <li key={item.id} className={'message ' + (item.role === 'user' ? 'staff-user' : 'staff-staff')} data-id={item.id}>
            <div className="meta">
              <strong>{item.role === 'user' ? '我' : pastAgentLabel}</strong>
              <time dateTime={item.created_at}>{timeFormat.format(new Date(item.created_at))}</time>
            </div>
            <AgentText text={shownStaffMessage(item).body} />
            {item.attachments && item.attachments.length > 0 && (
              <ul className="dm-sent-files" aria-label="這則的附檔">
                {item.attachments.map(file => <li key={file.id}>📎 {shownFileName(file)}</li>)}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}
