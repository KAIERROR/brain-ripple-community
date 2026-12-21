import { describe, expect, test } from 'vitest';

import {
  categoryLabel, chatLastKey, chatStart, clearClicks, countClick, defaultPins, firstRoute, foldedKey, forgetNav, lastChat, localPins,
  moreCategories, movePin, pinsToSave, railPins, railSection, readClicks, readPins, rememberChat, savePins, sectionsOf, togglePin,
} from './nav-model.ts';

function memoryStore() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

describe('categories', () => {
  test('default: 首頁、Agent、訊息; 排程、知識庫、資料表 are under 更多, 工作 only once it is pinned', () => {
    expect(defaultPins).toEqual(['home', 'agents', 'chat']);
    expect(defaultPins.map(categoryLabel)).toEqual(['首頁', 'Agent', '訊息']);
    expect((['work', 'schedules', 'files', 'tables'] as const).map(categoryLabel)).toEqual(['工作', '排程', '知識庫', '資料表']);
    expect(readPins(memoryStore())).toEqual(defaultPins);
    expect(moreCategories(defaultPins)).toEqual(['schedules', 'files', 'tables']);
    expect(moreCategories([...defaultPins, 'files', 'work'])).toEqual(['files', 'work', 'schedules', 'tables']);
  });

  test('the pages of 工作 belong to 首頁 on the rail until 工作 is pinned; 決策紀錄 stays with 「更多」', () => {
    expect(railSection('work', 'work-items', defaultPins)).toBe('home');
    expect(railSection('work', 'graph', defaultPins)).toBe('home');
    expect(railSection('work', 'work-items', [...defaultPins, 'work'])).toBe('work');
    expect(railSection('work', 'decisions', defaultPins)).toBe('work');
    expect(railSection('work', 'decision', defaultPins)).toBe('work');
    expect(railSection('files', 'kb', defaultPins)).toBe('files');
    expect(railSection('settings', 'settings', defaultPins)).toBe('settings');
  });

  test('schedules are their own category, everything about Agents sits under Agent, units under 設定', () => {
    expect(sectionsOf({ view: 'schedules' })).toEqual(['schedules']);
    expect(sectionsOf({ view: 'skills' })).toEqual(['agents']);
    expect(sectionsOf({ view: 'staff' })).toEqual(['agents']);
    expect(sectionsOf({ view: 'agent-dm', id: 'agt_1' })).toEqual(['agents']);
    expect(sectionsOf({ view: 'org-units' })).toEqual(['settings']);
    expect(sectionsOf({ view: 'org-unit', id: 'ou_1' })).toEqual(['settings']);
    expect(sectionsOf({ view: 'new-org-unit', kind: 'project' })).toEqual(['settings']);
    // A category's first page is in that category, so clicking it never shows another one's column.
    for (const [key, route] of Object.entries(firstRoute)) expect(sectionsOf(route)).toContain(key);
    expect(sectionsOf({ view: 'decision', id: 'dec_1' })).toEqual(['work']);
    expect(sectionsOf({ view: 'work-items', list: 'claimable' })).toEqual(['work']);
    expect(sectionsOf({ view: 'kb-doc', id: 'doc_1' })).toEqual(['files']);
    expect(sectionsOf({ view: 'tables' })).toEqual(['tables']);
    expect(sectionsOf({ view: 'people', tab: 'advanced' })).toEqual(['settings']);
    // Its home is 訊息; a search started in Agent may stay there.
    expect(sectionsOf({ view: 'search', query: '' })).toEqual(['chat', 'agents']);
  });
});

