import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { Agent } from '@brain-ripple/contracts/agents';
import { searchLimits, searchQueryProblem, searchTerms } from '@brain-ripple/contracts/search';

import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';
import { staffName } from './agent-name.ts';
import { ApiFailure } from './api.ts';
import type { ChatApi } from './chat-api.ts';
import { imeComposing } from './mentions.tsx';
import type { Conversations } from './nav/agent-conversations-api.ts';
import type { AgentFolder, AgentFolders } from './nav/agent-folders-api.ts';
import { folderNameProblem } from './nav/agent-folders-api.ts';
import { foldedKey } from './nav/nav-model.ts';
import { maybeStale } from './reread.ts';
import type { Route } from './route.ts';
import { sameRoute } from './route.ts';
import { Highlighted, formToQuery, hitPlace, hitRoute, hitsIn, queryToForm, searchRoute, useMessageSearch } from './search.tsx';
import type { ChatState } from './use-chat.ts';

export type AgentEntry = Pick<Agent, 'id' | 'name'>
  & Partial<Pick<Agent, 'status' | 'my_use' | 'position' | 'avatar' | 'kind' | 'runtime' | 'template_id'>>;

export function agentSubtitle(agent: AgentEntry, templateName: (id: string) => string | undefined = () => undefined) {
  const job = agent.template_id ? templateName(agent.template_id)?.trim() : undefined;
  return job && job !== agent.name.trim() ? job : undefined;
}

export type AgentFilter = 'all' | 'busy' | 'ask' | 'assign';
export type AgentSort = 'given' | 'name';
export const filterNames: Record<AgentFilter, string> = { all: '全部', busy: '只看執行中', ask: '只看提問', assign: '只看交辦' };

/**
 * What a group shows: names (or the template's name) holding the search text, then the filter. 只看交辦 keeps the
 * Agents I may hand work to, 核准 included (it allows 交辦 too). 名稱 sorts by name; otherwise the given order stays.
 */
export function visibleAgents(list: readonly AgentEntry[], { query, filter, sort, templateName }: {
  query: string; filter: AgentFilter; sort: AgentSort; templateName?: ((id: string) => string | undefined) | undefined;
}): AgentEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  const shown = list.filter(agent => {
    if (needle && ![agent.name, agentSubtitle(agent, templateName) ?? '']
      .some(text => text.toLocaleLowerCase().includes(needle))) return false;
    if (filter === 'busy') return agent.status === 'busy';
    if (filter === 'ask') return agent.my_use === 'ask';
    if (filter === 'assign') return agent.my_use === 'assign' || agent.my_use === 'approve';
    return true;
  });
  return sort === 'name' ? shown.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')) : shown;
}

/** Today: the time (下午5:03); another day this year: 12月12日; another year: 2025年12月12日. */
export function listTime(at: string, now = new Date()) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return '';
  if (when.toDateString() === now.toDateString()) {
    return when.toLocaleTimeString('zh-TW', { hour: 'numeric', minute: '2-digit' });
  }
  const day = `${String(when.getMonth() + 1)}月${String(when.getDate())}日`;
  return when.getFullYear() === now.getFullYear() ? day : `${String(when.getFullYear())}年${day}`;
}

const staffJob = '替你分派、追進度';
const countText = (count: number, more = false) => (count > 99 || more ? '99+' : String(count));

export type GroupStore = Pick<Storage, 'getItem' | 'setItem'>;
const browserStore = (): GroupStore | undefined => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
};

/** The groups folded in this browser; anything unreadable means none. */
export function readFolded(store = browserStore()): string[] {
  try {
    const kept: unknown = JSON.parse(store?.getItem(foldedKey) ?? '[]');
    return Array.isArray(kept) ? kept.filter((item): item is string => typeof item === 'string' && item.length <= 80) : [];
  } catch {
    return [];
  }
}

/**
 * The Agents placed: the pinned ones (system folder 置頂), each own folder with its Agents in the folder's order, the
 * archived ones, and the rest (未分組) in the given order. Only Agents in `agents` (the ones I may see now) appear
 * anywhere, whatever a folder lists; an Agent listed twice counts where it is listed first.
 */
