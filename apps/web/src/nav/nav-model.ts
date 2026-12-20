import type { Route } from '../route.ts';

export type Category = 'home' | 'agents' | 'chat' | 'work' | 'schedules' | 'files' | 'tables';
/** The rail's bottom: settings has a second column too, but it is never pinned or counted. */
export type Section = Category | 'settings';

export const categories: readonly { key: Category; label: string }[] = [
  { key: 'home', label: '首頁' },
  { key: 'agents', label: 'Agent' },
  { key: 'chat', label: '訊息' },
  { key: 'work', label: '工作' },
  { key: 'schedules', label: '排程' },
  { key: 'files', label: '知識庫' },
  { key: 'tables', label: '資料表' },
];
export const categoryLabel = (key: Section) => key === 'settings' ? '設定' : categories.find(item => item.key === key)?.label ?? key;

/** Always first on the rail, in this order: never unpinned, never moved, never saved. */
export const fixedPins: readonly Category[] = ['home', 'agents', 'chat'];
/** The rail of someone who has pinned nothing. */
export const defaultPins: readonly Category[] = fixedPins;
const formerFour: readonly Category[] = ['home', 'agents', 'chat', 'work'];
const formerSix: readonly Category[] = ['home', 'agents', 'chat', 'work', 'schedules', 'files'];
/** A list equal to the six saved before this was the default of its time; saved later, the person pinned all six. */
export const formerDefaultUntil = Date.parse('2026-12-10T00:00:00+08:00');
export const samePins = (a: readonly Category[], b: readonly Category[]) => a.length === b.length && a.every((key, index) => key === b[index]);

/** Every section a route belongs to, the first being its usual home. A conversation with an Agent is in Agent only;
 *  訊息 is between people. The search page is also in Agent, for a search started there. */
export function sectionsOf(route: Route): Section[] {
  switch (route.view) {
    case 'home': return ['home'];
    case 'staff': case 'agent-dm': case 'agent': case 'new-agent': case 'skills': return ['agents'];
    case 'channel': case 'dm': case 'new-channel': case 'browse': case 'new-dm': return ['chat'];
    case 'search': return ['chat', 'agents'];
    case 'work-items': case 'decisions': case 'decision': case 'graph': case 'work-removal': return ['work'];
    case 'schedules': return ['schedules'];
    case 'kb': case 'kb-doc': return ['files'];
    case 'tables': return ['tables'];
    case 'settings': case 'people': case 'invites': case 'org-units': case 'org-unit': case 'new-org-unit': return ['settings'];
  }
}

/** Where a category opens the first time (later: the page last seen in it). For 訊息 this is only the page shown while
 *  its lists load, or when there is no conversation at all: 「訊息」 opens a conversation, see chatStart. */
export const firstRoute: Record<Section, Route> = {
  home: { view: 'home' }, agents: { view: 'staff' }, chat: { view: 'search', query: '' }, work: { view: 'work-items' },
  schedules: { view: 'schedules' }, files: { view: 'kb' }, tables: { view: 'tables' }, settings: { view: 'settings' },
};

// ---- local storage ----------------------------------------------------------------------------------------------

const pinsKey = 'br-nav-pins-4';
const formerPinsKey = 'br-nav-pins';
const clicksKey = 'br-nav-clicks';
export const foldedKey = 'br-agent-folders-folded';
export const chatLastKey = 'br-chat-last';
export type NavStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const storage = (): NavStore | undefined => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
};
const known = new Set(categories.map(item => item.key));
export const canPin = (key: Category) => !fixedPins.includes(key);

/** Only known categories, each once, in the given order. */
function cleanPins(list: readonly unknown[]): Category[] {
  return [...new Set(list.filter((key): key is Category => typeof key === 'string' && known.has(key as Category)))];
}
/** What is saved: only the categories the person pinned. Saving the fixed ones too would make 「工作」 pinned today look
 *  like the four that used to be the default. */
export const pinsToSave = (pins: readonly Category[]) => cleanPins(pins).filter(canPin);
/** The rail for a saved list, wherever it was saved (server or browser): the fixed ones, then the pinned ones in their
 *  saved order. undefined: the list is a former default, so the person never chose it. */
export function railPins(saved: readonly unknown[], beforeSixEnded: boolean): Category[] | undefined {
  const pins = cleanPins(saved);
  if (samePins(pins, formerFour) || (beforeSixEnded && samePins(pins, formerSix))) return undefined;
  return [...fixedPins, ...pinsToSave(pins)];
}
export function readPins(store = storage()): Category[] {
  return localPins(store) ?? [...defaultPins];
}
function storedPins(store: NavStore | undefined, key: string): unknown[] | undefined {
  try {
    const saved: unknown = JSON.parse(store?.getItem(key) ?? 'null');
    return Array.isArray(saved) ? saved : undefined;
  } catch { return undefined; }
}
/** This browser's own pins, or undefined when it has none (never pinned here, or already moved to the server). The
 *  former key was last written while the six were the default. */
