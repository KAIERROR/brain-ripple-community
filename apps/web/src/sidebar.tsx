import type { Channel, Dm, Member, UnreadEntry } from '@brain-ripple/contracts/chat';
import type { DmPastAgent } from '@brain-ripple/contracts/dm';
import { useState } from 'react';

import { dmNames, isGroupDm } from './dm-names.ts';
import { homeColumns } from './home-columns.ts';
import type { HomeColumn } from './home-columns.ts';
import type { Section } from './nav/nav-model.ts';
import { categoryLabel, sectionsOf } from './nav/nav-model.ts';
import type { Route } from './route.ts';
import { sameRoute } from './route.ts';
import { SearchBox } from './search.tsx';
import { pastAgentEntry } from './agent-thread/past-agents.ts';
import { AgentList, listTime } from './agent-list.tsx';
import type { AgentEntry, MessageSource } from './agent-list.tsx';
import type { Conversations } from './nav/agent-conversations-api.ts';
import type { AgentFolders } from './nav/agent-folders-api.ts';

export type { AgentEntry };

export interface SidebarProps {
  route: Route;
  /** The category picked in the rail; by default the route's own. */
  section?: Section;
  me: string;
  channels: readonly Channel[];
  dms: readonly Dm[];
  members: ReadonlyMap<string, Member>;
  unread: ReadonlyMap<string, UnreadEntry>;
  // Agents the user cannot use are never listed (GET /api/agents), and an empty company section is not shown.
  myAgents?: readonly AgentEntry[];
  companyAgents: readonly AgentEntry[];
  pastAgents?: readonly DmPastAgent[];
  /** Approval cards waiting on 「我的幕僚」. */
  staffAttention?: number;
  staffAgent?: AgentEntry | undefined;
  agentFolders?: AgentFolders | undefined;
  agentConversations?: Conversations | undefined;
  /** What the search box of 「Agent」 finds messages with. */
  messageSource?: MessageSource | undefined;
  canCreateTeam?: boolean;
  canCreateChannel?: boolean;
  canBrowsePublic?: boolean;
  canManageMembers?: boolean;
  canInvite?: boolean;
  units?: { status: 'loading' | 'ready' | 'error'; items: readonly unknown[]; retry: () => void } | undefined;
  /** Core only (manage_units). */
  canCreateDepartment?: boolean;
  canCreateProject?: boolean;
  onNavigate: (route: Route) => void;
  /** A column of the home page: it is shown (on a phone only one is) and scrolled to. */
  onHomeColumn?: (column: HomeColumn) => void;
  /** Mid and narrow widths: the column closes once a page is picked. */
  onPicked?: () => void;
}

function Badge({ entry }: { entry: UnreadEntry | undefined }) {
  if (!entry || entry.unread_count === 0) return null;
  return <>
    {entry.mention_count > 0 && <span className="badge mention-badge" aria-label={`${String(entry.mention_count)} 則提及你`}>@</span>}
    <span className="badge" aria-label={`${String(entry.unread_count)} 則未讀`}>{entry.unread_count}</span>
  </>;
}

/** One line of 「訊息」: a picture, the name, what is unread and, for a direct message, when the last one came. The picture is for the eye only; a channel's name is read
 *  with its 「#」. */
