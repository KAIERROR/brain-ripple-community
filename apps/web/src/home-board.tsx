// The home page: one line to ask my 幕僚, then three columns: what waits for me, what is being done, what waits for
// something else. Nothing is dragged; a work item's state is changed with the same menu as in the lists of 「工作」.
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { SessionUser } from '@brain-ripple/contracts/auth';
import type { Member } from '@brain-ripple/contracts/chat';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import { workItemTransitions } from '@brain-ripple/contracts/work-graph';
import type { WorkItem, WorkStatus } from '@brain-ripple/contracts/work-graph';

import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';
import type { DmApi } from './agent-thread/dm-api.ts';
import type { Bridge } from './agents-api.ts';
import { aiDevice, homeWords, macAppPage, macNoAiText } from './ai-device.ts';
import { agentLabel, liveBridges, noComputer, RequestTasks } from './agents-views.tsx';
import { ApiFailure, changeWork, listWorkspace, reloadWork } from './api.ts';
import { ComputerStrip } from './computer-strip.tsx';
import type { PromotionRequests } from './cards/use-promotions.ts';
import type { Inbox } from './cards/use-inbox.ts';
import { useNow } from './cards/use-now.ts';
import { WorkRow } from './cards/work-row.tsx';
import type { DispatchApi } from './dispatch-api.ts';
import type { Reviews } from './dispatch-review-list.tsx';
import { claimableCount, homeColumns, jumpToColumn, requestColumn, tasksWithCard, workInColumn } from './home-columns.ts';
import type { HomeColumn } from './home-columns.ts';
import { CompanyFolderCard, CompanyInvitations } from './home-company.tsx';
import type { CompanyCards } from './home-company.tsx';
import { conflictMessage, dateOnly, errorMessage, NeedsMe, workNames } from './home.tsx';
import { useFocusRefetch } from './hooks/use-resource.ts';
import { LinedText } from './lined-text.tsx';
import { MemberRequestDialog, MyRequests, RequestsToDecide } from './member-requests.tsx';
import type { MemberRequests, OpenRequest } from './member-requests.tsx';
import { groupByRequest } from './request-groups.ts';
import type { RequestGroup } from './request-groups.ts';
import { routeHash } from './route.ts';
import type { Route } from './route.ts';
import type { S5aApi } from './s5a-api.ts';
import { StaffTodayView, useStaffToday } from './staff-today.tsx';
import { StatusSelect } from './status-select.tsx';
import type { AgentsState } from './use-agents.ts';
import { workWaitingOnMe } from './work-groups.ts';

/** Why work does not start: no paired Bridge at all, or the ones that are online have no AI to use. */
export function BridgeHint({ bridges, appPage = macAppPage }: { bridges: readonly Bridge[] | undefined; appPage?: string | undefined }) {
  if (!bridges) return null;
  const here = aiDevice();
  const live = liveBridges(bridges);
  const online = live.filter(bridge => bridge.online);
  const settings = routeHash({ view: 'settings' });
  if (noComputer(bridges) && here !== 'app') {
    return <p className="board-hint">{homeWords[here]}{here === 'mac' && appPage
      && <a href={appPage} target="_blank" rel="noopener noreferrer">怎麼接上</a>}</p>;
  }
  if (live.length === 0) return <p className="board-hint">還沒有連線的電腦，Agent 工作會先等著。<a href={settings}>到設定連接這台電腦</a></p>;
  if (online.length > 0 && online.every(bridge => bridge.accounts.length === 0)) {
    if (here === 'other') return <p className="board-hint">{macNoAiText}</p>;
    return <p className="board-hint">你的電腦已連線，但沒有可用的 AI。<a href={settings}>連接我的 AI</a></p>;
  }
  return null;
}

