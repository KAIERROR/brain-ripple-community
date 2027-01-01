// What the jump menu lists: pages, Agents, conversations and the forms that make something. Every entry only opens a
// page: none of them changes anything.
import type { Channel, Dm, Member, UnreadEntry } from '@brain-ripple/contracts/chat';

import { agentSubtitle } from '../agent-list.tsx';
import type { AgentEntry } from '../agent-list.tsx';
import { staffJob, staffName } from '../agent-name.ts';
import { dmNames } from '../dm-names.ts';
import { categoryLabel, firstRoute, sectionsOf } from '../nav/nav-model.ts';
import type { Route } from '../route.ts';
import { routeHash } from '../route.ts';
import { searchRoute } from '../search.tsx';
import { messageAddItems } from '../sidebar.tsx';

/** A page, or by name: 「Agent」 and 「訊息」 as the rail opens them, and the list of shortcuts, a window. */
export type MenuTarget = Route | 'agents' | 'chat' | 'shortcuts';

export interface MenuEntry {
  key: string;
  label: string;
  /** Shown at the end of the row: where the page belongs, or what is new in the conversation. */
  hint?: string;
  to: MenuTarget;
}
interface MenuGroup { name: string; entries: MenuEntry[]; /** Matches left out. */ more: number; loading: boolean }
type Reading = 'loading' | 'ready' | 'error';

/** What the sidebar knows, under the conditions the sidebar has. */
export interface MenuSource {
  me: string;
  channels: readonly Channel[];
  dms: readonly Dm[];
  members: ReadonlyMap<string, Member>;
  unread: ReadonlyMap<string, UnreadEntry>;
  /** My channels and direct messages. `error`: they never came; lists read before a failure are still `ready`. */
  chatReading: Reading;
  /** The Agents in my list, mine and the company's. */
  agents: readonly AgentEntry[];
  agentsReading: Reading;
  units: { status: Reading; items: readonly unknown[] };
  can: Record<'claimWork' | 'manageMembers' | 'invite' | 'createChannel' | 'browsePublic' | 'createTeamAgent' | 'createProject'
    | 'createDepartment', boolean>;
}

interface MenuList {
  groups: MenuGroup[];
  /** Always the last row once something is typed. */
  search: MenuEntry | undefined;
  /** The lists that did not come and are missing here. */
  missing: ('chat' | 'agents')[];
  /** Everything was looked through and nothing fits. */
  nothing: boolean;
}

/** The most matches a group shows. */
const groupLimit = 5;

/** Upper and lower case, and full and half width, count as the same. */
const plain = (text: string) => text.normalize('NFKC').toLocaleLowerCase();

const entry = (label: string, to: MenuTarget, hint?: string): MenuEntry =>
  ({ key: typeof to === 'string' ? to : routeHash(to), label, to, ...(hint ? { hint } : {}) });

/** A page, with the section it is in unless that is its own name. */
function page(label: string, to: Route): MenuEntry {
  const section = categoryLabel(sectionsOf(to)[0] ?? 'home');
  return entry(label, to, section === label ? undefined : section);
}

function pages({ channels, units, can }: MenuSource): MenuEntry[] {
  const anyUnit = units.status === 'error' || units.items.length > 0
    || channels.some(channel => channel.my_role !== null && channel.unit !== null);
  return [
    page(categoryLabel('home'), firstRoute.home),
    entry(categoryLabel('agents'), 'agents'),
    entry(categoryLabel('chat'), 'chat'),
    page('我負責的工作項', { view: 'work-items' }),
    ...can.claimWork ? [page('可領取的工作項', { view: 'work-items', list: 'claimable' })] : [],
    page('我在等的', { view: 'work-items', list: 'waiting' }),
    page('決策紀錄', { view: 'decisions' }),
    page('工作圖檢視', { view: 'graph' }),
    page('全部排程', { view: 'schedules' }),
    page('知識庫', { view: 'kb' }),
    page('所有資料表', { view: 'tables' }),
    page('技能庫', { view: 'skills' }),
    page('電腦與 AI 帳號', { view: 'settings' }),
    ...can.manageMembers ? [page('人員與權限', { view: 'people' })] : [],
    ...can.invite && !can.manageMembers ? [page('邀請', { view: 'invites' })] : [],
    ...anyUnit ? [page('全部部門與專案', { view: 'org-units' })] : [],
  ];
}