function MessageRow({ name, title, picture, channel = false, archived = false, current, unread, lastAt, onOpen }: {
  name: string; title: string; picture: string; channel?: boolean; archived?: boolean; current: boolean;
  unread: UnreadEntry | undefined; lastAt?: string | null; onOpen: () => void;
}) {
  return (
    <div className={archived ? 'archived' : undefined}>
      <button type="button" className="nav-item message-row" title={title} aria-current={current ? 'page' : undefined} onClick={onOpen}>
        <span className={'message-picture' + (channel ? ' channel' : '')} aria-hidden="true">{picture}</span>
        <span className="label">{channel && <span className="sr-only"># </span>}<span>{name}</span></span>
        {archived ? <small className="archived-badge">已封存</small> : <Badge entry={unread} />}
        {lastAt && <time className="message-time" dateTime={lastAt}>{listTime(lastAt)}</time>}
      </button>
    </div>
  );
}

/** A section further down the page that a settings item scrolls to. */
const jumpTo = (id: string) => {
  requestAnimationFrame(() => { document.getElementById(id)?.scrollIntoView({ block: 'start' }); });
};

export function Sidebar({
  route, section, me, channels, dms, members, unread, myAgents = [], companyAgents, pastAgents = [], staffAttention = 0,
  staffAgent, agentFolders, agentConversations, messageSource, canCreateTeam = false, canCreateChannel = true, canBrowsePublic = true,
  canManageMembers = false, canInvite = false, units, canCreateDepartment = false, canCreateProject = false, onNavigate, onHomeColumn, onPicked,
}: SidebarProps) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const fold = (key: string) => { setFolded(current => { const next = new Set(current); if (!next.delete(key)) next.add(key); return next; }); };
  const shown = section ?? sectionsOf(route)[0] ?? 'home';
  const go = (target: Route, jump?: HomeColumn | 'nav-clicks') => {
    onNavigate(target);
    if (jump === 'nav-clicks') jumpTo(jump);
    else if (jump) onHomeColumn?.(jump);
    onPicked?.();
  };
  const item = (target: Route, label: string, extra?: React.ReactNode, jump?: HomeColumn | 'nav-clicks') => (
    <button type="button" className="nav-item" title={label} aria-current={!jump && sameRoute(route, target) ? 'page' : undefined}
      onClick={() => { go(target, jump); }}>
      <span className="label">{label}</span>{extra}
    </button>
  );
  let body: React.ReactNode;
  if (shown === 'home') {
    body = (
      <section data-section="home">
        {item({ view: 'home' }, '總覽')}
        {homeColumns.map(column => <div key={column.key}>{item({ view: 'home' }, column.label, undefined, column.key)}</div>)}
      </section>
    );
  } else if (shown === 'agents') {
    body = <>
      <AgentList route={route} staff={staffAgent} staffAttention={staffAttention} myAgents={myAgents} companyAgents={companyAgents}
        canCreateTeam={canCreateTeam} folders={agentFolders} conversations={agentConversations}
        messages={messageSource} onOpen={target => { go(target); }} />
      {pastAgents.length > 0 && (
        <details className="past-agents" data-section="past-agents"
          open={route.view === 'agent-dm' && pastAgents.some(past => past.agent_id === route.id) ? true : undefined}>
          <summary>已無法使用（{pastAgents.length}）</summary>
          {pastAgents.map(past => <div key={past.agent_id}>{item({ view: 'agent-dm', id: past.agent_id }, pastAgentEntry(past))}</div>)}
        </details>
      )}
    </>;
  } else if (shown === 'chat') {
    // One list: every channel I am in, then every DM. A department's or project's channel is a channel like any other;
    // the closed ones stay readable at the end.
    const mine = channels.filter(channel => channel.my_role !== null && (channel.unit !== null || !channel.archived));
    const rows = [...mine.filter(channel => !channel.archived), ...mine.filter(channel => channel.archived)];
    /** Folded, a group still shows what has something new and the page I am on. */
    const listed = <T extends { id: string }>(key: 'channels' | 'dms', view: 'channel' | 'dm', list: readonly T[]) => !folded.has(key) ? list
      : list.filter(entry => (unread.get(entry.id)?.unread_count ?? 0) > 0 || (route.view === view && route.id === entry.id));
    const heading = (key: 'channels' | 'dms', label: string, add: false | { to: Route; label: string }) => (
      <div className="message-group">
        <h2 id={`nav-${key}`}>
          <button type="button" className="group-toggle" aria-expanded={!folded.has(key)} onClick={() => { fold(key); }}>{label}</button>
        </h2>
        {add && <button type="button" className="message-add" aria-label={add.label} title={add.label}
          aria-current={sameRoute(route, add.to) ? 'page' : undefined} onClick={() => { go(add.to); }}>＋</button>}
      </div>
    );
    body = <>
      <section data-section="channels" aria-labelledby="nav-channels">
        {heading('channels', '頻道', canCreateChannel && { to: { view: 'new-channel' }, label: '＋建立頻道' })}
        {listed('channels', 'channel', rows).map(channel => (
          <MessageRow key={channel.id} name={channel.name} title={'# ' + channel.name} channel archived={channel.archived} picture="#"
            current={route.view === 'channel' && route.id === channel.id} unread={unread.get(channel.id)}
            onOpen={() => { go({ view: 'channel', id: channel.id }); }} />
        ))}
        {canBrowsePublic && !folded.has('channels') && item({ view: 'browse' }, '瀏覽公開頻道')}
      </section>
      <section data-section="dms" aria-labelledby="nav-dms">
        {heading('dms', '私訊', { to: { view: 'new-dm' }, label: '＋新私訊' })}
        {listed('dms', 'dm', dms).map(dm => {
          const name = dmNames(dm, me, members);
          return <MessageRow key={dm.id} name={name} title={name} picture={isGroupDm(dm) ? '群' : Array.from(name)[0] ?? ''}
            current={route.view === 'dm' && route.id === dm.id} unread={unread.get(dm.id)} lastAt={dm.last_message_at}
            onOpen={() => { go({ view: 'dm', id: dm.id }); }} />;
        })}
      </section>
    </>;
  } else if (shown === 'work') {
    body = <section data-section="work">
      {item({ view: 'work-items' }, '我負責的工作項')}
      {item({ view: 'work-items', list: 'claimable' }, '可領取的工作項')}
      {item({ view: 'work-items', list: 'waiting' }, '我在等的')}
      {item({ view: 'decisions' }, '決策紀錄')}
      {item({ view: 'graph' }, '工作圖檢視')}
    </section>;
  } else if (shown === 'schedules') {
    body = <section data-section="schedules">
      {item({ view: 'schedules' }, '全部排程')}
      <p className="muted nav-note">排程只在設定者自己的電腦、用他自己的訂閱跑。</p>
    </section>;
  } else if (shown === 'files') {
    body = <section data-section="files">{item({ view: 'kb' }, '知識庫')}</section>;
  } else if (shown === 'tables') {
    body = <section data-section="tables">{item({ view: 'tables' }, '所有資料表')}</section>;
  } else {
    const failed = units?.status === 'error';
    const anyUnit = channels.some(channel => channel.my_role !== null && channel.unit !== null) || (units?.items.length ?? 0) > 0;
    body = <>
      <section data-section="settings-mine" aria-labelledby="nav-settings-mine">
        <h2 id="nav-settings-mine">我的</h2>
        {item({ view: 'settings' }, 'Bridge 與 AI 帳號')}
        {item({ view: 'settings' }, '側欄點擊次數', undefined, 'nav-clicks')}
      </section>
      {(canManageMembers || canInvite) && (
        <section data-section="settings-workspace" aria-labelledby="nav-settings-workspace">
          <h2 id="nav-settings-workspace">工作空間</h2>
          {canManageMembers && item({ view: 'people' }, '人員與權限')}
          {!canManageMembers && item({ view: 'invites' }, '邀請')}
        </section>
      )}
      {(anyUnit || failed || canCreateProject || canCreateDepartment) && (
        <section data-section="settings-advanced" aria-labelledby="nav-settings-advanced">
          <h2 id="nav-settings-advanced">進階</h2>
          {failed && <p className="error nav-note" role="alert">部門與專案載入失敗，
            <button type="button" className="link" onClick={() => { units.retry(); }}>重試</button></p>}
          {(anyUnit || failed) && item({ view: 'org-units' }, '全部部門與專案')}
          {canCreateProject && item({ view: 'new-org-unit', kind: 'project' }, '＋建立專案')}
          {canCreateDepartment && item({ view: 'new-org-unit', kind: 'department' }, '＋建立部門')}
        </section>
      )}
    </>;
  }

  return (
    <div className="sidebar-nav" data-shown={shown}>
      <div className="org">Bell Tech</div>
      {shown !== 'agents' && <SearchBox onNavigate={target => { go(target); }} />}
      <h2 className="section-title">{categoryLabel(shown)}</h2>
      {body}
    </div>
  );
}
