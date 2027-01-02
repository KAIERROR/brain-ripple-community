import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionUser } from '@brain-ripple/contracts/auth';

import { AgentLimitNotices } from './agent-a2a-settings.tsx';
import { httpAuditRecordsApi } from './audit/audit-api.ts';
import type { AuditRecordsApi } from './audit/audit-api.ts';
import { AuditPage } from './audit/audit-page.tsx';
import { AuthShell } from './auth-shell.tsx';
import type { AuthSession } from './auth-shell.tsx';
import { agentSubtitle } from './agent-list.tsx';
import type { AgentsApi } from './agents-api.ts';
import { httpAgentsApi } from './agents-api.ts';
import {
  AgentPage, AgentWork, BridgeSettings, NewAgent, StaffChat, useRaises,
} from './agents-views.tsx';
import type { StaffContext } from './agents-views.tsx';
import type { ChangeDraftsApi } from './change-drafts-api.ts';
import { httpChangeDraftsApi } from './change-drafts-api.ts';
import type { ChatApi } from './chat-api.ts';
import { httpChatApi } from './chat-api.ts';
import { BrowseChannels, ChannelPeople, inviteRoute, NewChannel, NewDm } from './chat-views.tsx';
import { JumpMenu } from './command-menu/jump-menu.tsx';
import type { MenuTarget } from './command-menu/menu-list.ts';
import { Conversation } from './conversation.tsx';
import { useInbox } from './cards/use-inbox.ts';
import { usePromotions } from './cards/use-promotions.ts';
import { DecisionPage, DecisionsPage } from './decisions-views.tsx';
import { Home, MyAgentsStatus, NoClaimableWork, needsMeCount } from './home.tsx';
import { HomeBoard } from './home-board.tsx';
import { jumpToColumn, waitingRaises } from './home-columns.ts';
import type { HomeColumn } from './home-columns.ts';
import { useCompanyCards } from './home-company.tsx';
import { useReviews } from './dispatch-review-list.tsx';
import { useNow } from './cards/use-now.ts';
import { httpS5aApi, S5aContext } from './s5a-api.ts';
import type { S5aApi } from './s5a-api.ts';
import { SchedulesPage } from './schedules-views.tsx';
import { SkillsPage } from './skills-views.tsx';
import { movedAddress, parseRoute, routeHash } from './route.ts';
import type { Route } from './route.ts';
import { SearchView } from './search.tsx';
import { ShortcutList } from './shortcut-list.tsx';
import { dmTitle } from './dm-names.ts';
import { Sidebar } from './sidebar.tsx';
import { useAgents } from './use-agents.ts';
import { WorkRemovalPage } from './work-removal.tsx';
import type { MembersApi, TierSettings } from './members-api.ts';
import { httpMembersApi } from './members-api.ts';
import { InvitePage, LeaveWorkspace } from './members-views.tsx';
import { PeopleAccessPage } from './people-access.tsx';
import type { KbApi } from './kb-api.ts';
import { httpKbApi } from './kb-api.ts';
import { httpKbSetupApi } from './kb-setup-api.ts';
import type { KbSetupApi } from './kb-setup-api.ts';
import { KnowledgeDoc, KnowledgePage } from './kb-views.tsx';
import type { Category, Section } from './nav/nav-model.ts';
import { chatStart, firstRoute, lastChat, railSection, rememberChat, sectionsOf } from './nav/nav-model.ts';
import { httpSidebarApi, usePins } from './nav/sidebar-api.ts';
import { useWorkCount } from './nav/use-work-count.ts';
import { httpAgentConversationsApi, useAgentConversations } from './nav/agent-conversations-api.ts';
import type { AgentConversationsApi } from './nav/agent-conversations-api.ts';
import { httpAgentFoldersApi, useAgentFolders } from './nav/agent-folders-api.ts';
import type { AgentFoldersApi } from './nav/agent-folders-api.ts';
import type { SidebarApi } from './nav/sidebar-api.ts';
import { MoreList, Rail } from './nav/rail.tsx';
import { myRunningCount, StopWork } from './stop-work.tsx';
import { adminOf, tierLabel } from './members-api.ts';
import { rememberTierNames } from './tier-names.ts';
import type { DispatchApi } from './dispatch-api.ts';
import { useMemberRequests } from './member-requests.tsx';
import { httpMemberRequestsApi } from './member-requests-api.ts';
import type { MemberRequestsApi } from './member-requests-api.ts';
import { httpMessageRemovalApi } from './message-removal.tsx';
import type { MessageRemovalApi } from './message-removal.tsx';
import { AgentDm } from './agent-thread/agent-dm.tsx';
import { PastAgentDm, usePastAgents } from './agent-thread/past-agent-dm.tsx';
import { useChat } from './use-chat.ts';
import { WorkspaceNamesContext } from './takeover-note.tsx';
import { GraphPage } from './graph-view.tsx';
import { PageHint } from './page-hint.tsx';
import { useStaffFirst } from './staff-start.tsx';
import { httpNoticeApi, JoinNoticeGate, NoticeSettings } from './join-notice.tsx';
import { AttachmentRetentionSettings } from './attachment-retention.tsx';
import type { NoticeApi } from './join-notice.tsx';
import { httpDataTablesApi } from './data-tables-api.ts';
import type { DataTablesApi } from './data-tables-api.ts';
import { DataTablesPage } from './data-tables-views.tsx';
import type { OrgUnitsApi } from './org-units-api.ts';
import { httpOrgUnitsApi } from './org-units-api.ts';
import { OrgUnitList, OrgUnitPage, UnitChannelLinks, useOrgUnits } from './org-units.tsx';
import { OrgUnitCreate } from './org-unit-create.tsx';
import { QueryAndParts } from './ui/query-and-parts.tsx';