function actions({ can }: MenuSource): MenuEntry[] {
  return [
    ...messageAddItems(can.createChannel, can.browsePublic).map(({ label, to }) => entry(label, to)),
    entry('建立我的 Agent', { view: 'new-agent', kind: 'personal' }),
    ...can.createTeamAgent ? [entry('建立公司 Agent', { view: 'new-agent', kind: 'team' })] : [],
    ...can.createProject ? [entry('建立專案', { view: 'new-org-unit', kind: 'project' })] : [],
    ...can.createDepartment ? [entry('建立部門', { view: 'new-org-unit', kind: 'department' })] : [],
    entry('快捷鍵', 'shortcuts'),
  ];
}

const agentEntries = (agents: readonly AgentEntry[]) => agents.map(agent => agent.kind === 'staff'
  ? entry(staffName, { view: 'staff' }, staffJob)
  : entry(agent.name, { view: 'agent-dm', id: agent.id }, agentSubtitle(agent)));

/** The conversations 「訊息」 lists: the channels I am in (a closed one only when it is a department's or project's), then
 *  the direct messages. */
function conversations({ me, channels, dms, members }: MenuSource): (MenuEntry & { id: string })[] {
  return [
    ...channels.filter(channel => channel.my_role !== null && (channel.unit !== null || !channel.archived)).map(channel => ({
      id: channel.id, ...entry('# ' + channel.name, { view: 'channel', id: channel.id }, channel.archived ? '已封存' : undefined),
    })),
    ...dms.map(dm => ({ id: dm.id, ...entry(dmNames(dm, me, members), { view: 'dm', id: dm.id }) })),
  ];
}

function group(name: string, entries: readonly MenuEntry[], { limit = groupLimit, loading = false } = {}): MenuGroup {
  return { name, entries: entries.slice(0, limit), more: Math.max(0, entries.length - limit), loading };
}

/** The menu for what is typed. Nothing typed: what is unread, the pages and the forms, all of them. */
export function menuList(source: MenuSource, typed: string): MenuList {
  const text = typed.trim();
  const talks = conversations(source);
  const chatMissing = source.chatReading === 'error';
  const filled = (groups: MenuGroup[]) => groups.filter(({ entries, loading }) => loading || entries.length > 0);
  if (!text) {
    const news = talks.flatMap(talk => {
      const count = source.unread.get(talk.id)?.unread_count ?? 0;
      return count > 0 ? [{ ...talk, hint: `${String(count)} 則` }] : [];
    });
    return {
      groups: filled([
        group('有未讀', news),
        group('前往', pages(source), { limit: Infinity }),
        group('動作', actions(source), { limit: Infinity }),
      ]),
      search: undefined, missing: chatMissing ? ['chat'] : [], nothing: false,
    };
  }
  const wanted = plain(text);
  const matching = (entries: readonly MenuEntry[]) => entries.filter(({ label }) => plain(label).includes(wanted));
  const agentsLoading = source.agentsReading === 'loading';
  const chatLoading = source.chatReading === 'loading';
  const groups = filled([
    group('前往', matching(pages(source))),
    group('Agent', matching(agentEntries(source.agents)), { loading: agentsLoading }),
    group('頻道、私訊', matching(talks), { loading: chatLoading }),
    group('動作', matching(actions(source))),
  ]);
  const missing: MenuList['missing'] = [...chatMissing ? ['chat' as const] : [], ...source.agentsReading === 'error' ? ['agents' as const] : []];
  return {
    groups, missing, nothing: groups.length === 0 && missing.length === 0,
    search: { ...entry(`搜尋訊息：「${text}」`, searchRoute(text)), key: 'search' },
  };
}