export function placeAgents(agents: readonly AgentEntry[], folders: readonly AgentFolder[]) {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const placed = new Set<string>();
  const take = (ids: readonly string[]) => ids.flatMap(id => {
    const agent = byId.get(id);
    if (!agent || placed.has(id)) return [];
    placed.add(id);
    return [agent];
  });
  const pinned = take(folders.find(folder => folder.system === 'pinned')?.agent_ids ?? []);
  const archived = take(folders.find(folder => folder.system === 'archived')?.agent_ids ?? []);
  const own = folders.filter(folder => folder.system === null)
    .map(folder => ({ folder, agents: take(folder.agent_ids) }));
  return { pinned, own, archived, ungrouped: agents.filter(agent => !placed.has(agent.id)) };
}

/** A button that opens a few actions under it. Escape or a click outside closes it and focus goes back to the button,
 *  unless the action says it takes the focus itself (`close(false)`). */
function Menu({ label, describedBy, className, icon = '⋯', buttonId, children }: {
  label: string; describedBy?: string; className?: string; icon?: ReactNode; buttonId?: string;
  children: (close: (refocus?: boolean) => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return undefined;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => { document.removeEventListener('pointerdown', outside); };
  }, [open]);
  // Focus moves in an effect: the actions get `close` while rendering, and refs are read only after it.
  const [closed, setClosed] = useState(0);
  useEffect(() => { if (closed > 0) trigger.current?.focus(); }, [closed]);
  const close = (refocus = true) => { setOpen(false); if (refocus) setClosed(count => count + 1); };
  return (
    <div ref={box} className={'list-menu' + (className ? ' ' + className : '') + (open ? ' open' : '')}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return;
        close();
        event.stopPropagation();
      }}>
      <button ref={trigger} id={buttonId} type="button" className="list-menu-button" aria-label={label} title={label}
        aria-describedby={describedBy} aria-expanded={open} aria-controls={id} onClick={() => { setOpen(!open); }}>
        <span aria-hidden="true">{icon}</span>
      </button>
      {open && <div id={id} className="list-menu-panel" role="group" aria-label={label}>{children(close)}</div>}
    </div>
  );
}

export function RowActions({ agent, folders, pinned, archived, inFolder, nameId, onChange, onLeave, onOpen }: {
  agent: AgentEntry;
  /** Undefined while the groups are not read: then nothing offers to move. */
  folders?: AgentFolders | undefined;
  pinned: boolean; archived: boolean; inFolder?: AgentFolder | undefined; nameId: string;
  onChange: (change: () => Promise<string | undefined>) => void; onLeave: () => void; onOpen: AgentListProps['onOpen'];
}) {
  const pinnedFolder = folders?.items.find(folder => folder.system === 'pinned');
  const archivedFolder = folders?.items.find(folder => folder.system === 'archived');
  const choose = (change: () => Promise<string | undefined>) => () => { onChange(change); };
  return <>
    {folders && pinnedFolder && (pinned
      ? <button type="button" onClick={choose(() => folders.unfile(agent.id))}>取消置頂</button>
      : <button type="button" onClick={choose(() => folders.file(agent.id, pinnedFolder.id))}>置頂</button>)}
    {folders?.items.filter(folder => folder.system === null && folder.id !== inFolder?.id).map(folder => (
      <button type="button" key={folder.id} onClick={choose(() => folders.file(agent.id, folder.id))}>移到「{folder.name}」</button>
    ))}
    {folders && inFolder && <button type="button" onClick={choose(() => folders.unfile(agent.id))}>移出「{inFolder.name}」</button>}
    {folders && archivedFolder && (archived
      ? <button type="button" onClick={choose(() => folders.unfile(agent.id))}>取消封存</button>
      : <button type="button" onClick={choose(() => folders.file(agent.id, archivedFolder.id))}>封存</button>)}
    <button type="button" aria-describedby={nameId} onClick={() => { onLeave(); onOpen({ view: 'agent', id: agent.id }); }}>Agent 設定</button>
  </>;
}