export function App({ chatApi, agentsApi, s5aApi, membersApi = httpMembersApi, kbApi = httpKbApi, kbSetupApi = httpKbSetupApi, noticeApi = httpNoticeApi, removalApi = httpMessageRemovalApi, sidebarApi, agentFoldersApi, agentConversationsApi, dispatchApi, orgUnitsApi, memberRequestsApi, tablesApi, changeDraftsApi, auditApi }: {
  chatApi?: (user: SessionUser) => ChatApi;
  agentsApi?: (user: SessionUser) => AgentsApi;
  s5aApi?: (user: SessionUser) => S5aApi;
  /** A factory (mock preview) or a fixed API (the HTTP client). */
  membersApi?: MembersApi | ((user: SessionUser) => MembersApi);
  kbApi?: KbApi;
  kbSetupApi?: KbSetupApi;
  noticeApi?: NoticeApi;
  removalApi?: MessageRemovalApi | null;
  sidebarApi?: (user: SessionUser) => SidebarApi;
  agentFoldersApi?: (user: SessionUser) => AgentFoldersApi;
  agentConversationsApi?: (user: SessionUser) => AgentConversationsApi;
  dispatchApi?: (user: SessionUser) => DispatchApi;
  orgUnitsApi?: (user: SessionUser) => OrgUnitsApi;
  memberRequestsApi?: (user: SessionUser) => MemberRequestsApi;
  /** Shared tables; the HTTP client when absent. */
  tablesApi?: (user: SessionUser) => DataTablesApi;
  changeDraftsApi?: (user: SessionUser) => ChangeDraftsApi;
  auditApi?: (user: SessionUser) => AuditRecordsApi;
}) {
  // A factory membersApi (mock preview) needs a user; the invite flow runs before one is known, and its
  // accept() call does not use it.
  const members = typeof membersApi === 'function'
    ? (user?: SessionUser) => membersApi(user ?? { id: 'usr_invited', name: '受邀者' })
    : () => membersApi;

  return (
    <AuthShell inviteApi={() => members()}>
      {(user, session) => <JoinNoticeGate key={user.id} api={noticeApi} onSignOut={() => { void session.signOut(); }}>
        <WorkspaceWithAnswers user={user} api={chatApi ? chatApi(user) : httpChatApi}
          agentsApi={agentsApi ? agentsApi(user) : httpAgentsApi}
          s5aApi={s5aApi ? s5aApi(user) : httpS5aApi}
          membersApi={members(user)}
          kbApi={kbApi}
          kbSetupApi={kbSetupApi}
          removalApi={removalApi}
          noticeApi={noticeApi}
          sidebarApi={sidebarApi ? sidebarApi(user) : httpSidebarApi}
          agentFoldersApi={agentFoldersApi ? agentFoldersApi(user) : httpAgentFoldersApi}
          agentConversationsApi={agentConversationsApi ? agentConversationsApi(user) : httpAgentConversationsApi}
          dispatchApi={dispatchApi?.(user)}
          orgUnitsApi={orgUnitsApi ? orgUnitsApi(user) : httpOrgUnitsApi}
          memberRequestsApi={memberRequestsApi ? memberRequestsApi(user) : httpMemberRequestsApi}
          auditApi={auditApi ? auditApi(user) : httpAuditRecordsApi}
          tablesApi={tablesApi ? tablesApi(user) : httpDataTablesApi}
          changeDraftsApi={changeDraftsApi ? changeDraftsApi(user) : httpChangeDraftsApi}
          onUnauthorized={session.onUnauthorized}
          onSignedOut={session.onSignedOut}
          signOut={session.signOut} />
      </JoinNoticeGate>}
    </AuthShell>
  );
}