/** My work items. A change answers with the new record, shown at once; on 409 that one record is read again. */
function useWork() {
  const { data, error, reload } = useFocusRefetch('workspace', listWorkspace);
  const [changed, setChanged] = useState<ReadonlyMap<string, WorkItem>>(new Map());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const work = useMemo(() => data?.work.map(item => {
    const own = changed.get(item.id);
    return own && own.updated_at >= item.updated_at ? own : item;
  }), [data, changed]);
  const keep = (item: WorkItem) => { setChanged(current => new Map(current).set(item.id, item)); };
  const change = async (id: string, status: WorkStatus) => {
    setBusy(true);
    setProblem('');
    try {
      keep(await changeWork(id, status));
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 409) {
        try { keep(await reloadWork(id)); setProblem(conflictMessage); } catch (again) { setProblem(errorMessage(again)); }
      } else setProblem(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return { work, failed: error !== undefined, reload, busy, problem, change };
}

export function WorkCard({ item, busy, onChange }: { item: WorkItem; busy: boolean; onChange: (status: WorkStatus) => void }) {
  return (
    <article className="task-card work-card" aria-label={'工作項：' + item.title} data-work={item.id}>
      <WorkRow title={item.title} meta={<>工作項・<span className={'state ' + item.status}>{workNames[item.status]}</span>
        {item.due_at && <>・期限 {dateOnly.format(new Date(item.due_at))}</>}</>}>
        {item.description && <p><LinedText text={item.description} /></p>}
        <div><StatusSelect key={item.status} id={'home-' + item.id} label={`變更狀態：${item.title}`} options={workItemTransitions[item.status]}
          names={workNames} disabled={busy} onChange={onChange} /></div>
      </WorkRow>
    </article>
  );
}

function Column({ column, count, loading, empty, children, footer }: {
  column: typeof homeColumns[number]; count: number; loading: boolean;
  /** Said when nothing is listed; undefined when a part could not be read. */
  empty: string | undefined; children: ReactNode; footer?: ReactNode;
}) {
  return (
    <section className="board-column" data-column={column.key} aria-labelledby={column.id}>
      <header><h2 id={column.id}>{column.label}{count > 0 && <span className="count">（{count}）</span>}</h2></header>
      {children}
      {count === 0 && (loading || empty) && <p className="muted" role={loading ? 'status' : undefined}>{loading ? '正在讀取…' : empty}</p>}
      {footer && <footer>{footer}</footer>}
    </section>
  );
}

export function HomeBoard({ agents, inbox, api, user, members, requests, dispatch, dm, raises, reviews, company, memberRequests, count, column, onColumn, onNavigate, notices }: {
  agents: AgentsState;
  inbox: Inbox;
  api: S5aApi;
  user: SessionUser;
  members: ReadonlyMap<string, Member>;
  requests?: PromotionRequests | undefined;
  dispatch?: DispatchApi | undefined;
  dm: DmApi;
  /** Raised limits still to be answered (waitingRaises). */
  raises: readonly LevelRaise[];
  reviews: Reviews;
  /** New folders to set up and my invitations nobody has used yet (useCompanyCards); counted in `count` already. */
  company: CompanyCards;
  /** Requests to raise somebody's tier (useMemberRequests); the ones to decide are counted in `count` already. */
  memberRequests: MemberRequests;
  /** The number on 「要你處理」: the same as on the rail and in the page title. */
  count: number;
  /** The column a phone shows; wider screens show all three. */
  column: HomeColumn;
  onColumn: (column: HomeColumn) => void;
  onNavigate: (route: Route) => void;
  /** Reminders that belong to the signed-in person, shown above the columns (the Agent limit reminder). */
  notices?: ReactNode;
}) {
  const { bridges, readBridges } = agents;
  useEffect(() => { readBridges(); }, [readBridges]);
  const { work, failed, reload, busy, problem, change } = useWork();
  const answerable = { approvals: agents.approvals, kept: inbox.kept, cards: inbox.cards, raises };
  const staffDay = useStaffToday(agents, user.id, workWaitingOnMe({ ...answerable, takeovers: inbox.takeovers }, useNow()));
  const [showDay, setShowDay] = useState(false);
  // Kept here, not in the card: the card goes as soon as the request is decided, also by somebody else.
  const [openRequest, setOpenRequest] = useState<OpenRequest>();
  const [requestSaid, setRequestSaid] = useState('');
  const showRequest = (request: OpenRequest['request'], talk: boolean) => { setRequestSaid(''); setOpenRequest({ request, talk }); };

  const withCard = tasksWithCard(answerable);
  const requestsOpen = groupByRequest(agents.openTasks);
  const listOf = (key: 'doing' | 'waiting') => ({
    groups: requestsOpen.filter(group => requestColumn(group.tasks, withCard) === key), work: workInColumn(work ?? [], user.id, key),
  });
  const lists = { doing: listOf('doing'), waiting: listOf('waiting') };
  // Each thing counts once: a task with a card is counted under 要你處理, also when its request is listed here.
  const size = (list: { groups: RequestGroup[]; work: WorkItem[] }) =>
    list.groups.flatMap(group => group.tasks).filter(task => !withCard.has(task.id)).length + list.work.length;
  const counts: Record<HomeColumn, number> = {
    'needs-me': count,
    doing: size(lists.doing),
    waiting: size(lists.waiting) + (company.invitations?.length ?? 0) + memberRequests.waiting.length,
  };
  const loading = !agents.loaded || (work === undefined && !failed);
  const claimable = claimableCount(agents.permissions?.claim_work, work);
  const staff = agents.agents.find(agent => agent.kind === 'staff' && agent.owner_id === user.id);
  const cards = (list: { groups: RequestGroup[]; work: WorkItem[] }) => <>
    {list.groups.map(group => (
      <RequestTasks key={group.requestId} agents={agents} requestId={group.requestId} tasks={group.tasks} />
    ))}
    {list.work.map(item => <WorkCard key={item.id} item={item} busy={busy} onChange={status => { void change(item.id, status); }} />)}
  </>;
  const [, doing, waiting] = homeColumns;

  return (
    <main className="home-board content">
      <header className="home-title">
        <h1>首頁</h1>
        {count > 0 && <p className="muted">要你處理 {count} 件，做完就清空。</p>}
      </header>
      <ComputerStrip agents={agents} />
      <button type="button" className="home-ask" onClick={() => { onNavigate({ view: 'staff' }); }}>
        {staff && <AgentAvatar agent={staff} size="md" />}
        <span>跟我的幕僚說要做什麼…</span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" strokeWidth="2.2"
          strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {notices}
      <nav className="tabs board-tabs" aria-label="首頁的三欄">
        {homeColumns.map(item => (
          <button key={item.key} type="button" aria-current={column === item.key ? 'true' : undefined}
            onClick={() => { onColumn(item.key); }}>{item.label}{counts[item.key] > 0 && ` ${String(counts[item.key])}`}</button>
        ))}
      </nav>
      {requestSaid && <p className="notice" role="status">{requestSaid}</p>}
      {openRequest && <MemberRequestDialog key={openRequest.request.id} opened={openRequest} requests={memberRequests} me={user.id}
        onDone={said => { setOpenRequest(undefined); setRequestSaid(said); }} onClose={() => { setOpenRequest(undefined); }} />}
      {problem && <p className="error" role="alert">{problem}</p>}
      {failed && <p className="error" role="alert">讀不到工作項。
        <button type="button" onClick={reload}>再試一次</button></p>}
      <div className="board-columns" data-shown={column}>
        <NeedsMe agents={agents} inbox={inbox} api={api} me={user.id} dispatch={dispatch} meName={user.name} members={members}
          requests={requests} count={count} raises={raises} dm={dm} reviews={reviews}
          company={{ failed: company.foldersFailed || memberRequests.failed, card: <>
            <RequestsToDecide requests={memberRequests} onOpen={showRequest} />
            <CompanyFolderCard company={company} onNavigate={onNavigate} /></> }} />
        <Column column={doing} count={counts.doing} loading={loading} empty={failed ? undefined : '目前沒有進行中的工作。'}
          footer={claimable > 0 && <a href={routeHash({ view: 'work-items', list: 'claimable' })}>可以認領的工作 {claimable} 件</a>}>
          <BridgeHint bridges={bridges} />
          {cards(lists.doing)}
        </Column>
        <Column column={waiting} count={counts.waiting} loading={loading}
          empty={failed || company.invitationsFailed || memberRequests.failed ? undefined : '目前沒有在等的工作。'} footer={<>
          <button type="button" className="link" aria-expanded={showDay} onClick={() => { setShowDay(shown => !shown); }}>
            幕僚今天替我做了{staffDay.today ? ` ${String(staffDay.today.done)} 件` : '什麼'}</button>
          {showDay && <StaffTodayView today={staffDay.today} unpaired={noComputer(bridges)} failed={staffDay.failed} onRetry={staffDay.retry}
            agentName={id => agentLabel(agents, id)} onNavigate={onNavigate}
            onNeedsMe={() => { onColumn('needs-me'); jumpToColumn('needs-me'); }} />}
          <a href={routeHash({ view: 'work-items', list: 'done' })}>看已完成的工作</a>
          <a href={routeHash({ view: 'work-items', list: 'all' })}>全部工作項和決策</a>
        </>}>
          {cards(lists.waiting)}
          <MyRequests requests={memberRequests} onOpen={showRequest} />
          <CompanyInvitations company={company} core={agents.tier === 'core'} />
        </Column>
      </div>
    </main>
  );
}