describe('pins', () => {
  const fixed = ['home', 'agents', 'chat'] as const;
  const four = [...fixed, 'work'] as const;
  const six = [...four, 'schedules', 'files'] as const;

  test('pinning adds after the fixed three, unpinning removes; the fixed three cannot be unpinned', () => {
    let pins = togglePin(defaultPins, 'files');
    pins = togglePin(pins, 'work');
    expect(pins).toEqual([...fixed, 'files', 'work']);
    expect(togglePin(pins, 'files')).toEqual([...fixed, 'work']);
    for (const key of fixed) expect(togglePin(pins, key)).toEqual(pins);
  });

  test('moving one place up or down: never past the end, never above the fixed three, which do not move', () => {
    const pins = [...fixed, 'work', 'files'] as const;
    expect(movePin(pins, 'files', -1)).toEqual([...fixed, 'files', 'work']);
    expect(movePin(pins, 'work', 1)).toEqual([...fixed, 'files', 'work']);
    expect(movePin(pins, 'work', -1)).toEqual(pins);
    expect(movePin(pins, 'files', 1)).toEqual(pins);
    for (const key of fixed) for (const by of [-1, 1] as const) expect(movePin(pins, key, by)).toEqual(pins);
    expect(movePin(pins, 'schedules', -1)).toEqual(pins);
  });

  test('a saved list: the former four are no choice at any time, the former six only while they were the default', () => {
    for (const before of [true, false]) expect(railPins(four, before)).toBeUndefined();
    expect(railPins(six, true)).toBeUndefined();
    expect(railPins(six, false)).toEqual(six);
  });

  test('any other saved list is the person\'s own: the fixed three, then what they pinned in their order', () => {
    expect(railPins(['files', 'chat', 'work', 'home'], true)).toEqual([...fixed, 'files', 'work']);
    expect(railPins([...four].reverse(), true)).toEqual(four);
    expect(railPins([...six].reverse(), true)).toEqual([...fixed, 'files', 'schedules', 'work']);
    expect(railPins(six.slice(0, 5), true)).toEqual(six.slice(0, 5));
    expect(railPins(['chat'], true)).toEqual(fixed);
    expect(railPins([], true)).toEqual(fixed);
    expect(railPins(['files', 'files', 'usage', 'nope', 3], false)).toEqual([...fixed, 'files']);
  });

  test('工作 pinned now is still there when it is read back: only the pinned ones are saved', () => {
    const store = memoryStore();
    const pins = togglePin(defaultPins, 'work');
    expect(pins).toEqual(four);
    expect(pinsToSave(pins)).toEqual(['work']);
    savePins(pins, store);
    expect(store.data.get('br-nav-pins-4')).toBe('["work"]');
    expect(readPins(store)).toEqual(four);
    // All three pinned, then nothing pinned.
    savePins(six, store);
    expect(store.data.get('br-nav-pins-4')).toBe('["work","schedules","files"]');
    expect(readPins(store)).toEqual(six);
    savePins(fixed, store);
    expect(store.data.get('br-nav-pins-4')).toBe('[]');
    expect(localPins(store)).toEqual(fixed);
  });

  test('this browser\'s older copies: former defaults count as no choice, other lists keep what was pinned', () => {
    const store = memoryStore();
    // The key used while the six were the default.
    for (const list of [six, four]) {
      store.setItem('br-nav-pins', JSON.stringify(list));
      expect(localPins(store)).toBeUndefined();
      expect(readPins(store)).toEqual(defaultPins);
    }
    store.setItem('br-nav-pins', JSON.stringify(['schedules', 'home']));
    expect(readPins(store)).toEqual([...fixed, 'schedules']);
    // The key used since: the four were its default, six were pinned by hand.
    store.setItem('br-nav-pins-4', JSON.stringify(four));
    expect(localPins(store)).toBeUndefined();
    store.setItem('br-nav-pins-4', JSON.stringify(six));
    expect(readPins(store)).toEqual(six);
    forgetNav(store);
    expect([...store.data.keys()]).toEqual([]);
  });

  test('an unreadable copy is ignored', () => {
    const store = memoryStore();
    store.setItem('br-nav-pins-4', '{broken');
    expect(readPins(store)).toEqual(defaultPins);
  });
});