/** The workspace, with a store for the answers its screens ask for (ui/query-and-parts.tsx). */
function WorkspaceWithAnswers(props: Parameters<typeof Workspace>[0]) {
  return <QueryAndParts><Workspace {...props} /></QueryAndParts>;
}

function useHashRoute() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  // Only the page of one shared table sets `unsaved`. While it is set, a change to another page waits for the person.
  const unsaved = useRef(false);
  const [waiting, setWaiting] = useState<Route>();
  const wait = useCallback((next: Route) => {
    if (!unsaved.current || next.view === 'tables') return false;
    setWaiting(next);
    return true;
  }, []);
  useEffect(() => {
    // An old address shows the new one in the address bar too, without a step back to it.
    const moved = () => { if (movedAddress(window.location.hash)) window.location.replace(routeHash(parseRoute(window.location.hash))); };
    const update = () => {
      moved();
      const next = parseRoute(window.location.hash);
      // Back, or a link: the address has changed already, so it returns to the page that still shows.
      if (wait(next)) window.history.replaceState(null, '', routeHash({ view: 'tables' }));
      else setRoute(next);
    };
    moved();
    window.addEventListener('hashchange', update);
    return () => { window.removeEventListener('hashchange', update); };
  }, [wait]);
  const navigate = useCallback((next: Route, replace = false) => {
    if (wait(next)) return;
    const hash = routeHash(next);
    if (window.location.hash !== hash) {
      if (replace) window.location.replace(hash);
      else window.location.hash = hash;
    }
    setRoute(next);
  }, [wait]);
  const hold = useCallback((value: boolean) => { unsaved.current = value; }, []);
  const stay = useCallback(() => { setWaiting(undefined); }, []);
  const go = useCallback(() => {
    unsaved.current = false;
    setWaiting(undefined);
    if (waiting) navigate(waiting);
  }, [waiting, navigate]);
  return [route, navigate, { asked: waiting !== undefined, hold, stay, go }] as const;
}