const folderShapes = {
  closed: 'M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.8 2h6.6a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z',
  open: 'M2.5 14.5v-9A1.5 1.5 0 0 1 4 4h3.6l1.8 2h5.1A1.5 1.5 0 0 1 16 7.5V9M2.5 14.5l1.7-4.5A1.5 1.5 0 0 1 5.6 9h11.5a1 1 0 0 1 .95 1.3l-1.5 4.7a1.5 1.5 0 0 1-1.4 1H4a1.5 1.5 0 0 1-1.5-1.5z',
};
const FolderIcon = ({ open = false }: { open?: boolean }) => (
  <svg viewBox="0 0 20 20" width="18" height="18" data-folder={open ? 'open' : 'closed'} aria-hidden="true" focusable="false">
    <path d={open ? folderShapes.open : folderShapes.closed}
      fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
  </svg>
);

const SearchIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
    <path d="M9 3.5a5.5 5.5 0 1 1 0 11a5.5 5.5 0 0 1 0-11zM13.2 13.2l3.6 3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);
const FilterIcon = () => (
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
    <path d="M3.5 6h13M6 10h8M8.5 14h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

/** The name field of 新增分組 and 改名: Enter saves, Escape (or 取消) leaves it. */
function FolderNameForm({ label, initial = '', onSave, onCancel }: {
  label: string; initial?: string; onSave: (name: string) => Promise<string | undefined>; onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const [problem, setProblem] = useState<string>();
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  return (
    <form className="folder-form" aria-label={label} onSubmit={event => {
      event.preventDefault();
      const refused = folderNameProblem(name);
      if (refused) { setProblem(refused); return; }
      setSaving(true);
      void onSave(name.trim()).then(result => { setSaving(false); setProblem(result); });
    }} onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onCancel();
    }}>
      <input autoFocus aria-label="分組名稱" maxLength={40} value={name} aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? errorId : undefined} onChange={event => { setName(event.target.value); setProblem(undefined); }} />
      <span className="folder-form-actions">
        <button type="submit" disabled={saving}>儲存</button>
        <button type="button" className="link" onClick={onCancel}>取消</button>
      </span>
      {problem && <span id={errorId} className="error" role="alert">{problem}</span>}
    </form>
  );
}

/** What 「＋」 offers: only what this person may make, and a new group once the groups are read. */
export function CreateActions({ canCreateTeam, canAddFolder, onAgent, onFolder }: {
  canCreateTeam: boolean; canAddFolder: boolean; onAgent: (kind: 'personal' | 'team') => void; onFolder: () => void;
}) {
  return <>
    <button type="button" onClick={() => { onAgent('personal'); }}>建立我的 Agent</button>
    {canCreateTeam && <button type="button" onClick={() => { onAgent('team'); }}>建立公司 Agent</button>}
    {canAddFolder && <button type="button" onClick={onFolder}>新增分組</button>}
  </>;
}

/** Messages are searched this long after the last key. */
export const searchPauseMs = 400;
/** The messages listed under the Agents; the search page has the rest. */
export const messagesListed = 5;

/** Why this text is not searched in messages yet; null when it is. */
export function messagesHint(text: string): string | null {
  const problem = searchQueryProblem(text);
  return problem && searchTerms(text).some(term => Array.from(term).length < searchLimits.termMin)
    ? '再多打一個字就能搜訊息' : problem;
}

export const messagesFailure = (failure: unknown) => !(failure instanceof ApiFailure) ? '目前無法搜尋訊息，請稍後再試。'
  : failure.status === 429 ? '查太快了，請稍後再試。' : failure.message;

export interface MessageSource { api: ChatApi; chat: ChatState }

/** The messages part of a search, for one text: another text is another one of these, so an answer still on its way for
 *  the former text has nowhere to go. */