describe('click counts', () => {
  test('only counts per category are kept, and clearing removes them', () => {
    const store = memoryStore();
    countClick('agents', store);
    countClick('agents', store);
    countClick('schedules', store);
    expect(readClicks(store)).toEqual({ agents: 2, schedules: 1 });
    expect([...store.data.keys()]).toEqual(['br-nav-clicks']);
    expect(store.data.get('br-nav-clicks')).toBe('{"agents":2,"schedules":1}');
    clearClicks(store);
    expect(readClicks(store)).toEqual({});
  });

  test('forgetNav removes the pins, the counts, the folded Agent groups and the last conversation, nothing else', () => {
    const store = memoryStore();
    savePins(['files'], store);
    countClick('agents', store);
    store.setItem(foldedKey, '["ungrouped"]');
    rememberChat({ view: 'dm', id: 'dm_1' }, store);
    store.setItem('other', 'kept');
    forgetNav(store);
    expect([...store.data.keys()]).toEqual(['other']);
    expect(readPins(store)).toEqual(defaultPins);
  });

  test('a tampered value is ignored', () => {
    const store = memoryStore();
    store.setItem('br-nav-clicks', JSON.stringify({ agents: -3, chat: 2.5, files: 4, evil: 9 }));
    expect(readClicks(store)).toEqual({ files: 4 });
  });
});

describe('where 「訊息」 opens', () => {
  const channel = (id: string, mine = true, archived = false, unit: string | null = null) => ({ id, my_role: mine ? 'member' : null, archived, unit });

  test('the last channel or DM opened is kept across reloads: which one only, never its topic or a message', () => {
    const store = memoryStore();
    expect(lastChat(store)).toBeUndefined();
    rememberChat({ view: 'channel', id: 'chn_1', topic: '預算', focus: 'msg_9' }, store);
    expect(store.data.get(chatLastKey)).toBe(JSON.stringify({ view: 'channel', id: 'chn_1' }));
    expect(lastChat(store)).toEqual({ view: 'channel', id: 'chn_1' });
    rememberChat({ view: 'dm', id: 'dm_2' }, store);
    expect(lastChat(store)).toEqual({ view: 'dm', id: 'dm_2' });
    // Other pages, 訊息's own included, leave it as it was.
    for (const route of [{ view: 'search', query: '' }, { view: 'browse' }, { view: 'home' }] as const) rememberChat(route, store);
    expect(lastChat(store)).toEqual({ view: 'dm', id: 'dm_2' });
    for (const tampered of ['{"view":"agent-dm","id":"agt_1"}', '{"view":"channel","id":""}', '{"view":"dm","id":7}', 'nope', 'null']) {
      store.setItem(chatLastKey, tampered);
      expect(lastChat(store), tampered).toBeUndefined();
    }
  });

  test('the last conversation while it is still in my list, else my first open channel as listed, else the page saying there is none', () => {
    const channels = [channel('chn_other', false), channel('chn_closed', true, true, 'ou_1'), channel('chn_hidden', true, true), channel('chn_a'),
      channel('chn_b')];
    const dms = [{ id: 'dm_1' }];
    expect(chatStart({ view: 'channel', id: 'chn_b' }, channels, dms)).toEqual({ view: 'channel', id: 'chn_b' });
    expect(chatStart({ view: 'dm', id: 'dm_1' }, channels, dms)).toEqual({ view: 'dm', id: 'dm_1' });
    // A closed department's or project's channel I was last in still opens: it stays readable at the end of the list.
    expect(chatStart({ view: 'channel', id: 'chn_closed' }, channels, dms)).toEqual({ view: 'channel', id: 'chn_closed' });
    // One I left, was never in, a closed one the list no longer shows, or a DM that is gone: my first channel that is not closed.
    for (const gone of [{ view: 'channel', id: 'chn_other' }, { view: 'channel', id: 'chn_hidden' }, { view: 'channel', id: 'chn_gone' },
      { view: 'dm', id: 'dm_gone' }, undefined] as const) {
      expect(chatStart(gone, channels, dms), JSON.stringify(gone)).toEqual({ view: 'channel', id: 'chn_a' });
    }
    // A channel's id is never taken for a DM's, nor the other way round.
    expect(chatStart({ view: 'dm', id: 'chn_b' }, channels, dms)).toEqual({ view: 'channel', id: 'chn_a' });
    expect(chatStart({ view: 'channel', id: 'dm_1' }, channels, dms)).toEqual({ view: 'channel', id: 'chn_a' });
    // No channel of mine open: a DM is not opened in its place, the page says how to start.
    expect(chatStart(undefined, [channel('chn_other', false), channel('chn_closed', true, true, 'ou_1')], dms)).toEqual(firstRoute.chat);
    expect(chatStart(undefined, [], [])).toEqual({ view: 'search', query: '' });
  });
});