function Workspace({ user, api, agentsApi, s5aApi, membersApi, kbApi, kbSetupApi, noticeApi, removalApi, sidebarApi, agentFoldersApi, agentConversationsApi, dispatchApi, orgUnitsApi, memberRequestsApi, tablesApi, changeDraftsApi, auditApi, onUnauthorized, onSignedOut, signOut }: {
  user: SessionUser;
  api: ChatApi;
  agentsApi: AgentsApi;
  s5aApi: S5aApi;
  membersApi: MembersApi;
  kbApi: KbApi;
  kbSetupApi: KbSetupApi;
  noticeApi: NoticeApi;
  removalApi: MessageRemovalApi | null;
  sidebarApi: SidebarApi;
  agentFoldersApi: AgentFoldersApi;
  agentConversationsApi: AgentConversationsApi;
  dispatchApi: DispatchApi | undefined;
  orgUnitsApi: OrgUnitsApi;
  memberRequestsApi: MemberRequestsApi;
  tablesApi: DataTablesApi;
  changeDraftsApi: ChangeDraftsApi;
  auditApi: AuditRecordsApi;
  onUnauthorized: AuthSession['onUnauthorized'];
  onSignedOut: AuthSession['onSignedOut'];
  signOut: AuthSession['signOut'];
}) {
  const [route, navigate, leave] = useHashRoute();
  const [api_] = useState(() => api);
  const [agentsApi_] = useState(() => agentsApi);
  const chat = useChat(api_, user.id, onUnauthorized);
  const agents = useAgents(agentsApi_, chat);
  const workspaceNames = useMemo(() => ({
    member: (id: string) => id === user.id ? user.name : chat.memberMap.get(id)?.name,
    channel: (id: string) => chat.channels.find(channel => channel.id === id)?.name,
    company: agents.companyName,
  }), [user, chat.memberMap, chat.channels, agents.companyName]);
  const [membersApi_] = useState(() => membersApi);
  const loadAdmin = useCallback(async () => adminOf(await membersApi_.members()), [membersApi_]);
  const { refresh: refreshAgentsNow } = agents;
  const refreshAgents = useCallback(() => { void refreshAgentsNow(); }, [refreshAgentsNow]);
  const pastAgents = usePastAgents(agentsApi_, chat.subscribe, agents.loaded, agents.agents.map(agent => agent.id));
  const [s5a] = useState(() => s5aApi);
  const [dispatch] = useState(() => dispatchApi);
  const inbox = useInbox(s5a, user.id, chat);
  const requests = usePromotions(api_.promotions, user.id, chat);
  const [s5aContext] = useState(() => ({ api: s5a, me: user.id }));
  const [signingOut, setSigningOut] = useState(false);
  const [shortcutsShown, setShortcutsShown] = useState(false);
  const [jumping, setJumping] = useState(false);
  // The channel (and topic) I was last in: the default background for a 幕僚 request.
  const [context, setContext] = useState<StaffContext>({});
  const routeChannel = route.view === 'channel' ? route.id : undefined;
  const routeTopic = route.view === 'channel' ? route.topic : undefined;
  if (routeChannel && (context.channelId !== routeChannel || context.topic !== routeTopic)) {
    setContext({ channelId: routeChannel, topic: routeTopic });
  }
  // The Agent whose page was opened from its conversation's settings button, while that page is on screen.
  const [settingsOf, setSettingsOf] = useState<string>();
  if (settingsOf !== undefined && !(route.view === 'agent' && route.id === settingsOf)) setSettingsOf(undefined);
  const agentNames = new Map(agents.agents.map(agent => [agent.id, agent.name]));
  const { permissions } = agents;
  const canInvite = (permissions?.invite.length ?? 0) > 0;
  const canManageMembers = permissions?.manage_tiers ?? false;
  const canCreateTeam = permissions ? permissions.manage_team_agents
    : agents.isAdmin || chat.channels.some(channel => channel.my_role === 'owner');
  const [orgUnits_] = useState(() => orgUnitsApi);
  const units = useOrgUnits(orgUnits_);
  const isCore = agents.tier === 'core';
  const canCreateProject = isCore || (permissions?.create_channel ?? false);
  const people = chat.members.map(member => ({ id: member.id, name: member.name }));
  const companyAgentPeople = agents.agents.filter(agent => agent.kind === 'team').map(agent => ({ id: agent.id, name: agent.name }));
  const { retry: reloadUnits } = units;
  const { refresh: refreshChat } = chat;
  const unitsChanged = useCallback(() => { reloadUnits(); void refreshChat(); }, [reloadUnits, refreshChat]);
  const [tierSettings, setTierSettings] = useState<TierSettings>();
  rememberTierNames(tierSettings);
  useEffect(() => {
    let active = true;
    membersApi.settings().then(settings => { if (active) setTierSettings(settings); }, () => { /* default names */ });
    return () => { active = false; };
  }, [membersApi]);

  const invitations = useCallback(() => membersApi.invitations(), [membersApi]);
  const openStaff = useCallback(() => { navigate({ view: 'staff' }, true); }, [navigate]);
  const deciding = useStaffFirst(agentsApi_, user.id, openStaff);

  const [picked, setPicked] = useState<Section>();
  const sections = sectionsOf(route);
  const section: Section = picked && sections.includes(picked) ? picked : sections[0] ?? 'home';
  const lastSeen = useRef(new Map<Section, typeof route>());
  useEffect(() => { lastSeen.current.set(section, route); }, [section, route]);
  const [pinsApi] = useState(() => sidebarApi);
  const [tables] = useState(() => tablesApi);
  const [audit] = useState(() => auditApi);
  const { pins, change: changePins, problem: pinProblem } = usePins(pinsApi);
  const [foldersApi] = useState(() => agentFoldersApi);
  const agentFolders = useAgentFolders(foldersApi);
  const [conversationsApi] = useState(() => agentConversationsApi);
  const agentConversations = useAgentConversations(conversationsApi, chat, agents.loaded ? agents.agents.map(agent => agent.id) : undefined,
    route.view === 'agent-dm' ? route.id : route.view === 'staff' ? 'staff' : undefined);
  const [moreOpen, setMoreOpen] = useState(false);
  const [columnOpen, setColumnOpen] = useState(false);
  useEffect(() => { rememberChat(route); }, [route]);
  // 「訊息」 clicked before its lists came in: the conversation to open is chosen once they have.
  const chatStarting = useRef(false);
  const openSection = (next: Section) => {
    setPicked(next);
    setMoreOpen(false);
    // The home page has no column to open: a link followed from its board shows that page, not a column over it.
    setColumnOpen(next !== 'home');
    const seen = lastSeen.current.get(next);
    if (next !== 'chat' || (seen && !(seen.view === 'search' && seen.query === ''))) { navigate(seen ?? firstRoute[next]); return; }
    if (chat.listed) { navigate(chatStart(lastChat(), chat.channels, chat.dms)); return; }
    chatStarting.current = true;
    navigate(firstRoute.chat);
  };
  useEffect(() => {
    if (!chatStarting.current || !chat.listed) return;
    chatStarting.current = false;
    // Only if the person is still waiting on that page, not after moving on. The address says so at once; `route` here
    // is still the page before when they click just as the lists come in.
    const here = parseRoute(window.location.hash);
    if (here.view === 'search' && here.query === '') navigate(chatStart(lastChat(), chat.channels, chat.dms), true);
  }, [chat.listed, chat.channels, chat.dms, navigate]);
  /** The column stays as it is when the page opened from it can be shown beside it (a search from 「Agent」 stays there). */
  const navigateFromColumn = (target: typeof route) => { setPicked(section); navigate(target); };
  const openCategory = (key: Category) => { openSection(key); };
  /** A page opened straight from 「更多」: there is nothing left to choose in the column. */
  const openPage = (view: 'skills' | 'decisions') => {
    setMoreOpen(false);
    setColumnOpen(false);
    navigate({ view });
  };
  const jump = (to: MenuTarget) => {
    if (to === 'shortcuts') { setShortcutsShown(true); return; }
    if (typeof to === 'string') { openSection(to); return; }
    setPicked(undefined);
    setMoreOpen(false);
    setColumnOpen(false);
    navigate(to);
  };
  // Counts on the rail: each thing counts in one category only (design「圖示上的數字」). Who has not pinned 工作 sees
  // the number of work items on the home page.
  const { dm, raises } = useRaises(agents, chat.subscribe);
  const myRaises = waitingRaises(raises, agents.openTasks, user.id);
  const reviews = useReviews(user.id, dispatch === undefined, agents.agents);
  const company = useCompanyCards({ kb: kbApi, members: membersApi, me: user.id, tier: agents.tier,
    canInvite: (permissions?.invite.length ?? 0) > 0 });
  const memberRequests = useMemberRequests({ api: memberRequestsApi, me: user.id, tier: agents.tier, settings: tierSettings,
    isAdmin: permissions?.workspace_admin === true, channels: chat.channels });
  const waitingOnMe = needsMeCount(agents, inbox, requests, useNow(),
    myRaises.length + reviews.cards.length + company.needsMe + memberRequests.toDecide.length);
  const [homeColumn, setHomeColumn] = useState<HomeColumn>('needs-me');
  const showHomeColumn = (column: HomeColumn) => { setHomeColumn(column); jumpToColumn(column); };
  const chatCount = [...chat.unread.values()].reduce((sum, entry) => sum + (entry.scope === 'dm' ? entry.unread_count : entry.mention_count), 0);
  const counts = { home: waitingOnMe, chat: chatCount, work: useWorkCount(pins.includes('work') ? s5a.graph : undefined, section) };
  const running = myRunningCount(agents.openTasksRead, agents.openTasks);
  const quotaOut = agents.openTasks.some(task => task.status === 'waiting_quota');
  useEffect(() => { document.title = waitingOnMe > 0 ? `(${String(waitingOnMe)}) Brain Ripple` : 'Brain Ripple'; }, [waitingOnMe]);

  let main;
  if (route.view === 'channel') {
    const channel = chat.channels.find(item => item.id === route.id);
    const invite = channel && inviteRoute(channel, canInvite, canManageMembers);
    main = <Conversation api={api_} chat={chat} kind="channel" id={route.id} topic={route.topic} focus={route.focus}
      title={channel ? (channel.unit ? channel.name : '# ' + channel.name) : '頻道'} agentNames={agentNames}
      headerExtra={channel && <>
        {channel.unit && <UnitChannelLinks unit={channel.unit} onNavigate={navigate} />}
        <ChannelPeople key={channel.id} chat={chat} count={channel.member_count} people={api_.channelPeople && {
          tier: agents.tier,
          api: api_.channelPeople, channel, chat, onLeft: () => { navigate({ view: 'home' }); },
        }} />
      </>}
      onInvite={invite && (() => { navigate(invite); })}
      closed={channel?.unit && channel.archived ? '這個' + (channel.unit.kind === 'project' ? '專案' : '部門') + '已封存，不能再發訊息。' : undefined}
      removal={agents.tier === 'core' && removalApi ? removalApi : undefined}
      onForbidden={() => { void agents.refresh(); }}
      tierName={tier => tierLabel(tierSettings, tier)} tier={agents.tier}
      agentOptions={agents.agents.filter(agent => agent.kind !== 'staff')}
      staffAgent={agents.agents.find(agent => agent.kind === 'staff' && agent.owner_id === user.id)}
      agents={agents}
      onTopic={(topic, renamed) => { navigate(topic ? { view: 'channel', id: route.id, topic } : { view: 'channel', id: route.id }, renamed); }} />;
  } else if (route.view === 'dm') {
    const dm = chat.dms.find(item => item.id === route.id);
    main = <Conversation api={api_} chat={chat} kind="dm" id={route.id} focus={route.focus} title={dmTitle(dm, user.id, chat.memberMap)}
      tierName={tier => tierLabel(tierSettings, tier)} requests={requests}
      onTopic={() => { /* Direct messages have no topics. */ }} />;
  } else if (route.view === 'search') {
    main = <SearchView api={api_} chat={chat} query={route.query} onNavigate={navigate} />;
  } else if (route.view === 'new-channel') {
    main = <NewChannel api={api_} chat={chat} onNavigate={navigate} tier={agents.tier} />;
  } else if (route.view === 'browse') {
    main = <BrowseChannels api={api_} chat={chat} onNavigate={navigate} />;
  } else if (route.view === 'new-dm') {
    main = <NewDm api={api_} chat={chat} onNavigate={navigate} />;
  } else if (route.view === 'staff') {
    main = <StaffChat agents={agents} channels={chat.channels} context={context} subscribe={chat.subscribe} onOpen={navigate}
      changeDraftsApi={changeDraftsApi} settings={tierSettings}
      facts={{ me: user.id, canInvite: (permissions?.invite.length ?? 0) > 0, invitations,
        alone: chat.members.length > 0 ? chat.members.length === 1 : undefined }} />;
  } else if (route.view === 'agent') {
    main = <AgentPage key={route.id} agents={agents} id={route.id} me={user.id} inbox={inbox} raises={myRaises} schedulesApi={s5a}
      toMemory={settingsOf === route.id}
      onDirect={agent => { navigate({ view: 'agent-dm', id: agent.id }); }} />;
  } else if (route.view === 'agent-dm') {
    const agent = agents.agentMap.get(route.id);
    const past = agent ? undefined : pastAgents.find(item => item.agent_id === route.id);
    main = agent && agent.kind !== 'staff'
      ? <AgentDm key={agent.id} agents={agents} agent={agent} job={agentSubtitle(agent)} channels={chat.channels} me={user.id}
        subscribe={chat.subscribe} onSettings={() => { setSettingsOf(agent.id); navigate({ view: 'agent', id: agent.id }); }} />
      : past ? <PastAgentDm key={past.agent_id} agents={agents} subscribe={chat.subscribe} past={past} />
      : <section className="content"><p>{agents.loaded ? '找不到這個 Agent，或你沒有權限。' : '載入中…'}</p></section>;
  } else if (route.view === 'new-agent') {
    main = <NewAgent key={route.kind} agents={agents} kind={route.kind} channels={chat.channels} members={chat.members}
      onNavigate={navigate} settings={tierSettings} />;
  } else if (route.view === 'org-units') {
    main = <OrgUnitList units={units} canCreateDepartment={isCore} canCreateProject={canCreateProject} onNavigate={navigate} />;
  } else if (route.view === 'org-unit') {
    main = <OrgUnitPage key={route.id} api={orgUnits_} id={route.id} me={user.id} core={isCore} people={people}
      companyAgents={companyAgentPeople} onNavigate={navigate} onChanged={unitsChanged} />;
  } else if (route.view === 'new-org-unit') {
    main = <OrgUnitCreate key={route.kind} api={orgUnits_} kind={route.kind} me={user.id} core={isCore}
      canCreateProject={canCreateProject} people={people} companyAgents={companyAgentPeople} onNavigate={navigate}
      onCreated={unitsChanged} />;
  } else if (route.view === 'kb') {
    main = <KnowledgePage api={kbApi} onOpen={navigate} setup={{
      api: kbSetupApi, me: user.id, people: chat.members, loadAdmin,
      channels: chat.channels.filter(channel => !channel.archived),
    }} />;
  } else if (route.view === 'kb-doc') {
    main = <KnowledgeDoc key={route.id} api={kbApi} id={route.id} {...(route.anchor && { anchor: route.anchor })} onOpen={navigate} />;
  } else if (route.view === 'tables') {
    main = <DataTablesPage api={tables} viewer={{ userId: user.id, name: user.name, tier: agents.tier }}
      channels={chat.channels.filter(channel => channel.my_role)} members={chat.members}
      leave={{ ...leave, stay: () => { leave.stay(); setColumnOpen(false); } }} />;
  } else if (route.view === 'people') {
    main = <PeopleAccessPage api={membersApi} me={user.id} permissions={permissions} settings={tierSettings}
      channels={chat.channels} {...(route.tab && { tab: route.tab })}
      onTab={tab => { navigate(tab === 'advanced' ? { view: 'people', tab } : { view: 'people' }); }}
      onInvite={() => { navigate({ view: 'invites' }); }} onSettings={setTierSettings}
      onOrgUnits={() => { navigate({ view: 'org-units' }); }} onAudit={() => { navigate({ view: 'audit' }); }} onStale={refreshAgents} />;
  } else if (route.view === 'audit') {
    main = <AuditPage api={audit} agents={agents.agents} channelName={workspaceNames.channel}
      members={people.some(person => person.id === user.id) ? people : [...people, { id: user.id, name: user.name }]} />;
  } else if (route.view === 'invites') {
    main = <InvitePage api={membersApi} permissions={permissions} settings={tierSettings} channels={chat.channels}
      onStale={refreshAgents} />;
  } else if (route.view === 'settings') {
    main = <><BridgeSettings agents={agents} /><MyAgentsStatus agents={agents} me={user.id} onNavigate={navigate} /><NoticeSettings api={noticeApi} />
      {api.attachmentRetention && <AttachmentRetentionSettings load={api.attachmentRetention} />}
      <LeaveWorkspace api={membersApi} me={user.id} settings={tierSettings} onLeft={onSignedOut} /></>;
  } else if (route.view === 'work-items') {
    main = route.list === 'waiting' ? <AgentWork agents={agents} subscribe={chat.subscribe} />
      : route.list === 'all' ? <Home key="all" user={user} members={chat.memberMap} onUnauthorized={onUnauthorized} />
      : route.list === 'claimable' && permissions?.claim_work !== true ? <NoClaimableWork identity={agents.identity} />
      : <Home key={route.list ?? 'mine'} only={route.list ?? 'mine'} user={user} members={chat.memberMap}
        onUnauthorized={onUnauthorized} />;
  } else if (route.view === 'decisions') {
    main = <DecisionsPage api={s5a} onOpen={navigate} />;
  } else if (route.view === 'graph') {
    main = <GraphPage api={s5a.graph} onOpen={navigate}
      memberName={id => id === user.id ? user.name : chat.memberMap.get(id)?.name ?? '成員'} />;
  } else if (route.view === 'decision') {
    main = <DecisionPage key={route.id} api={s5a} id={route.id} onOpen={navigate}
      memberName={id => id === user.id ? user.name : chat.memberMap.get(id)?.name ?? '成員'} />;
  } else if (route.view === 'work-removal') {
    main = <WorkRemovalPage key={route.target + ':' + route.id} target={route.target} id={route.id} tier={agents.tier} loaded={agents.loaded}
      remove={agents.api.removeWork} onForbidden={() => { void agents.refresh(); }} onHome={() => { navigate({ view: 'home' }); }} />;
  } else if (route.view === 'skills') {
    main = <SkillsPage api={s5a} agents={agents.agents} me={user.id} />;
  } else if (route.view === 'schedules') {
    main = <SchedulesPage api={s5a} agents={agents.agents} tasks={agents.tasks} me={user.id} tier={agents.tier} onNavigate={navigate} />;
  } else if (deciding) {
    main = <section className="content"><p>載入中…</p></section>;
  } else {
    main = <HomeBoard agents={agents} inbox={inbox} api={s5a} user={user} members={chat.memberMap} requests={requests} dispatch={dispatch}
      dm={dm} raises={myRaises} reviews={reviews} company={company} memberRequests={memberRequests} count={waitingOnMe} column={homeColumn} onColumn={setHomeColumn} onNavigate={navigate}
      notices={agents.api.a2a && <AgentLimitNotices api={agents.api.a2a} />} />;
  }

  /** The home page has no second column (「更多」 still opens one over it). */
  const withColumn = moreOpen || section !== 'home';
  return (
    <S5aContext value={s5aContext}>
      <WorkspaceNamesContext value={workspaceNames}>
      <div className="workspace">
        {/* On a phone the column covers the page, and with it the question whether to leave. */}
        <nav aria-label="工作區" className={'nav-shell' + (columnOpen && !leave.asked ? ' column-open' : '') + (withColumn ? '' : ' no-column')}
          onKeyDown={event => { if (event.key === 'Escape') { setColumnOpen(false); setMoreOpen(false); } }}>
          <Rail pins={pins} section={railSection(section, route.view, pins)} moreOpen={moreOpen} counts={counts}
            running={running} quotaOut={quotaOut} userName={user.name} signingOut={signingOut}
            stop={<StopWork agents={agents} />}
            onCategory={openCategory} onHome={() => { openSection('home'); navigate({ view: 'home' }); }}
            onMore={() => { setMoreOpen(open => !open); setColumnOpen(true); }}
            onSettings={() => { openSection('settings'); }}
            onRunStatus={() => { openSection('home'); navigate({ view: 'home' }); showHomeColumn('doing'); }}
            onShortcuts={() => { setShortcutsShown(true); }}
            onSignOut={() => {
              setSigningOut(true);
              void signOut().finally(() => { setSigningOut(false); });
            }} />
          {withColumn && <div className="second-column">
            {moreOpen
              ? <MoreList pins={pins} section={section} view={route.view} counts={counts} onPins={changePins} onOpen={openCategory}
                onPage={openPage} onJump={() => { setJumping(true); }} problem={pinProblem} />
              : <Sidebar route={route} section={section} me={user.id} channels={chat.channels} dms={chat.dms} members={chat.memberMap}
                unread={chat.unread} onNavigate={navigateFromColumn} messageSource={{ api: api_, chat }}
                onPicked={() => { setColumnOpen(false); }} staffAttention={agents.approvals.length} canCreateTeam={canCreateTeam}
                staffAgent={agents.agents.find(agent => agent.kind === 'staff')}
                canCreateChannel={permissions?.create_channel ?? true} canManageMembers={canManageMembers}
                canInvite={canInvite} canClaimWork={permissions?.claim_work}
                canBrowsePublic={agents.tier !== 'guest'}
                units={units} canCreateDepartment={isCore} canCreateProject={canCreateProject}
                agentFolders={agentFolders} agentConversations={agentConversations}
                myAgents={agents.agents.filter(agent => agent.kind === 'personal')}
                companyAgents={agents.agents.filter(agent => agent.kind === 'team')} pastAgents={pastAgents} />}
            <button type="button" className="link column-close" onClick={() => { setColumnOpen(false); setMoreOpen(false); }}>收起</button>
          </div>}
        </nav>
        <div className="main">
          {chat.error && <p className="error banner" role="alert">{chat.error}</p>}
          {/* The 幕僚 conversation has its own first steps. */}
          {section !== 'settings' && route.view !== 'staff' && <PageHint key={section} me={user.id} page={section} />}
          {main}
        </div>
        <ShortcutList open={shortcutsShown} onOpen={setShortcutsShown} />
        <JumpMenu open={jumping} onOpen={setJumping} onPick={jump} me={user.id} chat={chat} agents={agents} units={units} can={{
          claimWork: permissions?.claim_work === true, manageMembers: canManageMembers, invite: canInvite,
          createChannel: permissions?.create_channel ?? true, browsePublic: agents.tier !== 'guest', createTeamAgent: canCreateTeam,
          createProject: canCreateProject, createDepartment: isCore,
        }} />
      </div>
      </WorkspaceNamesContext>
    </S5aContext>
  );
}