function FoundMessages({ api, chat, text, typing, now, onOpen }: MessageSource & {
  text: string; typing: boolean; now: Date; onOpen: (target: Route) => void;
}) {
  const [due, setDue] = useState(false);
  useEffect(() => {
    if (typing) return undefined;
    const timer = setTimeout(() => { setDue(true); }, searchPauseMs);
    return () => { clearTimeout(timer); };
  }, [typing]);
  const { result, error, rereadFailed, reload } = useMessageSearch({
    api, chat, query: due ? formToQuery({ ...queryToForm(''), q: text }) : '', words: messagesFailure,
  });
  const hits = result && hitsIn(result.items, chat.channels);
  const terms = searchTerms(text);
  return <>
    {error && <p className="error nav-note" role="alert">{error}{rereadFailed && result && maybeStale}
      <button type="button" className="link" onClick={reload}>重試</button></p>}
    {!result && !error && <p className="muted nav-note" role="status">搜尋訊息中…</p>}
    {hits?.length === 0 && <p className="muted nav-note" role="status">找不到符合的訊息。</p>}
    {hits && hits.length > 0 && <>
      <ol className="found-messages" aria-label="找到的訊息">
        {hits.slice(0, messagesListed).map(hit => (
          <li key={hit.id}>
            <button type="button" className="found-message" onClick={() => { onOpen(hitRoute(hit)); }}>
              <span className="found-message-top">
                <strong>{hitPlace(hit, chat)}</strong>
                <time dateTime={hit.created_at}>{listTime(hit.created_at, now)}</time>
              </span>
              <span className="found-message-text"><Highlighted text={hit.snippet} terms={terms} /></span>
            </button>
          </li>
        ))}
      </ol>
      <button type="button" className="link all-messages" onClick={() => { onOpen(searchRoute(text)); }}>看全部訊息結果</button>
    </>}
  </>;
}

export interface AgentListProps {
  route: Route;
  /** The user's own 幕僚 (its look); its picture is there before the list has loaded too. */
  staff?: AgentEntry | undefined;
  staffAttention: number;
  myAgents: readonly AgentEntry[];
  companyAgents: readonly AgentEntry[];
  templateName?: ((id: string) => string | undefined) | undefined;
  canCreateTeam: boolean;
  /** The person's groups; undefined (or still loading, or failed): every Agent is in 未分組 and nothing can be moved. */
  folders?: AgentFolders | undefined;
  /** Undefined (not read yet, or that failed): no second line, no time, no per-Agent unread. */
  conversations?: Conversations | undefined;
  /** Where the search box finds messages; undefined: it finds Agents only. */
  messages?: MessageSource | undefined;
  now?: Date;
  store?: GroupStore | undefined;
  onOpen: (target: Route) => void;
}