export function localPins(store = storage()): Category[] | undefined {
  const own = storedPins(store, pinsKey);
  if (own) return railPins(own, false);
  const former = storedPins(store, formerPinsKey);
  return former && railPins(former, true);
}
export function dropLocalPins(store = storage()) {
  try { store?.removeItem(pinsKey); store?.removeItem(formerPinsKey); } catch { /* nothing kept */ }
}
export function savePins(pins: readonly Category[], store = storage()) {
  try { store?.setItem(pinsKey, JSON.stringify(pinsToSave(pins))); } catch { /* private mode: pins last for this page only */ }
}
/** Pin (to the end) or unpin; the fixed ones stay. */
export function togglePin(pins: readonly Category[], key: Category): Category[] {
  if (!canPin(key)) return [...pins];
  return pins.includes(key) ? pins.filter(item => item !== key) : [...pins, key];
}
/** Move a pinned category one place up (-1) or down (+1), never above the fixed ones. */
export function movePin(pins: readonly Category[], key: Category, by: -1 | 1): Category[] {
  const from = pins.indexOf(key);
  const to = from + by;
  if (from < fixedPins.length || to < fixedPins.length || to >= pins.length) return [...pins];
  const next = [...pins];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

/** The rows of 「更多」: the pinned ones first, in their order. 工作 is on the home page: it has a row for who pinned it, so
 *  that it can be unpinned, or with `work`. */
export const moreCategories = (pins: readonly Category[], work = false): Category[] => [
  ...pins.filter(canPin),
  ...categories.map(item => item.key).filter(key => canPin(key) && !pins.includes(key) && (key !== 'work' || work)),
];
/** The rail button of the page on screen: for who has not pinned 工作 its pages belong to 首頁, except 決策紀錄, which is a
 *  row of 「更多」. */
export function railSection(section: Section, view: Route['view'], pins: readonly Category[]): Section {
  return section === 'work' && !pins.includes('work') && view !== 'decisions' && view !== 'decision' ? 'home' : section;
}

export type ClickCounts = Partial<Record<Category, number>>;
export function readClicks(store = storage()): ClickCounts {
  try {
    const saved: unknown = JSON.parse(store?.getItem(clicksKey) ?? '{}');
    if (!saved || typeof saved !== 'object') return {};
    const counts: ClickCounts = {};
    for (const { key } of categories) {
      const value = (saved as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isInteger(value) && value > 0) counts[key] = value;
    }
    return counts;
  } catch { return {}; }
}
/** One click on a category in the rail, the bottom bar or 「更多」 (not links or notifications). */
export function countClick(key: Category, store = storage()) {
  const counts = readClicks(store);
  counts[key] = (counts[key] ?? 0) + 1;
  try { store?.setItem(clicksKey, JSON.stringify(counts)); } catch { /* not counted */ }
  return counts;
}
export function clearClicks(store = storage()) {
  try { store?.removeItem(clicksKey); } catch { /* nothing kept */ }
}
export function forgetNav(store = storage()) {
  dropLocalPins(store);
  clearClicks(store);
  try { store?.removeItem(foldedKey); } catch { /* nothing kept */ }
  try { store?.removeItem(chatLastKey); } catch { /* nothing kept */ }
}

// ---- where 「訊息」 opens --------------------------------------------------------------------------------------------

export interface ChatPlace { view: 'channel' | 'dm'; id: string }
/** The channel or DM last opened, kept across reloads (only which one, never a topic or a message). */
export function rememberChat(route: Route, store = storage()) {
  if (route.view !== 'channel' && route.view !== 'dm') return;
  try { store?.setItem(chatLastKey, JSON.stringify({ view: route.view, id: route.id })); } catch { /* not kept */ }
}
export function lastChat(store = storage()): ChatPlace | undefined {
  try {
    const saved: unknown = JSON.parse(store?.getItem(chatLastKey) ?? 'null');
    if (!saved || typeof saved !== 'object') return undefined;
    const { view, id } = saved as Record<string, unknown>;
    return (view === 'channel' || view === 'dm') && typeof id === 'string' && id ? { view, id } : undefined;
  } catch { return undefined; }
}
/** 「訊息」 opens the conversation last opened while it is still in my list (a closed channel is there only if it is a
 *  department's or project's), else my first channel as the list shows it (not a closed one), else the page saying
 *  there is none yet. Decide only once the lists have loaded. */
export function chatStart(last: ChatPlace | undefined,
  channels: readonly { id: string; my_role: unknown; archived: boolean; unit: unknown }[], dms: readonly { id: string }[]): Route {
  const listed = (channel: typeof channels[number]) => channel.my_role !== null && (channel.unit !== null || !channel.archived);
  if (last?.view === 'channel' && channels.some(channel => channel.id === last.id && listed(channel))) return last;
  if (last?.view === 'dm' && dms.some(dm => dm.id === last.id)) return last;
  const first = channels.find(channel => channel.my_role !== null && !channel.archived);
  return first ? { view: 'channel', id: first.id } : firstRoute.chat;
}
