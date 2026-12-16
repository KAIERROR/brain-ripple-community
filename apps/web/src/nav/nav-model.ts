import type { Route } from '../route.ts';

export type Category = 'home' | 'agents' | 'chat' | 'work' | 'schedules' | 'files' | 'tables';
/** The rail's bottom: settings has a second column too, but it is never pinned or counted. */
export type Section = Category | 'settings';

export const categories: readonly { key: Category; label: string }[] = [
  { key: 'home', label: '首頁' },
  { key: 'agents', label: 'Agent' },
  { key: 'chat', label: '對話' },
  { key: 'work', label: '工作' },
  { key: 'schedules', label: '排程' },
  { key: 'files', label: '檔案' },
  { key: 'tables', label: '資料表' },
];
export const categoryLabel = (key: Section) => key === 'settings' ? '設定' : categories.find(item => item.key === key)?.label ?? key;

export const defaultPins: readonly Category[] = ['home', 'agents', 'chat', 'work'];
const formerDefault: readonly Category[] = ['home', 'agents', 'chat', 'work', 'schedules', 'files'];
export const formerDefaultUntil = Date.parse('2026-12-10T00:00:00+08:00');
export const samePins = (a: readonly Category[], b: readonly Category[]) => a.length === b.length && a.every((key, index) => key === b[index]);
export const isFormerDefault = (pins: readonly Category[]) => samePins(pins, formerDefault);

/** Every section a route belongs to, the first being its usual home (「我的幕僚」 is in Agent and in 對話). */
export function sectionsOf(route: Route): Section[] {
  switch (route.view) {
    case 'home': return ['home'];
    case 'staff': return ['agents', 'chat'];
    case 'agent': case 'new-agent': case 'skills': return ['agents'];
    case 'agent-dm': return ['chat', 'agents'];
    case 'channel': case 'dm': case 'new-channel': case 'browse': case 'new-dm': case 'search': return ['chat'];
    case 'org-units': case 'org-unit': case 'new-org-unit': return ['chat'];
    case 'work-items': case 'decisions': case 'decision': case 'graph': return ['work'];
    case 'schedules': return ['schedules'];
    case 'kb': case 'kb-doc': return ['files'];
    case 'tables': return ['tables'];
    case 'settings': case 'members': case 'invites': return ['settings'];
  }
}

/** Where a category opens the first time (later: the page last seen in it). */
export const firstRoute: Record<Section, Route> = {
  home: { view: 'home' }, agents: { view: 'staff' }, chat: { view: 'staff' }, work: { view: 'work-items' },
  schedules: { view: 'schedules' }, files: { view: 'kb' }, tables: { view: 'tables' }, settings: { view: 'settings' },
};

// ---- local storage ----------------------------------------------------------------------------------------------

const pinsKey = 'br-nav-pins-4';
const formerPinsKey = 'br-nav-pins';
const clicksKey = 'br-nav-clicks';
export const foldedKey = 'br-agent-folders-folded';
export type NavStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const storage = (): NavStore | undefined => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
};
const pinnable = new Set(categories.map(item => item.key));

/** Only the categories that can be pinned, each once, in the given order. */
export function cleanPins(list: readonly unknown[]): Category[] {
  return [...new Set(list.filter((key): key is Category => typeof key === 'string' && pinnable.has(key as Category)))];
}
export function readPins(store = storage()): Category[] {
  return localPins(store) ?? [...defaultPins];
}
function storedPins(store: NavStore | undefined, key: string): Category[] | undefined {
  try {
    const saved: unknown = JSON.parse(store?.getItem(key) ?? 'null');
    return Array.isArray(saved) ? cleanPins(saved) : undefined;
  } catch { return undefined; }
}
/** This browser's own pins, or undefined when it has none (never pinned here, or already moved to the server). */
export function localPins(store = storage()): Category[] | undefined {
  const own = storedPins(store, pinsKey);
  if (own) return own;
  const former = storedPins(store, formerPinsKey);
  return former && isFormerDefault(former) ? undefined : former;
}
export function dropLocalPins(store = storage()) {
  try { store?.removeItem(pinsKey); store?.removeItem(formerPinsKey); } catch { /* nothing kept */ }
}
export function savePins(pins: readonly Category[], store = storage()) {
  try { store?.setItem(pinsKey, JSON.stringify(pins)); } catch { /* private mode: pins last for this page only */ }
}
/** Pin (to the end) or unpin. */
export function togglePin(pins: readonly Category[], key: Category): Category[] {
  if (!pinnable.has(key)) return [...pins];
  return pins.includes(key) ? pins.filter(item => item !== key) : [...pins, key];
}
/** Move a pinned category one place up (-1) or down (+1). */
export function movePin(pins: readonly Category[], key: Category, by: -1 | 1): Category[] {
  const from = pins.indexOf(key);
  const to = from + by;
  if (from < 0 || to < 0 || to >= pins.length) return [...pins];
  const next = [...pins];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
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
}