export function AgentList({
  route, staff, staffAttention, myAgents, companyAgents, templateName, canCreateTeam, folders, conversations, messages, now = new Date(),
  store = browserStore(), onOpen,
}: AgentListProps) {
  const [query, setQuery] = useState('');
  // An input method still composing: what is in the box is not typed yet.
  const [typing, setTyping] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const clearSearch = () => { setQuery(''); searchInput.current?.focus(); };
  const [tab, setTab] = useState<'all' | 'unread'>('all');
  const [filter, setFilter] = useState<AgentFilter>('all');
  const [sort, setSort] = useState<AgentSort>('given');
  const [folded, setFolded] = useState<string[]>(() => readFolded(store));
  const [problem, setProblem] = useState<string>();
  const [renaming, setRenaming] = useState<string>();
  const [creating, setCreating] = useState(false);
  // Where the keyboard goes after a change moves or removes the focused thing (a row to another group, a closed form).
  // A new object each time, so asking for the same place twice still moves the focus.
  const [focusNext, setFocus] = useState<{ id: string }>();
  const setFocusNext = (id: string) => { setFocus({ id }); };
  useEffect(() => {
    const next = focusNext && document.getElementById(focusNext.id);
    // A row moved into a folded group cannot take the focus; its group's heading does.
    const foldedList = next?.closest('ul[hidden]');
    (foldedList ? document.getElementById(foldedList.id.replace(/-list$/, '-toggle')) : next)?.focus();
  }, [focusNext]);
  const ids = useId();
  const fold = (key: string) => {
    const next = folded.includes(key) ? folded.filter(item => item !== key) : [...folded, key];
    setFolded(next);
    try { store?.setItem(foldedKey, JSON.stringify(next)); } catch { /* a full or blocked storage only forgets it */ }
  };
  const filterMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      const menu = filterMenu.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    document.addEventListener('pointerdown', close);
    return () => { document.removeEventListener('pointerdown', close); };
  }, []);

  const searching = query.trim() !== '';
  const narrowed = filter !== 'all';
  const chosen = (tab === 'unread' ? 1 : 0) + (filter === 'all' ? 0 : 1) + (sort === 'name' ? 1 : 0);
  const ready = folders?.status === 'ready';
  const all = [...myAgents, ...companyAgents];
  const place = placeAgents(all, ready ? folders.items : []);
  const shown = (list: readonly AgentEntry[]) => visibleAgents(list, { query: '', filter, sort, templateName });
  // A search looks through every Agent, whatever is filtered out of the list.
  const found = (list: readonly AgentEntry[]) => visibleAgents(list, { query, filter: 'all', sort, templateName });
  const folderOf = new Map(place.own.flatMap(group => group.agents.map(agent => [agent.id, group.folder] as const)));
  const pinnedIds = new Set(place.pinned.map(agent => agent.id));
  const archivedIds = new Set(place.archived.map(agent => agent.id));

  const isCurrent = (id: string) => sameRoute(route, { view: 'agent-dm', id }) || sameRoute(route, { view: 'agent', id });
  // The thread on screen is being read (spec 5); the server hears so from useAgentConversations.
  const unreadOf = (id: string) => (sameRoute(route, { view: 'agent-dm', id }) ? 0 : conversations?.get(id)?.unread ?? 0);
  const moreThanShown = (id: string) => conversations?.get(id)?.unread_more ?? false;
  const staffTalk = [...conversations?.values() ?? []].find(talk => talk.staff);
  const staffUnread = sameRoute(route, { view: 'staff' }) ? 0 : staffTalk?.unread ?? 0;
  const staffWaiting = staffAttention + staffUnread;
  const open = (agent: AgentEntry) => { onOpen({ view: 'agent-dm', id: agent.id }); };
  const rowId = (agentId: string) => `${ids}-r-${agentId}`;
  const createId = `${ids}-create`;
  const act = (change: () => Promise<string | undefined>, focusAfter: string) => {
    setProblem(undefined);
    void change().then(result => { setProblem(result); setFocusNext(focusAfter); });
  };

  const rowMenu = (agent: AgentEntry, nameId: string, close: () => void) => {
    const change = (made: () => Promise<string | undefined>) => { close(); act(made, rowId(agent.id)); };
    return <RowActions agent={agent} folders={ready ? folders : undefined} nameId={nameId} onOpen={onOpen} onLeave={close}
      pinned={pinnedIds.has(agent.id)} archived={archivedIds.has(agent.id)} inFolder={folderOf.get(agent.id)} onChange={change} />;
  };

  const describe = (agent: AgentEntry, sub: string | undefined, unread: number) => {
    const talk = conversations?.get(agent.id);
    return [
      sub, agent.status === 'busy' ? '執行中' : undefined, unread > 0 ? `${countText(unread, talk?.unread_more)} 則未讀` : undefined,
      talk?.last_message ? listTime(talk.last_message.created_at, now) : undefined, talk && (talk.last_message?.preview ?? '還沒有訊息'),
    ].filter(Boolean).join('，');
  };

  // The count on the picture is for the eye; the description says it in words.
  const avatar = (agent: AgentEntry, unread: number, more = false) => (
    <span className="avatar-wrap">
      <AgentAvatar agent={agent} size="lg" />
      {unread > 0 && <span className="avatar-badge" aria-hidden="true">{countText(unread, more)}</span>}
    </span>
  );

  const row = (agent: AgentEntry) => {
    const sub = agentSubtitle(agent, templateName);
    // An Agent the answer does not hold yet (just shared with me) gets no second line rather than 「還沒有訊息」.
    const talk = conversations?.get(agent.id);
    const last = talk?.last_message;
    const unread = unreadOf(agent.id);
    const nameId = `${ids}-n-${agent.id}`;
    const descId = `${ids}-d-${agent.id}`;
    return (
      <li key={agent.id} className="agent-item">
        <button type="button" id={rowId(agent.id)} className="agent-line" aria-labelledby={nameId} aria-describedby={descId}
          title={agent.name} aria-current={isCurrent(agent.id) ? 'page' : undefined} onClick={() => { open(agent); }}>
          {avatar(agent, unread, moreThanShown(agent.id))}
          <span className="agent-line-text">
            <span className="agent-line-top">
              <span id={nameId} className="label agent-name">{agent.name}</span>
              {sub && <small className="agent-chip" title={sub}>{sub}</small>}
              {last && <time className="agent-time" dateTime={last.created_at}>{listTime(last.created_at, now)}</time>}
            </span>
            {talk && <span className={'agent-preview' + (last ? '' : ' no-message')}>{last?.preview ?? '還沒有訊息'}</span>}
          </span>
          <span id={descId} className="sr-only">{describe(agent, sub, unread)}</span>
        </button>
        <Menu label="其他動作" describedBy={nameId} className="row-menu">{close => rowMenu(agent, nameId, close)}</Menu>
      </li>
    );
  };

  const staffEntry: AgentEntry = staff ?? { id: 'staff', name: staffName, kind: 'staff' };
  const staffDescription = (
    <span id={`${ids}-staff-d`} className="sr-only">
      {[staffJob, staffAttention > 0 ? `${countText(staffAttention)} 張待核准` : undefined,
        staffUnread > 0 ? `${countText(staffUnread, staffTalk?.unread_more)} 則未讀` : undefined].filter(Boolean).join('，')}
    </span>
  );
  const staffTile = (
    <li className="pinned-item pinned-staff" key="staff">
      <button type="button" className="pinned-tile" aria-label={staffName} aria-describedby={`${ids}-staff-d`}
        title={`${staffName} · ${staffJob}`} aria-current={sameRoute(route, { view: 'staff' }) ? 'page' : undefined}
        onClick={() => { onOpen({ view: 'staff' }); }}>
        {avatar(staffEntry, staffWaiting, staffTalk?.unread_more)}
        <span className="pinned-name">{staffName}</span>
        <small className="agent-chip">{staffJob}</small>
        {staffDescription}
      </button>
    </li>
  );
  const staffRow = (
    <li key="staff" className="agent-item">
      <button type="button" className="agent-line" aria-label={staffName} aria-describedby={`${ids}-staff-d`}
        aria-current={sameRoute(route, { view: 'staff' }) ? 'page' : undefined} onClick={() => { onOpen({ view: 'staff' }); }}>
        {avatar(staffEntry, staffWaiting, staffTalk?.unread_more)}
        <span className="agent-line-text">
          <span className="agent-line-top">
            <span className="label agent-name">{staffName}</span>
            <small className="agent-chip">{staffJob}</small>
          </span>
        </span>
        {staffDescription}
      </button>
    </li>
  );
  const pinnedTile = (agent: AgentEntry) => {
    const sub = agentSubtitle(agent, templateName);
    const unread = unreadOf(agent.id);
    const nameId = `${ids}-n-${agent.id}`;
    return (
      <li className="pinned-item" key={agent.id}>
        <button type="button" id={rowId(agent.id)} className="pinned-tile" aria-labelledby={nameId} aria-describedby={`${ids}-d-${agent.id}`}
          title={agent.name} aria-current={isCurrent(agent.id) ? 'page' : undefined} onClick={() => { open(agent); }}>
          {avatar(agent, unread, moreThanShown(agent.id))}
          <span id={nameId} className="pinned-name">{agent.name}</span>
          {sub && <small className="agent-chip">{sub}</small>}
          <span id={`${ids}-d-${agent.id}`} className="sr-only">{describe(agent, sub, unread)}</span>
        </button>
        <Menu label="其他動作" describedBy={nameId} className="tile-menu">{close => rowMenu(agent, nameId, close)}</Menu>
      </li>
    );
  };

  const isUnfolded = (key: string) => !folded.includes(key);
  /** A group: its heading folds it. */
  const group = (key: string, title: ReactNode, agents: readonly AgentEntry[], options: {
    kind: 'ungrouped' | 'folder' | 'archived'; count?: boolean; tools?: ReactNode; folder?: AgentFolder;
  }) => {
    const list = shown(agents);
    if (narrowed && list.length === 0) return null;
    const headingId = `${ids}-g-${key}`;
    const isOpen = isUnfolded(key);
    return (
      <section key={key} data-section={options.kind} className={'agent-group ' + options.kind} aria-labelledby={headingId}>
        <div className="agent-group-header">
          {options.folder && renaming === options.folder.id
            ? <FolderNameForm label={`把「${options.folder.name}」改名`} initial={options.folder.name}
              onCancel={() => { setRenaming(undefined); setFocusNext(headingId + '-toggle'); }} onSave={async name => {
                const result = folders && options.folder ? await folders.rename(options.folder.id, name) : undefined;
                if (!result) { setRenaming(undefined); setFocusNext(headingId + '-toggle'); }
                return result;
              }} />
            : <h2 id={headingId}>
              <button type="button" id={headingId + '-toggle'} className="group-toggle" aria-expanded={isOpen} aria-controls={headingId + '-list'}
                onClick={() => { fold(key); }}>
                {title}{options.count && <span className="group-count"> ({list.length})</span>}
              </button>
            </h2>}
          {renaming !== options.folder?.id && options.tools}
        </div>
        <ul id={headingId + '-list'} className="agent-rows" hidden={!isOpen}>{list.map(row)}</ul>
      </section>
    );
  };
  const folderTools = (folder: AgentFolder) => folders && (
    <Menu label={`「${folder.name}」分組選項`} className="folder-menu" icon={<FolderIcon open={isUnfolded(folder.id)} />}>{close => <DeleteOrRename folder={folder}
      onRename={() => { close(); setRenaming(folder.id); }}
      onDelete={() => { close(); act(() => folders.remove(folder.id), createId); }} />}</Menu>
  );

  const pinnedShown = shown(place.pinned);
  const allUnread = shown(all).filter(agent => unreadOf(agent.id) > 0);
  const unreadTotal = staffWaiting + allUnread.reduce((sum, agent) => sum + unreadOf(agent.id), 0);
  const nothing = narrowed && pinnedShown.length === 0 && shown(all).length === 0;

  const foundAgents = found(all);
  const staffFound = found([{ ...staffEntry, name: staffName }]).length > 0;
  const hint = messagesHint(query);

  const searchLabel = messages ? '搜尋 Agent 和訊息' : '搜尋 Agent';
  const searchBox = (
    <div className="agent-search" role="search" aria-label={searchLabel}>
      <SearchIcon />
      {/* Escape clears the box and stays in it; with nothing to clear it closes the column, as anywhere else in it. */}
      <input ref={searchInput} type="search" aria-label={searchLabel}
        placeholder={searchLabel} value={query} maxLength={searchLimits.query}
        onChange={event => { setQuery(event.target.value); }}
        onCompositionStart={() => { setTyping(true); }} onCompositionEnd={() => { setTyping(false); }}
        onKeyDown={event => {
          if (event.key !== 'Escape') return;
          const composing = imeComposing(event);
          if (query !== '' || composing) event.stopPropagation();
          // That Escape belongs to the input method.
          if (composing || query === '') return;
          event.preventDefault();
          clearSearch();
        }} />
      {query !== '' && <button type="button" className="agent-search-clear" aria-label="清除搜尋" title="清除搜尋" onClick={clearSearch}>
        <span aria-hidden="true">✕</span></button>}
    </div>
  );

  return (
    <div className="agent-list">
      <div className="agent-list-bar">
        {searchBox}
        {/* Escape closes the menu and goes back to 篩選 (and leaves the column open). */}
        <details ref={filterMenu} className={'agent-filter' + (chosen > 0 ? ' on' : '')} onKeyDown={event => {
          const menu = event.currentTarget;
          if (event.key !== 'Escape' || !menu.open) return;
          menu.open = false;
          menu.querySelector('summary')?.focus();
          event.stopPropagation();
        }}>
          <summary title="篩選"><FilterIcon /><span className="sr-only">篩選</span>
            {chosen > 0 && <span className="badge" aria-label={`已選 ${String(chosen)} 項`}>{chosen}</span>}</summary>
          <div className="agent-filter-menu">
            {searching && <p className="muted">搜尋時不套用，清除搜尋後恢復。</p>}
            <div className="agent-tabs" role="group" aria-label="顯示哪些 Agent">
              <button type="button" aria-pressed={tab === 'all'} onClick={() => { setTab('all'); }}>全部</button>
              <button type="button" aria-pressed={tab === 'unread'} onClick={() => { setTab('unread'); }}>
                未讀{unreadTotal > 0 && <span className="badge" aria-label={`${countText(unreadTotal)} 則待看`}>{countText(unreadTotal)}</span>}
              </button>
            </div>
            <fieldset>
              <legend>排序</legend>
              {([['given', '預設順序'], ['name', '依名稱']] as const).map(([value, label]) => (
                <label key={value}><input type="radio" name="agent-sort" checked={sort === value}
                  onChange={() => { setSort(value); }} />{label}</label>
              ))}
            </fieldset>
            <fieldset>
              <legend>只看</legend>
              {(Object.keys(filterNames) as AgentFilter[]).map(value => (
                <label key={value}><input type="radio" name="agent-filter" checked={filter === value}
                  onChange={() => { setFilter(value); }} />{filterNames[value]}</label>
              ))}
            </fieldset>
          </div>
        </details>
        <Menu label="建立或新增分組" className="create-menu" icon="＋" buttonId={createId}>{close => (
          <CreateActions canCreateTeam={canCreateTeam} canAddFolder={ready}
            onAgent={kind => { close(); onOpen({ view: 'new-agent', kind }); }}
            onFolder={() => { close(false); setCreating(true); }} />
        )}</Menu>
      </div>

      {ready && creating && <FolderNameForm label="新增分組" onCancel={() => { setCreating(false); setFocusNext(createId); }} onSave={async name => {
        const result = await folders.create(name);
        if (!result) { setCreating(false); setFocusNext(createId); }
        return result;
      }} />}
      {folders?.status === 'error' && <p className="error nav-note" role="alert">分組載入失敗，先全部放在未分組。
        <button type="button" className="link" onClick={() => { folders.retry(); }}>重試</button></p>}
      {problem && <p className="error nav-note" role="alert">{problem}</p>}

      {searching ? <>
        <section data-section="found-agents" aria-labelledby={`${ids}-found-agents`}>
          <h3 id={`${ids}-found-agents`}>Agent</h3>
          {staffFound || foundAgents.length > 0
            ? <ul className="agent-rows">{staffFound && staffRow}{foundAgents.map(row)}</ul>
            : <p className="muted nav-note" role="status">沒有符合的 Agent。</p>}
        </section>
        {messages && <section data-section="found-messages" aria-labelledby={`${ids}-found-messages`}>
          <h3 id={`${ids}-found-messages`}>訊息（頻道和私訊）</h3>
          {hint ? <p className="muted nav-note" role="status">{hint}</p>
            : <FoundMessages key={query.trim()} {...messages} text={query.trim()} typing={typing} now={now} onOpen={onOpen} />}
        </section>}
      </> : tab === 'unread' ? <>
        {staffWaiting > 0 && <section data-section="pinned" aria-label="置頂"><ul className="pinned-tiles">{staffTile}</ul></section>}
        {allUnread.length > 0 && <ul className="agent-rows" aria-label="有未讀的 Agent">{allUnread.map(row)}</ul>}
        {staffWaiting === 0 && allUnread.length === 0 && <p className="muted nav-note">沒有未讀的 Agent。</p>}
        {!conversations && <p className="muted nav-note">還沒讀到各個 Agent 的未讀數，先只算幕僚等你核准的卡片。</p>}
      </> : <>
        <section data-section="pinned" aria-label="置頂">
          <ul className="pinned-tiles">{staffTile}{pinnedShown.map(pinnedTile)}</ul>
        </section>
        {group('ungrouped', '未分組', place.ungrouped, { kind: 'ungrouped', count: true })}
        {place.own.map(({ folder, agents }) => group(folder.id, <>{folder.name}</>, agents, {
          kind: 'folder', folder, tools: folderTools(folder),
        }))}
        {place.archived.length > 0 && group('archived', '封存', place.archived, { kind: 'archived', count: true })}
        {nothing && <p className="muted nav-note">沒有符合的 Agent。</p>}
      </>}
    </div>
  );
}

/** A group's menu: 改名, or 刪除 after one more press that says where its Agents go. */
function DeleteOrRename({ folder, onRename, onDelete }: { folder: AgentFolder; onRename: () => void; onDelete: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const confirm = useRef<HTMLButtonElement>(null);
  // The question replaces the button that was pressed; the keyboard stays on the answer.
  useEffect(() => { if (confirming) confirm.current?.focus(); }, [confirming]);
  if (confirming) {
    return <>
      <p className="list-menu-note">刪除「{folder.name}」？裡面的 Agent 會回到未分組。</p>
      <button ref={confirm} type="button" className="danger" onClick={onDelete}>刪除分組</button>
      <button type="button" onClick={() => { setConfirming(false); }}>取消</button>
    </>;
  }
  return <>
    <button type="button" onClick={onRename}>改名</button>
    <button type="button" onClick={() => { setConfirming(true); }}>刪除分組</button>
  </>;
}
