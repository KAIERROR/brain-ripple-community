import type { Channel, Dm, Member, UnreadEntry } from '@brain-ripple/contracts/chat';
import type { DmPastAgent } from '@brain-ripple/contracts/dm';
import { useState } from 'react';

import { dmNames } from './dm-names.ts';
import { homeColumns } from './home-columns.ts';
import type { HomeColumn } from './home-columns.ts';
import type { Section } from './nav/nav-model.ts';
import { categoryLabel, sectionsOf } from './nav/nav-model.ts';
import type { Route } from './route.ts';
import { sameRoute } from './route.ts';
import { SearchBox } from './search.tsx';
import { pastAgentEntry } from './agent-thread/past-agents.ts';
import { AgentList, AgentRow, AgentState } from './agent-list.tsx';
import { staffName } from './agent-name.ts';
import type { AgentEntry } from './agent-list.tsx';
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

/** A section further down the page that a settings item scrolls to. */
const jumpTo = (id: string) => {
  requestAnimationFrame(() => { document.getElementById(id)?.scrollIntoView({ block: 'start' }); });
};

export function Sidebar({
  route, section, me, channels, dms, members, unread, myAgents = [], companyAgents, pastAgents = [], staffAttention = 0,
  staffAgent, agentFolders, agentConversations, canCreateTeam = false, canCreateChannel = true, canBrowsePublic = true,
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
  const item = (target: Route, label: string, extra?: React.ReactNode, jump?: HomeColumn | 'nav-clicks', lead?: React.ReactNode) => (
    <button type="button" className="nav-item" title={label} aria-current={!jump && sameRoute(route, target) ? 'page' : undefined}
      onClick={() => { go(target, jump); }}>
      {lead}<span className="label">{label}</span>{extra}
    </button>
  );
  const staff = (
    <section data-section="staff">
      {item({ view: 'staff' }, staffName, staffAttention > 0
        ? <span className="badge mention-badge" aria-label={`${String(staffAttention)} 張待核准`}>{staffAttention}</span> : undefined)}
    </section>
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
        onOpen={target => { go(target); }} />
      <section data-section="skills">{item({ view: 'skills' }, '我的技能庫')}</section>
    </>;
  } else if (shown === 'chat') {
    const mine = channels.filter(channel => channel.my_role !== null);
    const unitChannels = (kind: 'project' | 'department') => mine.filter(channel => channel.unit?.kind === kind)
      .sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name, 'zh-Hant'));
    const general = mine.filter(channel => channel.unit === null && !channel.archived);
    const loading = units?.status === 'loading';
    const failed = units?.status === 'error';
    const anyUnit = mine.some(channel => channel.unit !== null) || (units?.items.length ?? 0) > 0;
    const header = (key: string, label: string) => (
      <h2 id={`nav-${key}`}>
        <button type="button" className="group-toggle" aria-expanded={!folded.has(key)} onClick={() => { fold(key); }}>{label}</button>
      </h2>
    );
    const unitGroup = (kind: 'project' | 'department', key: string, label: string, create: false | React.ReactNode) => {
      const list = unitChannels(kind);
      // Empty (spec §4): with no units only 一般頻道 shows; who may create one still sees the button below.
      if (!loading && !failed && !anyUnit) return null;
      return (
        <section data-section={key} aria-labelledby={`nav-${key}`}>
          {header(key, label)}
          {!folded.has(key) && <>
            {loading && list.length === 0 && <div className="nav-skeleton" aria-hidden="true" />}
            {list.map(channel => <div key={channel.id} className={channel.archived ? 'archived' : undefined}>
              {item({ view: 'channel', id: channel.id }, channel.name, channel.archived
                ? <small className="archived-badge">已封存</small> : <Badge entry={unread.get(channel.id)} />)}
            </div>)}
            {create}
          </>}
        </section>
      );
    };
    const createProject = canCreateProject && item({ view: 'new-org-unit', kind: 'project' }, '＋建立專案');
    const createDepartment = canCreateDepartment && item({ view: 'new-org-unit', kind: 'department' }, '＋建立部門');
    body = <>
      {staff}
      {failed && <p className="error nav-note" role="alert">部門與專案載入失敗，
        <button type="button" className="link" onClick={() => { units.retry(); }}>重試</button></p>}
      {unitGroup('project', 'projects', '專案', createProject)}
      {unitGroup('department', 'departments', '部門', createDepartment)}
      {!loading && !failed && !anyUnit && (createProject || createDepartment) && (
        <section data-section="new-units">{createProject}{createDepartment}</section>
      )}
      {(anyUnit || failed) && <section data-section="all-units">{item({ view: 'org-units' }, '全部部門與專案')}</section>}
      <section data-section="channels" aria-labelledby="nav-channels">
        {header('channels', '一般頻道')}
        {!folded.has('channels') && <>
          {loading && general.length === 0 && <div className="nav-skeleton" aria-hidden="true" />}
          {general.map(channel => <div key={channel.id}>{item({ view: 'channel', id: channel.id },
            '# ' + channel.name, <Badge entry={unread.get(channel.id)} />)}</div>)}
          {canCreateChannel && item({ view: 'new-channel' }, '＋建立頻道')}
          {canBrowsePublic && item({ view: 'browse' }, '瀏覽公開頻道')}
        </>}
      </section>
      <section data-section="dms" aria-labelledby="nav-dms">
        <h2 id="nav-dms">私訊</h2>
        {dms.map(dm => <div key={dm.id}>{item({ view: 'dm', id: dm.id }, dmNames(dm, me, members), <Badge entry={unread.get(dm.id)} />)}</div>)}
        {item({ view: 'new-dm' }, '＋新私訊')}
      </section>
      <section data-section="agent-dms" aria-labelledby="nav-agent-dms">
        <h2 id="nav-agent-dms">Agent</h2>
        {[...myAgents, ...companyAgents].map(agent => <div key={agent.id}><AgentRow agent={agent} label={agent.name + '（Agent）'}
          current={sameRoute(route, { view: 'agent-dm', id: agent.id })} extra={<AgentState agent={agent} />}
          onOpen={() => { go({ view: 'agent-dm', id: agent.id }); }} /></div>)}
        {pastAgents.length > 0 && (
          <details className="past-agents" data-section="past-agents"
            open={route.view === 'agent-dm' && pastAgents.some(past => past.agent_id === route.id) ? true : undefined}>
            <summary>已無法使用（{pastAgents.length}）</summary>
            {pastAgents.map(past => <div key={past.agent_id}>{item({ view: 'agent-dm', id: past.agent_id }, pastAgentEntry(past))}</div>)}
          </details>
        )}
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
          {canManageMembers ? item({ view: 'members' }, '成員') : item({ view: 'invites' }, '邀請')}
        </section>
      )}
    </>;
  }

  return (
    <div className="sidebar-nav" data-shown={shown}>
      <div className="org">Bell Tech</div>
      <SearchBox onNavigate={target => { go(target); }} />
      <h2 className="section-title">{categoryLabel(shown)}</h2>
      {body}
    </div>
  );
}
